/**
 * Compares the configured strategy (from .env) with the original specification and with buying
 * and holding the ETF, over the full history, in-sample (before --split) and out-of-sample.
 *
 *   npm run backtest:compare -- [--split 2016-01-01] [--out data/reports/compare.json]
 */
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { loadConfig, StrategyConfig } from '../config';
import { istDate } from '../core/calendar';
import { Candle } from '../domain';
import { BacktestResult, runBacktest } from './backtest';
import { readCandlesCsv } from './history';

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };

/** The rules exactly as first specified. */
export const ORIGINAL_SPEC: Record<string, string> = {
  ENTRY_MODE: 'CROSSOVER', STOP_LOSS_PERCENT: '2', PROFIT_TARGET_ENABLED: 'true', PROFIT_TARGET_PERCENT: '4',
  TRAILING_SL_ENABLED: 'true', TRAILING_ACTIVATION_PERCENT: '2', TRAILING_SL_PERCENT: '1.5', MAX_HOLDING_DAYS: '30',
  MAX_POSITION_ALLOCATION_PERCENT: '25', MAX_RISK_PER_TRADE_PERCENT: '0.5', MAX_MONTHLY_DRAWDOWN_PERCENT: '3', MAX_DAILY_LOSS_PERCENT: '1',
};

function buyAndHold(etf: Candle[], from: string, to: string, capital: number) {
  const bars = etf.filter(c => c.timestamp.slice(0, 10) >= from && c.timestamp.slice(0, 10) <= to);
  const first = bars[0].close;
  const curve = bars.map(c => ({ date: c.timestamp.slice(0, 10), equity: (capital * c.close) / first }));
  const rets = curve.slice(1).map((p, i) => p.equity / curve[i].equity - 1);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));
  let peak = 0, dd = 0;
  for (const p of curve) { peak = Math.max(peak, p.equity); dd = Math.max(dd, (peak - p.equity) / peak); }
  const years = (Date.parse(curve[curve.length - 1].date) - Date.parse(curve[0].date)) / (365.25 * 86400000);
  const final = curve[curve.length - 1].equity;
  return { curve, metrics: { finalEquity: final, netProfit: final - capital, cagrPct: (Math.pow(final / capital, 1 / years) - 1) * 100, maxDrawdownPct: dd * 100, sharpe: (mean / sd) * Math.sqrt(252) } };
}

/** Safety alternatives to the configured rules, each changing one thing, to show the trade-offs. */
export const VARIANTS: { label: string; note: string; env: Record<string, string> }[] = [
  { label: 'Configured rules', note: 'as in .env', env: {} },
  { label: 'Position 75% of capital', note: 'lower exposure', env: { MAX_POSITION_ALLOCATION_PERCENT: '75' } },
  { label: 'Position 50% of capital', note: 'lower exposure', env: { MAX_POSITION_ALLOCATION_PERCENT: '50' } },
  { label: 'Position 25% of capital', note: 'original sizing', env: { MAX_POSITION_ALLOCATION_PERCENT: '25' } },
  { label: 'Trailing stop 10%', note: 'tighter trail', env: { TRAILING_SL_PERCENT: '10' } },
  { label: 'Trailing stop 15%', note: 'looser trail', env: { TRAILING_SL_PERCENT: '15' } },
  { label: 'Loss limits only block buys', note: 'no loss-limit exits', env: { EXIT_ON_DAILY_LOSS_LIMIT: 'false', EXIT_ON_MONTHLY_DRAWDOWN_LIMIT: 'false' } },
  { label: 'Sell at a 2% daily loss', note: 'tight daily exit', env: { EXIT_ON_DAILY_LOSS_LIMIT: 'true', MAX_DAILY_LOSS_PERCENT: '2' } },
];

const pick = (r: BacktestResult) => {
  const m = r.metrics;
  return { startDate: m.startDate, endDate: m.endDate, finalEquity: m.finalEquity, netProfit: m.netProfit, cagrPct: m.cagrPct, maxDrawdownPct: m.maxDrawdownPct, sharpe: m.sharpe, profitFactor: Number.isFinite(m.profitFactor) ? m.profitFactor : null, winRatePct: m.winRatePct, trades: m.trades, maxConsecutiveLosses: m.maxConsecutiveLosses, exposurePct: m.exposurePct, totalCharges: m.totalCharges, averageSessionsHeld: m.averageSessionsHeld, exitReasons: m.exitReasons };
};

/** Monday of the date's week, so each week's last session can be kept. */
const weekOf = (date: string) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
/** Equity at each week's last session, to keep the report small. */
const weekly = (points: { date: string; equity: number }[]) =>
  points.filter((p, i) => i === points.length - 1 || weekOf(points[i + 1].date) !== weekOf(p.date)).map(p => ({ date: p.date, equity: Math.round(p.equity) }));

function yearly(points: { date: string; equity: number }[], capital: number) {
  const out: Record<string, number> = {};
  let start = capital, year = points[0]?.date.slice(0, 4);
  points.forEach((p, i) => {
    const next = points[i + 1];
    if (!next || next.date.slice(0, 4) !== year) { out[year] = (p.equity / start - 1) * 100; start = p.equity; year = next?.date.slice(0, 4) ?? year; }
  });
  return out;
}

function main() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const split = arg('split', '2016-01-01');
  const inSampleTo = new Date(Date.parse(split) - 86400000).toISOString().slice(0, 10);
  const current = loadConfig();
  const original = loadConfig({ ...process.env, ...ORIGINAL_SPEC });
  const dir = join(process.cwd(), 'data', 'history'), today = istDate();
  const etf = readCandlesCsv(join(dir, `${current.symbol}.csv`)).filter(c => c.timestamp.slice(0, 10) < today);
  const index = readCandlesCsv(join(dir, `${current.indexInstrumentKey.replace(/[^A-Za-z0-9]+/g, '_')}.csv`)).filter(c => c.timestamp.slice(0, 10) < today);

  const periods = { full: {}, inSample: { to: inSampleTo }, outOfSample: { from: split } } as const;
  const run = (cfg: StrategyConfig, capital: number, p: { from?: string; to?: string }) => runBacktest(etf, index, cfg, { initialCapital: capital, ...p });
  const table: any = {};
  for (const capital of [10000, 100000]) {
    table[capital] = {};
    for (const [name, p] of Object.entries(periods)) {
      const n = run(current, capital, p), o = run(original, capital, p);
      table[capital][name] = { strategy: pick(n), original: pick(o), buyAndHold: buyAndHold(etf, n.metrics.startDate!, n.metrics.endDate!, capital).metrics };
    }
  }
  const capital = Number(arg('capital', '10000'));
  const full = run(current, capital, {}), orig = run(original, capital, {});
  const bh = buyAndHold(etf, full.metrics.startDate!, full.metrics.endDate!, capital);
  const report: Record<string, unknown> = {
    generatedAt: new Date().toISOString(), symbol: current.symbol, split, capital,
    data: { etfCandles: etf.length, from: etf[0].timestamp.slice(0, 10), to: etf[etf.length - 1].timestamp.slice(0, 10), adjustedBars: full.adjustedBars },
    rules: { strategy: current, original },
    table,
    curves: { strategy: weekly(full.equity), original: weekly(orig.equity), buyAndHold: weekly(bh.curve) },
    yearly: { strategy: yearly(full.equity, capital), buyAndHold: yearly(bh.curve, capital) },
    trades: full.trades.map(t => ({ signalDate: t.signalDate, entryDate: t.entryDate, exitDate: t.exitDate, quantity: t.quantity, entryPrice: +t.entryPrice.toFixed(2), exitPrice: +t.exitPrice.toFixed(2), exitReason: t.exitReason, sessionsHeld: t.sessionsHeld, charges: +t.charges.toFixed(2), netPnl: +t.netPnl.toFixed(2), returnPct: +(t.returnPct * 100).toFixed(2), gapExit: t.gapExit })),
  };
  const variants = VARIANTS.map(v => {
    const cfg = loadConfig({ ...process.env, ...v.env });
    const brief = (p: { from?: string; to?: string }) => { const m = run(cfg, capital, p).metrics; return { cagrPct: m.cagrPct, maxDrawdownPct: m.maxDrawdownPct, sharpe: m.sharpe, trades: m.trades, worstDayPct: m.worstDayPct, worstTradePctOfEquity: m.worstTradePctOfEquity, gapStopExits: m.gapStopExits, worstGapBeyondStopPct: m.worstGapBeyondStopPct, finalEquity: m.finalEquity }; };
    return { label: v.label, note: v.note, env: v.env, full: brief({}), inSample: brief(periods.inSample), outOfSample: brief(periods.outOfSample) };
  });
  report.variants = variants;
  const out = arg('out', join('data', 'reports', 'compare.json'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report));
  const f = (x: number) => x.toFixed(2);
  for (const cap of [10000, 100000]) for (const [name] of Object.entries(periods)) {
    const r = table[cap][name];
    console.log(`₹${cap} ${name.padEnd(11)} strategy CAGR ${f(r.strategy.cagrPct)} DD ${f(r.strategy.maxDrawdownPct)} Sharpe ${f(r.strategy.sharpe)} | original CAGR ${f(r.original.cagrPct)} DD ${f(r.original.maxDrawdownPct)} | buy&hold CAGR ${f(r.buyAndHold.cagrPct)} DD ${f(r.buyAndHold.maxDrawdownPct)} Sharpe ${f(r.buyAndHold.sharpe)}`);
  }
  console.log(`Saved ${out}`);
}

main();
