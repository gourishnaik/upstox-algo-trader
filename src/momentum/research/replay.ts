/**
 * Runs the real paper engine through past sessions: ticks before, during and after market hours,
 * quotes, overnight candles and the state file, with NSE prices in place of Upstox. The result must
 * match the backtest, which shows that both implement the same strategy.
 *
 *   npm run momentum:replay -- [--from 2016-12-19] [--to 2026-12-17] [--state <new directory>]
 *
 * Corporate actions reach the engine as NSE's announcements and as candles restated for splits and
 * bonuses only, exactly as they do live.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { addDays, istDate } from '../../core/calendar';
import { StoreService } from '../../store.service';
import { Announcement, changesShareCount, readAnnouncements } from '../core/corporate-actions';
import { equityOf } from '../core/portfolio';
import { MomentumEngine } from '../engine.service';
import { MomentumMarketService } from '../market.service';
import { loadMomentumConfig } from '../momentum.config';
import { MomentumStore } from '../momentum.store';
import { MomentumBacktest } from './backtest';
import { adjustmentFactors, Dataset, DatasetStock } from './dataset';
import { argument } from './download';

export function historicalMarket(data: Dataset, engine: MomentumBacktest, rows: Announcement[]) {
  const { sessions } = data, index = new Map(sessions.map((s, i) => [s, i])), stocks = new Map(data.stocks.map(s => [s.symbol, s]));
  // Upstox restates its candles for splits and bonuses only.
  const restated = new Map(data.stocks.map(s => [s.symbol, { ...s, events: s.events.filter(e => changesShareCount(e.kind)) } as DatasetStock]));
  /** Candles of day d are out from the next day on, as with Upstox. */
  const market = {
    now: new Date(), connected: () => true, instrumentKey: async (symbol: string) => symbol,
    holidays: async () => { const open = new Set(sessions), out: string[] = []; for (let t = Date.parse(`${sessions[0]}T12:00Z`); t < Date.parse('2027-12-31T12:00Z'); t += 86400000) { const d = new Date(t).toISOString().slice(0, 10); if (!open.has(d) && d <= sessions[sessions.length - 1]) out.push(d); } return out; },
    sessions: async (from: string, to: string) => sessions.filter(d => d >= from && d <= to && d < istDate(market.now)),
    candles: async (key: string, from: string, to: string) => {
      const s = stocks.get(key)!, today = istDate(market.now); let basis = sessions.findIndex(d => d >= today); if (basis < 0) basis = sessions.length - 1;
      const factors = adjustmentFactors(restated.get(key)!, basis, basis + 1), out = [];
      for (let i = 0; i <= basis; i++) if (sessions[i] >= from && sessions[i] <= to && sessions[i] < today && s.close[i]) out.push({ timestamp: sessions[i], open: s.open[i]! * factors[i], high: 0, low: 0, close: s.close[i]! * factors[i], volume: (s.turnover[i] ?? 0) / (s.close[i]! * factors[i]) });
      return out;
    },
    quotes: async (keys: string[]) => { const i = index.get(istDate(market.now)), at = market.now.toISOString(); return Object.fromEntries(i === undefined ? [] : keys.filter(k => stocks.get(k)?.open[i]).map(k => [k, { price: stocks.get(k)!.open[i]!, open: stocks.get(k)!.open[i]!, tradeTime: at, fetchedAt: at }])); },
    actions: async () => { const asOf = istDate(market.now), from = addDays(asOf, -455), to = addDays(asOf, 45); return { asOf, at: market.now.toISOString(), rows: rows.filter(r => r.ex >= from && r.ex <= to) }; },
    universe: async () => { const signal = sessions.filter(d => d < istDate(market.now)).at(-1)!; return { date: signal, source: '', stocks: engine.universe(signal).map(s => ({ symbol: s.symbol, name: s.symbol, key: s.symbol })) }; },
  };
  return market;
}

async function main() {
  const root = join(process.cwd(), 'data', 'momentum'), dir = argument('state', mkdtempSync(join(tmpdir(), 'momentum-replay-')));
  if (existsSync(join(dir, 'momentum-state.json'))) throw new Error(`${dir} already holds a portfolio; give an empty directory`);
  Object.assign(process.env, { STRATEGY: 'NIFTY500_MOMENTUM', TRADING_MODE: 'PAPER', LIVE_TRADING_ENABLED: 'false', DATA_DIR: dir, LOG_LEVEL: 'ERROR', MOMENTUM_DAILY_RANKING: 'false' }); process.env.PAPER_INITIAL_BALANCE ||= '100000';
  const data: Dataset = JSON.parse(readFileSync(argument('data', join(root, 'dataset.json')), 'utf8'));
  const actions = argument('actions', join(root, 'raw', 'ca')), byName = new Map(data.stocks.flatMap(s => s.aliases.map(a => [a, s.symbol] as const)));
  const rows = readAnnouncements(readdirSync(actions).sort().flatMap(f => JSON.parse(readFileSync(join(actions, f), 'utf8')))).flatMap(r => (byName.has(r.symbol) ? [{ ...r, symbol: byName.get(r.symbol)!, isin: '' }] : []));
  const backtest = new MomentumBacktest(data, JSON.parse(readFileSync(argument('membership', join(process.cwd(), 'src', 'momentum', 'research', 'nifty500-membership.json')), 'utf8')));
  const to = argument('to', data.sessions.at(-1)!), from = argument('from', data.sessions.at(-250)!), expected = backtest.run(loadMomentumConfig(), { from, to });
  const market = historicalMarket(data, backtest, rows), store = new MomentumStore(new StoreService()), engine = new MomentumEngine(store, market as unknown as MomentumMarketService);
  for (const d of data.sessions.filter(x => x >= from && x <= to)) for (const t of ['08:00', '09:16', '09:50', '16:30']) { market.now = new Date(`${d}T${t}:00+05:30`); await engine.tick(market.now); }
  market.now = new Date(Date.parse(`${to}T02:00:00+05:30`) + 86400000); await engine.tick(market.now);

  const s = store.get(), book = new Map(expected.equity.map(e => [e.date, e.equity])), gaps = s.equity.filter(e => book.has(e.date)).map(e => ({ date: e.date, pct: (e.equity / book.get(e.date)! - 1) * 100 }));
  const worst = gaps.reduce((a, g) => (Math.abs(g.pct) > Math.abs(a.pct) ? g : a), gaps[0]), key = (d: { date: string; side: string; symbol: string; quantity: number }) => `${d.date} ${d.side} ${d.symbol} ${d.quantity}`;
  const a = expected.decisions.filter(d => d.status === 'FILLED').map(key), b = s.decisions.filter(d => d.status === 'FILLED').map(key), setA = new Set(a), setB = new Set(b);
  console.log(`${from} to ${to}: ${gaps.length} of ${expected.equity.length} sessions valued, ${s.executed.length} plans executed`);
  console.log(`Final equity: paper engine ${equityOf(s.ledger).toFixed(2)}, backtest ${expected.finalEquity.toFixed(2)}; largest daily difference ${worst.pct.toFixed(4)}% on ${worst.date}`);
  console.log(`Orders: ${b.length} in the engine, ${a.length} in the backtest, ${a.filter(x => setB.has(x)).length} identical`);
  const different = [...a.filter(x => !setB.has(x)).map(x => `  backtest only: ${x}`), ...b.filter(x => !setA.has(x)).map(x => `  engine only:   ${x}`)]; if (different.length) console.log(different.slice(0, 40).join('\n'));
  console.log(`Dividends, rights and demergers: paper engine ${s.ledger.income.toFixed(2)}, backtest ${expected.ledger.income.toFixed(2)}`);
  for (const c of s.corporateActions.filter(x => !/: dividend,/.test(x.text))) console.log(`  ${c.date} ${c.text}`);
  console.log(`State: ${dir}`);
}
if (require.main === module) void main().catch(e => { console.error(e); process.exit(1); });
