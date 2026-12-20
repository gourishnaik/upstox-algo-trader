import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { istDate, isTradingDay } from '../core/calendar';
import { StoreService } from '../store.service';
import { UpstoxService } from '../upstox.service';
import { MomentumEngine, shareRatioOf } from './engine.service';
import { MomentumMarketService, parseConstituents } from './market.service';
import { MomentumScheduler } from './momentum.scheduler';
import { MomentumStore } from './momentum.store';

/** Small market: 12 stocks, portfolio of 3, short periods. */
const ENV: Record<string, string> = {
  STRATEGY: 'NIFTY500_MOMENTUM', TRADING_MODE: 'PAPER', LIVE_TRADING_ENABLED: 'false', MOMENTUM_INITIAL_CAPITAL: '100000', MOMENTUM_MAX_STOCKS: '3', PAPER_INITIAL_BALANCE: '100000', LIVE_CAPITAL_LIMIT: '10000', LOG_LEVEL: 'ERROR',
  MOMENTUM_SHORT_PERIOD: '10', MOMENTUM_LONG_PERIOD: '20', MOMENTUM_VOLATILITY_PERIOD: '20', MOMENTUM_MIN_VOLATILITY_OBSERVATIONS: '15', MOMENTUM_LIQUIDITY_PERIOD: '10', MOMENTUM_LIQUIDITY_MIN_OBSERVATIONS: '8', MOMENTUM_REQUESTS_PER_MINUTE: '500',
};
const NAMES = 'AAA BBB CCC DDD EEE FFF GGG HHH III JJJ KKK LLL'.split(' ');
const HOLIDAYS = ['2026-12-25', '2027-01-01'];
const at = (date: string, time = '09:16') => new Date(`${date}T${time}:00+05:30`);

const CALENDAR = Array.from({ length: 200 }, (_, i) => new Date(Date.UTC(2026, 7, 3 + i, 12)).toISOString().slice(0, 10)).filter(d => isTradingDay(d, HOLIDAYS));

/** A simulated exchange that publishes a session's candles on the following day, as Upstox does. */
class FakeMarket {
  online = true; down = new Set<string>(); missing = new Set<string>(); wide = new Set<string>(); locked = new Map<string, 'BUY' | 'SELL'>(); calls = { quotes: 0, candles: 0 };
  drift: Record<string, number> = Object.fromEntries(NAMES.map((n, i) => [n, 0.004 - i * 0.0006]));
  splits: { symbol: string; date: string; ratio: number }[] = []; jumps: { symbol: string; date: string; factor: number }[] = [];
  news: { symbol: string; isin: string; ex: string; subject: string; face: number }[] = [];
  extraClosure?: string; now = at('2026-12-18'); published?: string;
  /** Changes of trend from a date on; earlier prices stay as they were. */
  turns: { symbol: string; date: string; drift: number }[] = [];
  private readonly all = CALENDAR;
  days(to: string) { return this.all.filter(d => d <= to && d !== this.extraClosure); }
  /** Price as traded on that day (raw), or restated for later splits as of `asOf`. */
  price(symbol: string, date: string, asOf = date, part: 'open' | 'close' = 'close') {
    const i = this.all.indexOf(date) + 1, k = NAMES.indexOf(symbol), half = part === 'open' ? 0.5 : 0; let p = (100 + k * 17) * Math.exp(this.drift[symbol] * (i - half) + 0.004 * Math.sin(i * 1.7));
    for (const t of this.turns) if (t.symbol === symbol && date >= t.date) p *= Math.exp(t.drift * (i - this.all.indexOf(t.date) - half));
    for (const j of this.jumps) if (j.symbol === symbol && date >= j.date) p *= j.factor;
    for (const s of this.splits) if (s.symbol === symbol && asOf >= s.date) p /= s.ratio;
    return Math.round(p * 100) / 100;
  }
  connected() { return this.online; }
  async holidays() { if (this.down.has('holidays')) throw new Error('HTTP 503'); return HOLIDAYS; }
  async sessions(from: string, to: string) { return this.days(to).filter(d => d >= from && d < istDate(this.now) && d <= (this.published ?? '9999')); }
  async candles(key: string, from: string, to: string) {
    this.calls.candles++; const symbol = key.slice(7); if (this.down.has('candles') || this.down.has(symbol)) throw new Error('HTTP 503');
    return (await this.sessions(from, to)).map(d => ({ timestamp: `${d}T00:00:00+05:30`, open: this.price(symbol, d, istDate(this.now), 'open'), high: 0, low: 0, close: this.price(symbol, d, istDate(this.now)), volume: Math.round((1e7 - NAMES.indexOf(symbol) * 5e5) / (100 + NAMES.indexOf(symbol) * 17)) }));
  }
  async quotes(keys: string[]) {
    this.calls.quotes++; if (this.down.has('quotes')) throw new Error('HTTP 503'); const date = istDate(this.now), out: any = {};
    for (const key of keys) { const s = key.slice(7); if (this.missing.has(s)) continue; const open = this.price(s, date, date, 'open'), price = Math.round(open * 1.004 * 100) / 100, lock = this.locked.get(s), wide = this.wide.has(s); out[key] = { price, open, bid: lock === 'SELL' ? undefined : wide ? price * 0.99 : price, ask: lock === 'BUY' ? undefined : wide ? price * 1.01 : price, tradeTime: this.now.toISOString(), fetchedAt: this.now.toISOString() }; }
    return out;
  }
  async actions() { if (this.down.has('actions')) throw new Error('HTTP 403'); return { asOf: istDate(this.now), at: this.now.toISOString(), rows: this.news }; }
  async instrumentKey(symbol: string) { return `NSE_EQ|${symbol}`; }
  async universe() { return { date: '', source: '', stocks: NAMES.map(symbol => ({ symbol, name: `${symbol} Ltd`, key: `NSE_EQ|${symbol}` })) }; }
}

describe('momentum paper engine', () => {
  const before = { ...process.env }; let dir: string, market: FakeMarket, store: MomentumStore, engine: MomentumEngine, network: jest.SpyInstance;
  const boot = () => { store = new MomentumStore(new StoreService()); engine = new MomentumEngine(store, market as unknown as MomentumMarketService); };
  const tick = async (date: string, time?: string) => { market.now = at(date, time); await engine.tick(market.now); };
  /** Morning, session and evening of each trading day in the range. */
  const live = async (from: string, to: string) => { for (const d of market.days(to)) if (d >= from) { await tick(d, '08:00'); await tick(d, '09:16'); await tick(d, '12:00'); await tick(d, '16:30'); } };
  const state = () => store.get(); const symbols = () => state().ledger.holdings.map(h => h.symbol).sort();
  const balanced = () => { const l = state().ledger; expect(l.cash + l.holdings.reduce((a, h) => a + h.cost + h.entryCharges, 0)).toBeCloseTo(l.initialCapital + l.realizedNet, 3); expect(l.cash).toBeGreaterThanOrEqual(0); };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'momentum-')); process.env = { ...before, ...ENV, DATA_DIR: dir }; market = new FakeMarket(); boot();
    network = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('no network in tests'); });
    for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  });
  afterEach(() => { expect(network).not.toHaveBeenCalled(); jest.restoreAllMocks(); process.env = { ...before }; rmSync(dir, { recursive: true, force: true }); });

  it('ranks on the last completed candle and deploys at the next open, with a reason for each order', async () => {
    await tick('2026-12-18', '08:00');
    expect(state().plan).toMatchObject({ kind: 'INITIAL', signalDate: '2026-12-17', status: 'PENDING', selected: [{ symbol: 'AAA' }, { symbol: 'BBB' }, { symbol: 'CCC' }] });
    expect(state().ledger.holdings).toEqual([]);
    await tick('2026-12-18', '09:16');
    expect(symbols()).toEqual(['AAA', 'BBB', 'CCC']);
    for (const d of state().decisions) { expect(d).toMatchObject({ side: 'BUY', status: 'FILLED', priceSource: 'Opening price', referencePrice: market.price(d.symbol, '2026-12-18', '2026-12-18', 'open') }); expect(d.price).toBeCloseTo(d.referencePrice! * 1.0005, 8); expect(d.charges).toBeGreaterThan(0); expect(d.reason).toMatch(/New in the top 3 \(rank \d/); }
    balanced();
  });

  it('rebalances once after the last session of December and not before', async () => {
    await live('2026-12-18', '2026-12-30');
    expect(state().decisions).toHaveLength(3); expect(state().equity.map(e => e.date).slice(0, 3)).toEqual(['2026-12-17', '2026-12-18', '2026-12-21']);
    market.turns.push({ symbol: 'AAA', date: '2026-12-31', drift: -0.15 });
    await live('2026-12-31', '2026-12-31'); expect(state().executed).toHaveLength(1);
    await live('2027-01-04', '2027-01-08'); // 1 January is a holiday
    expect(state().executed).toEqual(['2026-12-17:INITIAL', '2026-12-31:REBALANCE']);
    const second = state().decisions.slice(3); expect(new Set(second.map(d => d.date))).toEqual(new Set(['2027-01-04']));
    expect(second.find(d => d.symbol === 'AAA')).toMatchObject({ side: 'SELL', status: 'FILLED', reason: expect.stringContaining('Out of the top 3') });
    expect(symbols()).toEqual(['BBB', 'CCC', 'DDD']); expect(state().ledger.trades).toHaveLength(1);
    const order = second.map(d => d.side); expect(order.lastIndexOf('SELL')).toBeLessThan(order.indexOf('BUY')); balanced();
  });

  it('continues after a restart at any moment without repeating an order', async () => {
    for (const d of market.days('2027-01-06')) if (d >= '2026-12-18') for (const t of ['08:00', '09:15', '09:16', '09:17', '15:29', '16:30']) { boot(); await tick(d, t); }
    expect(state().executed).toHaveLength(2);
    const ids = state().decisions.map(d => d.id); expect(new Set(ids).size).toBe(ids.length);
    expect(state().equity.map(e => e.date)).toEqual(market.days('2027-01-05').filter(d => d >= '2026-12-17')); balanced();
  });

  it('runs overlapping ticks once', async () => { await tick('2026-12-18', '08:00'); market.now = at('2026-12-18'); await Promise.all([1, 2, 3].map(() => engine.tick(market.now))); expect(state().decisions).toHaveLength(3); });

  it('an incomplete write leaves the portfolio untouched and the order is made once afterwards', async () => {
    await tick('2026-12-18', '08:00');
    const persist = jest.spyOn(store as any, 'persist').mockImplementation(() => { throw new Error('ENOSPC'); });
    await tick('2026-12-18'); expect(state().ledger.holdings).toEqual([]); expect(state().ledger.cash).toBe(100000);
    persist.mockRestore(); await tick('2026-12-18', '09:17'); expect(state().decisions).toHaveLength(3); balanced();
  });

  it('waits for a missing quote, then skips that stock with the reason and buys the rest at the open', async () => {
    market.missing.add('BBB'); await tick('2026-12-18', '08:00'); await tick('2026-12-18', '09:16'); await tick('2026-12-18', '09:40');
    expect(state().decisions).toEqual([]); expect(engine.status().activity).toContain('BBB (no trade today)');
    await tick('2026-12-18', '09:47');
    expect(symbols()).toEqual(['AAA', 'CCC']); expect(state().decisions.find(d => d.symbol === 'BBB')).toMatchObject({ status: 'SKIPPED', reason: expect.stringContaining('no usable market price') });
    expect(state().decisions.find(d => d.symbol === 'AAA')!.referencePrice).toBe(market.price('AAA', '2026-12-18', '2026-12-18', 'open'));
    expect(state().pendingBuys).toEqual([expect.objectContaining({ symbol: 'BBB' })]);
    market.missing.delete('BBB'); await tick('2026-12-21', '08:00'); await tick('2026-12-21', '09:16');
    expect(symbols()).toEqual(['AAA', 'BBB', 'CCC']); expect(state().pendingBuys).toEqual([]);
    expect(state().decisions).toEqual(expect.arrayContaining([expect.objectContaining({ symbol: 'BBB', status: 'FILLED', reason: expect.stringContaining('Retry') })]));
  });

  it('does not buy a stock locked at the upper limit or sell one without buyers', async () => {
    market.locked.set('AAA', 'BUY'); await tick('2026-12-18', '08:00'); await tick('2026-12-18'); await tick('2026-12-18', '09:50');
    expect(symbols()).toEqual(['BBB', 'CCC']); expect(state().decisions.find(d => d.symbol === 'AAA')!.reason).toContain('no sellers');
    market.locked.set('BBB', 'SELL'); market.turns.push({ symbol: 'BBB', date: '2026-12-21', drift: -0.03 });
    for (const d of market.days('2027-01-04')) if (d > '2026-12-18') for (const t of ['08:00', '09:16', '09:50', '16:30']) await tick(d, t);
    expect(state().ledger.holdings.find(h => h.symbol === 'BBB')!.exitPending).toBeDefined();
    market.locked.clear(); await tick('2027-01-05'); expect(symbols()).not.toContain('BBB'); balanced();
  });

  it('rejects a wide bid/ask spread and retries the purchase later', async () => {
    market.wide.add('AAA'); await tick('2026-12-18', '08:00'); await tick('2026-12-18', '09:16'); await tick('2026-12-18', '09:50');
    expect(symbols()).toEqual(['BBB', 'CCC']); expect(state().pendingBuys).toEqual([expect.objectContaining({ symbol: 'AAA' })]);
    market.wide.clear(); await tick('2026-12-21', '08:00'); await tick('2026-12-21', '09:16');
    expect(symbols()).toEqual(['AAA', 'BBB', 'CCC']); expect(state().pendingBuys).toEqual([]); balanced();
  });

  it('survives outages of every data source and then carries on', async () => {
    for (const source of ['holidays', 'candles', 'quotes']) market.down.add(source);
    await tick('2026-12-18', '08:00'); expect(state().plan).toBeUndefined(); market.down.delete('holidays');
    await tick('2026-12-18', '08:15'); expect(state().plan).toBeUndefined(); expect(engine.status().problems).toEqual([expect.objectContaining({ step: 'ranking', fault: true })]); market.down.delete('candles');
    await tick('2026-12-18', '08:30'); expect(state().plan).toBeDefined();
    await tick('2026-12-18', '09:16'); expect(state().decisions).toEqual([]); market.down.delete('quotes');
    await tick('2026-12-18', '09:20'); expect(symbols()).toEqual(['AAA', 'BBB', 'CCC']); expect(engine.status().problems).toEqual([]);
  });

  it('does not rank when too many candles are missing', async () => {
    market.down.add('FFF'); await tick('2026-12-18', '08:00'); expect(state().plan).toBeUndefined(); expect(engine.status().problems[0].message).toContain('11 of 12');
  });

  it('never sells a holding because its candles could not be loaded', async () => {
    process.env.MOMENTUM_MIN_COVERAGE_PERCENT = '50'; await live('2026-12-18', '2026-12-31'); market.down.add('AAA');
    await tick('2027-01-04', '08:00'); expect(engine.status().problems.some(p => /AAA|503/.test(p.message))).toBe(true); expect(symbols()).toContain('AAA'); expect(state().executed).toHaveLength(1);
  });

  it('waits for the login, then uses the traded price because the open has passed', async () => {
    market.online = false; await tick('2026-12-18', '08:00'); await tick('2026-12-18', '09:16'); expect(state().decisions).toEqual([]); expect(engine.status().activity).toContain('login');
    market.online = true; await tick('2026-12-18', '11:00'); const d = state().decisions[0];
    expect(d.priceSource).toContain('Last traded price'); expect(d.referencePrice).toBeCloseTo(market.price('AAA', '2026-12-18', '2026-12-18', 'open') * 1.004, 1);
  });

  it('catches up after being offline over a rebalance: values the missed days and trades once', async () => {
    await live('2026-12-18', '2026-12-28'); boot(); await tick('2027-01-11', '08:00');
    expect(state().plan).toMatchObject({ kind: 'REBALANCE', signalDate: '2026-12-31', status: 'PENDING' });
    expect(state().equity.map(e => e.date)).toEqual(market.days('2027-01-08').filter(d => d >= '2026-12-17'));
    await live('2027-01-11', '2027-01-13'); expect(state().executed).toHaveLength(2); balanced();
  });

  it('waits overnight for candles that are published late', async () => {
    await tick('2026-12-18', '08:00'); await tick('2026-12-18'); await tick('2026-12-18', '16:30'); await tick('2026-12-18', '22:00');
    expect(state().equity).toHaveLength(1); expect(engine.status().problems).toEqual(expect.arrayContaining([expect.objectContaining({ fault: false, message: expect.stringContaining('waiting for the daily candles of 2026-12-18') })]));
    await tick('2026-12-19', '01:00'); expect(state().equity.at(-1)!.date).toBe('2026-12-18');
  });

  it('does nothing on weekends and holidays', async () => {
    await live('2026-12-18', '2026-12-24'); const n = market.calls.quotes;
    for (const d of ['2026-12-25', '2026-12-26', '2026-12-27']) await tick(d, '10:00'); expect(market.calls.quotes).toBe(n);
  });

  it('uses the last real session when the exchange closed unexpectedly on the rebalance day', async () => {
    market.extraClosure = '2026-12-31'; await live('2026-12-18', '2026-12-30'); for (const d of ['2027-01-04', '2027-01-05']) for (const t of ['08:00', '09:16', '10:00']) await tick(d, t);
    expect(state().plan).toMatchObject({ due: '2026-12-31', signalDate: '2026-12-30', status: 'EXECUTED' }); expect(state().executed).toHaveLength(2);
  });

  it.each([[2], [5], [1.5]])('applies a 1:%s split to the share count and keeps the value', async ratio => {
    await live('2026-12-18', '2026-12-21'); const h = () => state().ledger.holdings.find(x => x.symbol === 'AAA')!, shares = h().quantity;
    market.splits.push({ symbol: 'AAA', date: '2026-12-22', ratio }); await live('2026-12-22', '2026-12-24');
    expect(h().quantity).toBe(Math.floor(shares * ratio)); expect(state().corporateActions).toHaveLength(1);
    const curve = state().equity.map(e => e.equity); for (let i = 1; i < curve.length; i++) expect(Math.abs(curve[i] / curve[i - 1] - 1)).toBeLessThan(0.02); balanced();
  });

  it('applies a split that falls on the day after the purchase', async () => {
    market.splits.push({ symbol: 'AAA', date: '2026-12-21', ratio: 5 }); await live('2026-12-18', '2026-12-18'); const shares = state().ledger.holdings.find(x => x.symbol === 'AAA')!.quantity;
    await live('2026-12-21', '2026-12-23'); expect(state().ledger.holdings.find(x => x.symbol === 'AAA')!.quantity).toBe(shares * 5); balanced();
  });

  const aaa = () => state().ledger.holdings.find(h => h.symbol === 'AAA')!;
  it('counts a crash as a loss on the day it happens', async () => {
    await live('2026-12-18', '2026-12-21'); const before = state().equity.at(-1)!.equity, value = aaa().quantity * aaa().lastPrice; market.jumps.push({ symbol: 'AAA', date: '2026-12-22', factor: 0.4 });
    await tick('2026-12-22', '09:16'); expect(engine.status().holdings.find(h => h.symbol === 'AAA')).toMatchObject({ live: true }); expect(engine.status().money.equity).toBeLessThan(before - value * 0.55);
    await tick('2026-12-22', '16:30'); await tick('2026-12-23', '08:00'); expect(state().equity.at(-1)).toMatchObject({ date: '2026-12-22' }); expect(state().equity.at(-1)!.equity).toBeLessThan(before - value * 0.55); expect(state().gaps).toEqual({}); balanced();
  });
  it('without announcements it doubts a jump for three sessions before it accepts it', async () => {
    await live('2026-12-18', '2026-12-21'); market.down.add('actions'); market.jumps.push({ symbol: 'AAA', date: '2026-12-22', factor: 0.4 });
    await live('2026-12-22', '2026-12-23'); expect(engine.status().holdings.find(h => h.symbol === 'AAA')!.warning).toBeDefined(); expect(engine.status().problems).toEqual(expect.arrayContaining([expect.objectContaining({ step: 'corporate actions', fault: true })])); expect(state().equity.at(-1)!.drawdownPct).toBeLessThan(5);
    await live('2026-12-24', '2026-12-30'); expect(state().equity.at(-1)!.drawdownPct).toBeGreaterThan(10); balanced();
  });
  it('credits a demerger at its value instead of showing a loss, once', async () => {
    await live('2026-12-18', '2026-12-21'); const equity = state().equity.at(-1)!.equity, shares = aaa().quantity; market.jumps.push({ symbol: 'AAA', date: '2026-12-22', factor: 0.4 }); market.news.push({ symbol: 'AAA', isin: '', ex: '2026-12-22', subject: 'Demerger', face: 10 });
    await tick('2026-12-22', '09:16'); expect(engine.status().money.equity / equity).toBeCloseTo(1, 1); boot(); await live('2026-12-22', '2026-12-30');
    expect(state().corporateActions).toHaveLength(1); expect(aaa().quantity).toBe(shares); expect(state().ledger.income).toBeGreaterThan(0); for (const e of state().equity) expect(Math.abs(e.equity / equity - 1)).toBeLessThan(0.05); balanced();
  });
  it('credits a dividend once to shares held before the ex-date, also after restarts and days offline', async () => {
    market.news.push({ symbol: 'AAA', isin: '', ex: '2026-12-18', subject: 'Interim Dividend - Rs 3 Per Share', face: 10 }, { symbol: 'AAA', isin: '', ex: '2026-12-22', subject: 'Interim Dividend - Rs 2 Per Share', face: 10 }, { symbol: 'BBB', isin: '', ex: '2026-12-23', subject: 'Dividend - Re 1 Per Share', face: 10 });
    await live('2026-12-18', '2026-12-21'); const a = aaa().quantity, b = state().ledger.holdings.find(h => h.symbol === 'BBB')!.quantity; expect(state().ledger.income).toBe(0); // bought on its ex-date: not entitled
    await tick('2026-12-22', '09:16'); boot(); await tick('2026-12-22', '09:17'); expect(state().ledger.income).toBeCloseTo(2 * a); boot(); await tick('2026-12-28', '08:00');
    expect(state().ledger.income).toBeCloseTo(2 * a + b); expect(engine.status().money.dividends).toBeCloseTo(2 * a + b); balanced();
  });
  it('adjusts the ranking for a demerger', async () => {
    const day = '2026-12-10'; market.jumps.push({ symbol: 'AAA', date: day, factor: 0.4 }); await tick('2026-12-18', '08:00'); expect(state().ranking!.ranked[0].symbol).not.toBe('AAA');
    rmSync(join(dir, 'momentum-state.json')); boot(); market.news.push({ symbol: 'AAA', isin: '', ex: day, subject: 'Demerger', face: 10 }); await tick('2026-12-18', '08:00'); expect(state().ranking!.ranked[0].symbol).toBe('AAA'); expect(state().ranking!.warnings).toEqual({});
  });
  it('does not rank without the announcements', async () => { market.down.add('actions'); await tick('2026-12-18', '08:00'); expect(state().plan).toBeUndefined(); market.down.clear(); await tick('2026-12-18', '08:20'); expect(state().plan).toBeDefined(); });

  it('a halt stops every order, survives a restart and ends only on resume', async () => {
    await tick('2026-12-18', '08:00'); engine.halt('test'); await tick('2026-12-18', '09:16'); boot(); await tick('2026-12-18', '10:00'); expect(state().decisions).toEqual([]); expect(engine.status()).toMatchObject({ halt: { reason: 'test' }, activity: expect.stringContaining('halted') });
    engine.resume(); await tick('2026-12-18', '10:01'); expect(state().decisions).toHaveLength(3); expect(state().decisions[0].priceSource).toContain('Last traded price');
  });
  it('EMERGENCY_STOP halts it too', async () => { process.env.EMERGENCY_STOP = 'true'; await live('2026-12-18', '2026-12-18'); expect(state().decisions).toEqual([]); delete process.env.EMERGENCY_STOP; await live('2026-12-21', '2026-12-21'); expect(state().decisions).toHaveLength(3); });
  it('books that do not add up are discarded and halt execution', async () => {
    await tick('2026-12-18', '08:00'); store.transaction(x => { x.ledger.realizedNet = 500; }); await tick('2026-12-18', '09:16'); expect(state().ledger.holdings).toEqual([]); expect(state().halt!.reason).toContain('do not add up');
  });
  it.each([['09:16', '09:20'], ['09:14', '09:16']])('login at %s: prices of that moment unless it was before the open', async (login, trade) => {
    market.online = false; await tick('2026-12-18', '08:00'); if (login > '09:15') await tick('2026-12-18', login); market.online = true; if (login < '09:15') await tick('2026-12-18', login); await tick('2026-12-18', trade);
    expect(state().decisions[0].priceSource).toContain(login < '09:15' ? 'Opening price' : 'Last traded price');
  });
  it('warns before the open when a login is missing', async () => {
    const log = jest.spyOn(store, 'log'); market.online = false; await tick('2026-12-18', '08:10'); expect(log.mock.calls.filter(c => c[0] === 'WARN')).toEqual([]); await tick('2026-12-18', '08:31'); await tick('2026-12-18', '08:32');
    expect(log.mock.calls.filter(c => c[0] === 'WARN' && /login before 09:15/.test(c[1]))).toHaveLength(1);
  });
  it('keeps the portfolio of the previous version and only ranks again', async () => {
    await tick('2026-12-18', '08:00'); const file = join(dir, 'momentum-state.json'), old = JSON.parse(readFileSync(file, 'utf8')); old.schemaVersion = 1; old.ledger.cash = old.ledger.initialCapital = 1000000; writeFileSync(file, JSON.stringify(old)); boot();
    expect(state()).toMatchObject({ schemaVersion: 2, ledger: { cash: 1000000 } }); expect(state().plan).toBeUndefined(); expect(state().ranking).toBeUndefined();
  });

  it('closes a holding that has stopped trading for good', async () => {
    await live('2026-12-18', '2026-12-21'); const real = market.candles.bind(market); market.missing.add('AAA'); market.candles = async (k, f, t) => (await real(k, f, t)).filter(c => !k.endsWith('AAA') || c.timestamp < '2026-12-22');
    process.env.MOMENTUM_MIN_COVERAGE_PERCENT = '50'; for (const d of market.days('2027-01-22')) if (d >= '2026-12-22') for (const t of ['08:00', '09:16', '09:50', '16:30']) await tick(d, t);
    expect(symbols()).not.toContain('AAA'); expect(state().ledger.trades).toEqual(expect.arrayContaining([expect.objectContaining({ symbol: 'AAA', exit: 'DELISTED', averageSell: 0 })])); balanced();
  });

  it('keeps protections off by default and sells at the next open when one is enabled', async () => {
    const crash = () => { for (const [i, d] of ['2026-12-21', '2026-12-22', '2026-12-23'].entries()) market.jumps.push({ symbol: 'AAA', date: d, factor: [0.9, 0.9, 0.95][i] }); };
    crash(); await live('2026-12-18', '2026-12-28'); expect(symbols()).toContain('AAA');
    rmSync(join(dir, 'momentum-state.json')); process.env.MOMENTUM_STOP_LOSS_ENABLED = 'true'; market = new FakeMarket(); crash(); boot(); await live('2026-12-18', '2026-12-28');
    expect(state().decisions.filter(d => d.side === 'SELL')).toEqual([expect.objectContaining({ symbol: 'AAA', date: '2026-12-23', reason: expect.stringContaining('below the average cost') })]); balanced();
  });

  it('refuses to run on a damaged state file and leaves the file alone', () => {
    const file = join(dir, 'momentum-state.json'); writeFileSync(file, '{"cash":'); boot(); expect(store.ready).toBe(false); expect(store.error).toContain('Cannot read'); expect(readFileSync(file, 'utf8')).toBe('{"cash":');
  });

  it('keeps its cash apart from the MA trend book', async () => {
    process.env.STRATEGY = 'MA_TREND,NIFTY500_MOMENTUM'; const main = new StoreService(); await live('2026-12-18', '2026-12-18'); expect(main.book().portfolio.cash).toBe(100000); expect(main.book().positions).toEqual([]); expect(state().ledger.cash).toBeLessThan(5000);
  });

  it('reports figures on the dashboard that add up', async () => {
    await live('2026-12-18', '2027-01-06'); const s = engine.status(at('2027-01-06', '18:00')), m = s.money;
    expect(m.equity).toBeCloseTo(m.cash + m.holdingsValue, 6); expect(m.netProfit).toBeCloseTo(m.realizedNet + m.unrealized - s.holdings.reduce((a, h) => a + h.entryCharges, 0), 3); expect(m.grossProfit - m.netProfit).toBeCloseTo(m.charges, 6);
    expect(s.next).toMatchObject({ signalDate: '2027-06-30', provisional: false }); expect(s.trades.winRatePct === null || s.trades.winRatePct >= 0).toBe(true); expect(s.decisions.every(d => d.reason.length > 10)).toBe(true); expect(() => JSON.stringify(s)).not.toThrow();
  });

  it('allows one engine per data directory', () => {
    process.env.AUTO_START = 'true'; const spy = jest.spyOn(engine, 'tick').mockResolvedValue(undefined), first = new MomentumScheduler(store, engine); first.onModuleInit();
    const lock = join(dir, 'momentum.lock'); expect(existsSync(lock)).toBe(true); first.onModuleDestroy(); expect(existsSync(lock)).toBe(false);
    writeFileSync(lock, JSON.stringify({ pid: 999999, host: 'other', heartbeat: new Date().toISOString() })); spy.mockClear();
    const second = new MomentumScheduler(store, engine); second.onModuleInit(); second.onModuleDestroy(); expect(spy).not.toHaveBeenCalled(); expect(existsSync(lock)).toBe(true);
  });
});

describe('paper trading cannot reach the broker', () => {
  const before = { ...process.env }; let dir: string; const sent: string[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'momentum-')); process.env = { ...before, ...ENV, DATA_DIR: dir }; sent.length = 0;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => { sent.push(`${init?.method || 'GET'} ${url}`); return new Response(JSON.stringify({ status: 'success', data: { order_ids: ['X'], gtt_order_ids: ['X'] } }), { status: 200 }); });
    for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  });
  afterEach(() => { jest.restoreAllMocks(); process.env = { ...before }; rmSync(dir, { recursive: true, force: true }); });
  const client = () => { const s = new StoreService(); s.update(x => { x.accessToken = 't'; x.tokenIssuedAt = new Date().toISOString(); }); return new UpstoxService(s); };
  const orders: [string, (u: UpstoxService) => Promise<unknown>][] = [
    ['market order', u => u.placeMarketOrder({ instrumentKey: 'k', side: 'BUY', quantity: 1, tag: 't' })], ['GTT', u => u.placeGttStop({ instrumentKey: 'k', quantity: 1, triggerPrice: 1 })],
    ['GTT change', u => u.modifyGttStop({ gttId: 'g', quantity: 1, triggerPrice: 1 })], ['GTT cancel', u => u.cancelGtt('g')], ['order cancel', u => u.cancelOrder('o')],
  ];
  it.each(orders)('%s: refused in PAPER before anything is sent', async (_name, call) => { const u = client(); await expect((async () => call(u))()).rejects.toThrow(/Blocked/); expect(sent).toEqual([]); });
  it.each([[{ TRADING_MODE: 'PAPER', LIVE_TRADING_CONFIRMATION: 'I_UNDERSTAND_LIVE_ORDERS' }], [{ TRADING_MODE: 'LIVE' }], [{ TRADING_MODE: 'LIVE', LIVE_TRADING_CONFIRMATION: 'I_UNDERSTAND_LIVE_ORDERS', LIVE_TRADING_ENABLED: 'false' }]])('refused with %j', async env => {
    delete process.env.LIVE_TRADING_ENABLED; Object.assign(process.env, env); const u = client(); for (const [, call] of orders.slice(0, 3)) await expect((async () => call(u))()).rejects.toThrow(/Blocked/); expect(sent).toEqual([]);
  });
  it('still lets the existing strategy trade live when it is fully unlocked', async () => {
    delete process.env.LIVE_TRADING_ENABLED; Object.assign(process.env, { TRADING_MODE: 'LIVE', LIVE_TRADING_CONFIRMATION: 'I_UNDERSTAND_LIVE_ORDERS' });
    await expect(client().placeMarketOrder({ instrumentKey: 'k', side: 'BUY', quantity: 1, tag: 't' })).resolves.toBe('X'); expect(sent).toEqual(['POST https://api-hft.upstox.com/v3/order/place']);
  });
  it('the engine only sees a market service without order methods', () => {
    const methods = Object.getOwnPropertyNames(MomentumMarketService.prototype); expect(methods.filter(m => /order|gtt|place|cancel|modify|buy|sell/i.test(m))).toEqual([]);
    for (const f of ['engine.service.ts', 'momentum.controller.ts', 'momentum.scheduler.ts', 'momentum.store.ts']) expect(readFileSync(join(__dirname, f), 'utf8')).not.toMatch(/UpstoxService|ExecutionService|BrokerStopService|StrategyService/);
    for (const m of readFileSync(join(__dirname, 'market.service.ts'), 'utf8').matchAll(/this\.upstox\.(\w+)/g)) expect(['token', 'quotes']).toContain(m[1]);
  });
});

describe('market data helpers', () => {
  it('reads the constituent list and leaves out placeholders', () => {
    const csv = 'Company Name,Industry,Symbol,Series,ISIN Code\n"Big, Co Ltd.",X,BIG,EQ,INE002A01018\nDummy,X,DUMMYABC,EQ,INE002A01019\nMM,X,M&M,EQ,INE101A01026\n';
    expect(parseConstituents(csv)).toEqual([{ symbol: 'BIG', name: 'Big, Co Ltd.', key: 'NSE_EQ|INE002A01018' }, { symbol: 'M&M', name: 'MM', key: 'NSE_EQ|INE101A01026' }]);
    expect(() => parseConstituents('<html>blocked</html>')).toThrow();
  });
  it('recognises common split and bonus ratios in rounded prices', () => { for (const [f, r] of [[0.4998, 2], [0.2001, 5], [0.1, 10], [0.6668, 1.5], [0.909, 1.1], [10.01, 0.1]]) expect(shareRatioOf(f)).toBeCloseTo(r, 10); });
});
