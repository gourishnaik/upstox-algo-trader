/**
 * Parameter sweep with an in-sample / out-of-sample split, to choose exit rules without
 * curve-fitting the whole history.
 *
 *   npm run backtest:sweep -- [--etf-csv path] [--split 2016-01-01] [--capital 100000] [--top 15] [--grid '{"KEY":["a","b"]}'] [--sort is|none] [--json out.json]
 *
 * Each combination is run on the in-sample period (before --split) and, separately, on the
 * out-of-sample period (from --split; earlier candles are still used to warm up the EMAs).
 * Rank by in-sample Sharpe only; the out-of-sample columns show whether the edge held up.
 */
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { loadConfig } from '../config';
import { istDate } from '../core/calendar';
import { runBacktest } from './backtest';
import { readCandlesCsv } from './history';

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };

type Grid = Record<string, string[]>;
/** Every combination of the grid's values. */
function combinations(grid: Grid): Record<string, string>[] {
  return Object.entries(grid).reduce<Record<string, string>[]>((acc, [key, values]) => acc.flatMap(c => values.map(v => ({ ...c, [key]: v }))), [{}]);
}

function main() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const split = arg('split', '2016-01-01'), capital = Number(arg('capital', '100000')), top = Number(arg('top', '15'));
  // MCX futures trade in whole lots; pass the contract's lot size (GOLDPETAL is 1).
  const lotSize = Number(arg('lot-size', '1'));
  if (!(Number.isInteger(lotSize) && lotSize >= 1)) throw new Error('--lot-size must be a whole number >= 1');
  const base = loadConfig();
  const dir = join(process.cwd(), 'data', 'history');
  const today = istDate();
  const etfCsv = arg('etf-csv', join(dir, base.signalSource === 'PROXY' ? `${base.symbol}_PROXY.csv` : `${base.symbol}.csv`));
  const etf = readCandlesCsv(etfCsv).filter(c => c.timestamp.slice(0, 10) < today);
  const index = base.indexSelf ? etf : readCandlesCsv(join(dir, `${base.indexInstrumentKey.replace(/[^A-Za-z0-9]+/g, '_')}.csv`)).filter(c => c.timestamp.slice(0, 10) < today);
  const inSampleTo = new Date(Date.parse(split) - 86400000).toISOString().slice(0, 10);

  const grid: Grid = JSON.parse(arg('grid', JSON.stringify({
    ENTRY_MODE: ['CROSSOVER', 'TREND'],
    STOP_LOSS_PERCENT: ['3', '5', '8'],
    PROFIT_TARGET_ENABLED: ['true', 'false'],
    PROFIT_TARGET_PERCENT: ['4', '10'],
    TRAILING_ACTIVATION_PERCENT: ['2', '5', '10'],
    TRAILING_SL_PERCENT: ['1.5', '5', '8', '12'],
    MAX_HOLDING_DAYS: ['30', '250'],
  })));
  const rows = combinations(grid).map(params => {
    // Sizing is fixed across the sweep (full allocation, risk not binding) so only the rules differ.
    const cfg = loadConfig({ ...process.env, MAX_POSITION_ALLOCATION_PERCENT: '100', MAX_RISK_PER_TRADE_PERCENT: '10', MAX_MONTHLY_DRAWDOWN_PERCENT: '100', MAX_DAILY_LOSS_PERCENT: '100', ...params });
    const ins = runBacktest(etf, index, cfg, { initialCapital: capital, to: inSampleTo, lotSize }).metrics;
    const oos = runBacktest(etf, index, cfg, { initialCapital: capital, from: split, lotSize }).metrics;
    const full = runBacktest(etf, index, cfg, { initialCapital: capital, lotSize }).metrics;
    return { params, ins, oos, full };
  });
  if (arg('sort', 'is') === 'is') rows.sort((a, b) => b.ins.sharpe - a.ins.sharpe);
  const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '∞').padStart(7);
  const short = (k: string) => k.replace(/_PERCENT|_DAYS/g, '').replace('TRAILING_', 'T_').replace('PROFIT_TARGET', 'TGT').replace('STOP_LOSS', 'SL').replace('MAX_HOLDING', 'HOLD').replace('ENTRY_MODE', 'ENTRY').replace('MAX_POSITION_ALLOCATION', 'ALLOC').replace('MAX_RISK_PER_TRADE', 'RISK').replace('EXIT_ON_DAILY_LOSS_LIMIT', 'EXIT_DAY').replace('EXIT_ON_MONTHLY_DRAWDOWN_LIMIT', 'EXIT_MONTH');
  const width = Math.max(30, ...rows.map(r => Object.entries(r.params).map(([k, v]) => `${short(k)}=${v}`).join(' ').length)) + 2;
  console.log(`${rows.length} combinations · in-sample ..${inSampleTo} · out-of-sample ${split}.. · capital ${capital}\n`);
  console.log('rank | ' + 'params'.padEnd(width) + '|    IS: CAGR  Sharpe   MaxDD | OOS: CAGR  Sharpe   MaxDD trades | full: CAGR   MaxDD worstTrd worstDay gapStops worstGap');
  rows.slice(0, top).forEach((r, i) => {
    const p = Object.entries(r.params).map(([k, v]) => `${short(k)}=${v}`).join(' ');
    console.log(`${String(i + 1).padStart(4)} | ${p.padEnd(width)}| ${f(r.ins.cagrPct)} ${f(r.ins.sharpe)} ${f(r.ins.maxDrawdownPct)} | ${f(r.oos.cagrPct)} ${f(r.oos.sharpe)} ${f(r.oos.maxDrawdownPct)} ${String(r.oos.trades).padStart(6)} | ${f(r.full.cagrPct)} ${f(r.full.maxDrawdownPct)} ${f(r.full.worstTradePctOfEquity)}  ${f(r.full.worstDayPct)}  ${String(r.full.gapStopExits).padStart(7)}  ${f(r.full.worstGapBeyondStopPct)}`);
  });
  const json = arg('json', '');
  if (json) writeFileSync(json, JSON.stringify(rows.map(r => ({ params: r.params, inSample: r.ins, outOfSample: r.oos, full: r.full }))));
  const positiveOos = rows.slice(0, top).filter(r => r.oos.cagrPct > 0).length;
  console.log(`\n${positiveOos}/${Math.min(top, rows.length)} of the top in-sample combinations were profitable out of sample.`);
}

main();
