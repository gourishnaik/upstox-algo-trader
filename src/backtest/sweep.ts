/**
 * Parameter sweep with an in-sample / out-of-sample split, to choose exit rules without
 * curve-fitting the whole history.
 *
 *   npm run backtest:sweep -- [--split 2016-01-01] [--capital 100000] [--top 15]
 *
 * Each combination is run on the in-sample period (before --split) and, separately, on the
 * out-of-sample period (from --split; earlier candles are still used to warm up the EMAs).
 * Rank by in-sample Sharpe only; the out-of-sample columns show whether the edge held up.
 */
import { existsSync } from 'fs';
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
  const base = loadConfig();
  const dir = join(process.cwd(), 'data', 'history');
  const today = istDate();
  const etf = readCandlesCsv(join(dir, `${base.symbol}.csv`)).filter(c => c.timestamp.slice(0, 10) < today);
  const index = readCandlesCsv(join(dir, `${base.indexInstrumentKey.replace(/[^A-Za-z0-9]+/g, '_')}.csv`)).filter(c => c.timestamp.slice(0, 10) < today);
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
    const ins = runBacktest(etf, index, cfg, { initialCapital: capital, to: inSampleTo }).metrics;
    const oos = runBacktest(etf, index, cfg, { initialCapital: capital, from: split }).metrics;
    return { params, ins, oos };
  });
  rows.sort((a, b) => b.ins.sharpe - a.ins.sharpe);
  const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '∞').padStart(7);
  console.log(`${rows.length} combinations · in-sample ..${inSampleTo} · out-of-sample ${split}.. · capital ${capital} · full allocation\n`);
  console.log('rank | params'.padEnd(92) + '| IS: CAGR  Sharpe     PF   MaxDD trades | OOS: CAGR  Sharpe     PF   MaxDD trades');
  rows.slice(0, top).forEach((r, i) => {
    const p = Object.entries(r.params).map(([k, v]) => `${k.replace(/_PERCENT|_DAYS/g, '').replace('TRAILING_', 'T_').replace('PROFIT_TARGET', 'TGT').replace('STOP_LOSS', 'SL').replace('MAX_HOLDING', 'HOLD').replace('ENTRY_MODE', 'ENTRY')}=${v}`).join(' ');
    console.log(`${String(i + 1).padStart(4)} | ${p.padEnd(85)}| ${f(r.ins.cagrPct)} ${f(r.ins.sharpe)} ${f(r.ins.profitFactor)} ${f(r.ins.maxDrawdownPct)} ${String(r.ins.trades).padStart(6)} | ${f(r.oos.cagrPct)} ${f(r.oos.sharpe)} ${f(r.oos.profitFactor)} ${f(r.oos.maxDrawdownPct)} ${String(r.oos.trades).padStart(6)}`);
  });
  const positiveOos = rows.slice(0, top).filter(r => r.oos.cagrPct > 0).length;
  console.log(`\n${positiveOos}/${Math.min(top, rows.length)} of the top in-sample combinations were profitable out of sample.`);
}

main();
