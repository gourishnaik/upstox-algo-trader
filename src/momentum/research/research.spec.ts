import { loadMomentumConfig } from '../momentum.config';
import { MomentumBacktest } from './backtest';
import { Dataset, DatasetStock } from './dataset';
import { MembershipFile, parseRelease } from './membership';

const cfg = (env: Record<string, string> = {}) => loadMomentumConfig({
  STRATEGY: 'NIFTY500_MOMENTUM', MOMENTUM_MAX_STOCKS: '2', MOMENTUM_SHORT_PERIOD: '10', MOMENTUM_LONG_PERIOD: '20', MOMENTUM_VOLATILITY_PERIOD: '20',
  MOMENTUM_MIN_VOLATILITY_OBSERVATIONS: '15', MOMENTUM_LIQUIDITY_PERIOD: '10', MOMENTUM_LIQUIDITY_MIN_OBSERVATIONS: '8', ...env,
});
const sessions = Array.from({ length: 700 }, (_, i) => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10)).filter(d => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()));
const end = sessions[sessions.length - 1];
const at = (date: string) => sessions.findIndex(s => s >= date);
const stock = (symbol: string, k: number, drift: number, turnover: number): DatasetStock => {
  const close = sessions.map((_, i) => 100 * Math.exp(drift * i + 0.004 * Math.sin(i * 1.7 + k) + 0.15 * Math.sin(i / 60 + k)));
  return { symbol, aliases: [symbol], open: close.map(c => c * 1.002), close, turnover: close.map(() => turnover), events: [] };
};
const world = (): { data: Dataset; members: MembershipFile } => {
  const stocks = Array.from({ length: 10 }, (_, k) => stock(`S${k}`, k, 0.0015 - k * 0.0003, 1e7 - k * 1e5));
  return { data: { sessions, stocks, unexplained: [] }, members: { generatedFrom: 'test', anchors: [], snapshots: [{ date: '2024-01-01', basis: '', changesApplied: 0, disagreement: [], symbols: stocks.map(s => s.symbol) }] } };
};
const run = (w: ReturnType<typeof world>, to = end) => new MomentumBacktest(w.data, w.members).run(cfg(), { from: '2024-06-03', to });

describe('momentum backtest', () => {
  it('trades only on the first session and after June and December, at the open', () => {
    const r = run(world());
    expect(r.rankings.map(x => x.date)).toEqual(['2024-05-31', '2024-06-28', '2024-12-31', '2025-06-30']);
    const days = new Set(r.decisions.filter(d => d.status === 'FILLED').map(d => d.date));
    for (const d of days) expect(['2024-06-03', '2024-07-01', '2025-01-01', '2025-07-01']).toContain(d);
    const buy = r.decisions.find(d => d.side === 'BUY')!;
    expect(buy.referencePrice).toBe(world().data.stocks.find(s => s.symbol === buy.symbol)!.open[at('2024-06-03')]);
  });

  it('never looks ahead: wrecking everything after a date leaves the result up to it unchanged', () => {
    const until = '2025-03-31', clean = run(world(), until), w = world(), cut = at(until) + 1;
    w.data.stocks.forEach((s, k) => {
      for (let i = cut; i < sessions.length; i++) { s.open[i] = 1 + k * 1000; s.close[i] = 5000 - k * 400; s.turnover[i] = k; }
      s.events.push({ at: cut, kind: 'SPLIT', priceFactor: 0.1, shareRatio: 10, cash: 0, subject: 'later' });
    });
    w.members.snapshots.push({ date: sessions[cut], basis: '', changesApplied: 0, disagreement: [], symbols: ['S9'] });
    const wrecked = run(w);
    expect(wrecked.equity.filter(e => e.date <= until)).toEqual(clean.equity);
    expect(wrecked.decisions.filter(d => d.date <= until)).toEqual(clean.decisions);
  });

  it('buys only stocks that were constituents on the signal date', () => {
    const w = world(), all = w.members.snapshots[0], first = run(w).rankings[0].selected[0];
    w.members.snapshots = [{ ...all, symbols: all.symbols.filter(s => s !== first) }, { ...all, date: '2024-12-02' }];
    const r = run(w);
    expect(r.rankings.filter(x => x.date < '2024-12-02').some(x => x.selected.includes(first))).toBe(false);
    expect(r.rankings[0].universe).toBe(9); expect(r.rankings[3].universe).toBe(10);
  });

  it('a split changes neither the ranking nor the equity', () => {
    const base = run(world()), w = world(), s = w.data.stocks.find(x => x.symbol === base.rankings[1].selected[0])!, t = at('2024-09-02');
    for (let i = t; i < sessions.length; i++) { s.open[i]! /= 5; s.close[i]! /= 5; }
    s.events.push({ at: t, kind: 'SPLIT', priceFactor: 0.2, shareRatio: 5, cash: 0, subject: '' });
    const r = run(w), i = r.equity.findIndex(e => e.date === '2024-12-30');
    expect(r.rankings).toEqual(base.rankings); expect(r.equity[i].equity).toBeCloseTo(base.equity[i].equity, 4);
  });

  it('credits dividends and writes off a stock that stops trading', () => {
    const w = world(), held = run(w).rankings[1].selected[0], s = w.data.stocks.find(x => x.symbol === held)!;
    s.events.push({ at: at('2024-07-10'), kind: 'DIVIDEND', priceFactor: 1, shareRatio: 1, cash: 2, subject: '' });
    for (let i = at('2024-08-01'); i < sessions.length; i++) { s.open[i] = null; s.close[i] = null; s.turnover[i] = null; }
    const r = run(w);
    expect(r.ledger.income).toBeGreaterThan(0); expect(r.delisted).toHaveLength(1);
    expect(r.ledger.trades.some(x => x.exit === 'DELISTED' && x.symbol === held && x.averageSell === 0)).toBe(true);
  });

  it('protections are separate runs: the baseline is the same before and after', () => {
    const w = world(), engine = new MomentumBacktest(w.data, w.members), range = { from: '2024-06-03', to: end }, a = engine.run(cfg(), range);
    const stops = engine.run(cfg({ MOMENTUM_TRAILING_STOP_ENABLED: 'true', MOMENTUM_TRAILING_STOP_PERCENT: '3' }), range);
    expect(stops.ledger.trades.some(t => t.exit === 'TRAILING_STOP')).toBe(true);
    expect(engine.run(cfg(), range)).toEqual(a); expect(a.ledger.trades.every(t => t.exit === 'REBALANCE_EXIT')).toBe(true);
  });
});

it('reads Nifty 500 changes, and only those, from a press release', () => {
  const text = [
    'These changes shall become effective from March 28, 2025 (close of March 27, 2025).', '', '1) NIFTY 50', 'The following companies are being excluded:', ' 1  Bharat Petroleum Ltd.  BPCL', '',
    '2) Nifty 500', 'The following companies are being excluded:', ' 1  Old Company Ltd.  OLDCO', 'The following companies are being included:', ' 1  New & Better Ltd.  NEW&B', ' 2  Bajaj Thing Ltd.  BAJAJ-T', '',
    '3) Nifty 100', 'The following companies are being included:', ' 1  Other Ltd.  OTHER',
  ].join('\n');
  expect(parseRelease(text, 'x').map(c => [c.effective, c.kind, c.symbol])).toEqual([['2025-03-28', 'out', 'OLDCO'], ['2025-03-28', 'in', 'NEW&B'], ['2025-03-28', 'in', 'BAJAJ-T']]);
});
