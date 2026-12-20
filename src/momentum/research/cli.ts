/**
 * Runs the 1-, 5- and 10-year backtests of the Nifty 500 momentum rotation and writes the report
 * shown on the dashboard.
 *
 *   npm run momentum:backtest -- [--data data/momentum/dataset.json] [--tri data/momentum/raw/tri]
 *                                [--to 2026-12-17] [--out data/momentum/reports]
 *
 * The baseline always uses the strategy's specified values, not local overrides: the point is to
 * test the published rules. Optional protections are separate runs and never feed back into it.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { computeMetrics } from '../../backtest/metrics';
import { addDays } from '../../core/calendar';
import { Candle } from '../../domain';
import { loadMomentumConfig, MomentumConfig } from '../momentum.config';
import { BacktestRun, Disputed, MomentumBacktest } from './backtest';
import { argument } from './download';
import { estimateEquityTax } from './tax';

const readTri = (path: string): Candle[] => readFileSync(path, 'utf8').trim().split('\n').slice(1).map(l => l.split(',')).map(([d, v]) => ({ timestamp: d, open: +v, high: +v, low: +v, close: +v, volume: 0 }));
const BASELINE = { STRATEGY: 'NIFTY500_MOMENTUM' };
const FREE = { MOMENTUM_BROKERAGE_PER_ORDER: '0', MOMENTUM_STT_BUY_PERCENT: '0', MOMENTUM_STT_SELL_PERCENT: '0', MOMENTUM_EXCHANGE_TXN_PERCENT: '0', MOMENTUM_SEBI_FEE_PERCENT: '0', MOMENTUM_STAMP_DUTY_BUY_PERCENT: '0', MOMENTUM_DP_CHARGE_PER_SELL: '0', MOMENTUM_SLIPPAGE_PERCENT: '0' };

export function summarise(run: BacktestRun, benchmark: Candle[]) {
  const index = new Map(run.equity.map((p, i) => [p.date, i]));
  const trades = run.ledger.trades.map(t => ({ netPnl: t.netPnl, charges: t.charges, sessionsHeld: (index.get(t.exitDate) ?? 0) - (index.get(t.entryDate) ?? 0) + 1, exitReason: t.exit, returnPct: t.returnPct / 100 }));
  // The benchmark starts at the close before the first purchases.
  let start = benchmark.findIndex(c => c.timestamp >= run.from) - 1; if (start < 0) start = 0;
  const m = computeMetrics(run.capital, run.equity.map(p => ({ ...p, inPosition: p.cash < p.equity })), trades, benchmark.slice(start).filter(c => c.timestamp <= run.to), 0);
  const tax = estimateEquityTax(run.ledger.trades);
  return {
    from: run.from, to: run.to, years: m.years, finalEquity: run.finalEquity, liquidationValue: run.liquidationValue, netProfit: m.netProfit, returnPct: m.netProfitPct, cagrPct: m.cagrPct, maxDrawdownPct: m.maxDrawdownPct,
    drawdownFrom: m.maxDrawdownPeakDate, drawdownTo: m.maxDrawdownTroughDate, sharpe: m.sharpe, completedTrades: m.trades, winRatePct: m.winRatePct, profitFactor: Number.isFinite(m.profitFactor) ? m.profitFactor : null,
    charges: run.ledger.charges, slippage: run.ledger.slippage, dividends: run.ledger.income, averageCashPct: (run.equity.reduce((a, p) => a + p.cash / p.equity, 0) / run.equity.length) * 100,
    skipped: run.decisions.filter(d => d.status === 'SKIPPED').length, exits: m.exitReasons, delisted: run.delisted, tax,
    benchmark: { returnPct: m.benchmark.buyAndHoldReturnPct, cagrPct: m.benchmark.buyAndHoldCagrPct, maxDrawdownPct: m.benchmark.buyAndHoldMaxDrawdownPct },
  };
}

function main() {
  const root = join(process.cwd(), 'data', 'momentum'), out = argument('out', join(root, 'reports')), tri = argument('tri', join(root, 'raw', 'tri'));
  const membership = JSON.parse(readFileSync(argument('membership', join(process.cwd(), 'src', 'momentum', 'research', 'nifty500-membership.json')), 'utf8'));
  const data = JSON.parse(readFileSync(argument('data', join(root, 'dataset.json')), 'utf8')), engine = new MomentumBacktest(data, membership);
  const nifty500 = readTri(join(tri, 'nifty500.csv')), momentum50 = readTri(join(tri, 'nifty500-momentum50.csv'));
  const to = argument('to', data.sessions.at(-1)), years = (n: number) => addDays(`${Number(to.slice(0, 4)) - n}${to.slice(4)}`, 1);
  const config = (env: Record<string, string> = {}): MomentumConfig => loadMomentumConfig({ ...BASELINE, ...env });
  const test = (from: string, env: Record<string, string> = {}, disputed?: Disputed) => { const run = engine.run(config(env), { from, to, disputed }); return { run, ...summarise(run, nifty500) }; };
  const f = (x: number, d = 2) => x.toFixed(d), inr = (x: number) => `₹${Math.round(x).toLocaleString('en-IN')}`;

  const baseline = [1, 5, 10].map(n => {
    const r = test(years(n)), m50 = summarise(r.run, momentum50).benchmark;
    console.log(`\n=== ${n}-year baseline ${r.from} → ${r.to} ===\n  Final equity ${inr(r.finalEquity)} (if sold: ${inr(r.liquidationValue)}) | return ${f(r.returnPct)}% | CAGR ${f(r.cagrPct)}% | max DD ${f(r.maxDrawdownPct)}% (${r.drawdownFrom} → ${r.drawdownTo}) | Sharpe ${f(r.sharpe)}\n  ${r.completedTrades} completed trades, win rate ${f(r.winRatePct)}% | charges ${inr(r.charges)}, slippage ${inr(r.slippage)}, dividends ${inr(r.dividends)} | average cash ${f(r.averageCashPct)}% | ${r.skipped} skipped${r.delisted.length ? ` | delisted ${r.delisted.join(', ')}` : ''}`);
    console.log(`  Nifty 500 TRI        : ${f(r.benchmark.returnPct)}% | CAGR ${f(r.benchmark.cagrPct)}% | max DD ${f(r.benchmark.maxDrawdownPct)}%\n  Momentum 50 TRI      : ${f(m50.returnPct)}% | CAGR ${f(m50.cagrPct)}% | max DD ${f(m50.maxDrawdownPct)}%`);
    for (const x of r.run.rankings) console.log(`    ${x.date} [${x.eligible}/${x.universe}] ${x.selected.join(' ')}`);
    const { run, ...summary } = r;
    return { label: `${n} year${n > 1 ? 's' : ''}`, ...summary, momentum50: m50, rankings: run.rankings, trades: run.ledger.trades, equity: run.equity, benchmarks: { nifty500, momentum50 } };
  });

  const ten = years(10), compare = (label: string, env: Record<string, string>, disputed?: Disputed) => {
    const row = { label, periods: [1, 5, 10].map(n => { const { run: _run, ...s } = test(years(n), env, disputed); return { ...s, years: n }; }) };
    console.log(`  ${label.padEnd(52)} ${row.periods.map(p => `${String(p.years).padStart(2)}y CAGR ${f(p.cagrPct).padStart(6)}% DD ${f(p.maxDrawdownPct, 1).padStart(5)}%`).join(' | ')}`);
    return row;
  };
  console.log('\n=== Optional protections, one at a time (values from the specification; baseline unchanged) ===');
  const protections = [compare('Baseline', {}), compare('Stop-loss 15%', { MOMENTUM_STOP_LOSS_ENABLED: 'true' }), compare('Trailing stop 20%', { MOMENTUM_TRAILING_STOP_ENABLED: 'true' }), compare('Portfolio protection 15% drawdown', { MOMENTUM_PORTFOLIO_PROTECTION_ENABLED: 'true' }), compare('Take profit 50%', { MOMENTUM_TAKE_PROFIT_ENABLED: 'true' }), compare('Stop-loss + trailing + portfolio protection', { MOMENTUM_STOP_LOSS_ENABLED: 'true', MOMENTUM_TRAILING_STOP_ENABLED: 'true', MOMENTUM_PORTFOLIO_PROTECTION_ENABLED: 'true' })];
  console.log('\n=== Robustness ===');
  const robustness = [compare('No charges, no slippage', FREE), compare('Slippage 0.25% per side', { MOMENTUM_SLIPPAGE_PERCENT: '0.25' }), compare('Slippage 0.50% per side', { MOMENTUM_SLIPPAGE_PERCENT: '0.5' }), compare('Severe slippage 1.00% per side', { MOMENTUM_SLIPPAGE_PERCENT: '1' }), compare('Capital ₹10,00,000', { MOMENTUM_INITIAL_CAPITAL: '1000000' }), compare('Disputed constituents all included', {}, 'include'), compare('Disputed constituents all excluded', {}, 'exclude')];
  // Same rules, first purchase on each of 24 other dates: how much of the result is the start date?
  const starts = Array.from({ length: 24 }, (_, i) => addDays(ten, i * 30)).map(from => { const s = test(from); return { from: s.from, cagrPct: s.cagrPct, benchmarkCagrPct: s.benchmark.cagrPct, maxDrawdownPct: s.maxDrawdownPct }; });
  const sorted = starts.map(s => s.cagrPct).sort((a, b) => a - b);
  console.log(`  Start date moved by 0-23 months: CAGR ${f(sorted[0])}% to ${f(sorted.at(-1)!)}%, median ${f(sorted[12])}%; ahead of the Nifty 500 TRI in ${starts.filter(s => s.cagrPct > s.benchmarkCagrPct).length}/${starts.length}`);
  const decade = baseline[2], calendar: { year: string; strategyPct: number; nifty500Pct: number; momentum50Pct: number }[] = [];
  const at = (xs: { date: string; v: number }[], d: string) => xs.filter(x => x.date <= d).at(-1)?.v ?? xs[0].v, curve = [{ date: '2000-01-01', v: 100000 }, ...decade.equity.map(p => ({ date: p.date, v: p.equity }))];
  for (let y = Number(decade.from.slice(0, 4)) + 1; y <= Number(to.slice(0, 4)); y++) {
    const change = (xs: { date: string; v: number }[]) => (at(xs, `${y}-12-31`) / at(xs, `${y - 1}-12-31`) - 1) * 100, tr = (c: Candle[]) => c.map(x => ({ date: x.timestamp, v: x.close }));
    calendar.push({ year: String(y), strategyPct: change(curve), nifty500Pct: change(tr(nifty500)), momentum50Pct: change(tr(momentum50)) });
  }
  console.log('\n=== Calendar years (10-year run) ===');
  for (const c of calendar) console.log(`  ${c.year}  strategy ${f(c.strategyPct).padStart(7)}%  Nifty 500 TRI ${f(c.nifty500Pct).padStart(7)}%  Momentum 50 TRI ${f(c.momentum50Pct).padStart(7)}%`);

  mkdirSync(out, { recursive: true });
  const slim = baseline.map(({ benchmarks, equity, ...b }) => {
    const base = (c: Candle[]) => { const from = c.filter(x => x.timestamp < b.from).at(-1)!.close, map = new Map(c.map(x => [x.timestamp, x.close])); return (d: string) => Math.round(((map.get(d) ?? from) / from) * 100000); };
    const a = base(benchmarks.nifty500), m = base(benchmarks.momentum50), step = Math.ceil(equity.length / 260);
    return { ...b, curve: equity.filter((_, i) => i % step === 0 || i === equity.length - 1).map(p => ({ date: p.date, strategy: Math.round(p.equity), nifty500: a(p.date), momentum50: m(p.date) })) };
  });
  writeFileSync(join(out, 'backtest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), capital: 100000, dataTo: to, membership: membership.generatedFrom, baseline: slim, protections, robustness, starts, calendar }));
  console.log(`\nReport: ${join(out, 'backtest.json')}`);
}
if (require.main === module) main();
