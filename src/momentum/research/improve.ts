/**
 * Parameter-stability study for the momentum strategy. Production settings are never changed.
 *
 * npm run momentum:improve -- [--data data/momentum/dataset.json] [--to 2026-12-17]
 *   [--sectors point-in-time-sector-snapshots.json]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Candle } from '../../domain';
import { addDays } from '../../core/calendar';
import { loadMomentumConfig } from '../momentum.config';
import { MomentumBacktest } from './backtest';
import { argument } from './download';
import { summarise } from './cli';
import { SectorSnapshot, sectorSnapshot, selectWithSectorCap } from './sector-cap';

interface PeriodResult { years: number; cagrPct: number; maxDrawdownPct: number; sharpe: number; turnover: number; charges: number; }
interface Candidate { stocks: number; rebalanceMonths: number[]; portfolioProtection: boolean; sectorCapPct?: number; periods: PeriodResult[]; score: number; }

/** Rewards consistent return and penalises drawdown; the worst horizon matters most. */
export function candidateScore(periods: Pick<PeriodResult, 'cagrPct' | 'maxDrawdownPct'>[]) {
  const utility = periods.map(p => p.cagrPct - 0.6 * p.maxDrawdownPct);
  return Math.min(...utility) + utility.reduce((a, b) => a + b, 0) / utility.length;
}

const tri = (path: string): Candle[] => readFileSync(path, 'utf8').trim().split('\n').slice(1).map(line => { const [date, value] = line.split(','); return { timestamp: date, open: +value, high: +value, low: +value, close: +value, volume: 0 }; });

function main() {
  const root = join(process.cwd(), 'data', 'momentum'), data = JSON.parse(readFileSync(argument('data', join(root, 'dataset.json')), 'utf8'));
  const membership = JSON.parse(readFileSync(argument('membership', join(process.cwd(), 'src', 'momentum', 'research', 'nifty500-membership.json')), 'utf8'));
  const benchmark = tri(join(argument('tri', join(root, 'raw', 'tri')), 'nifty500.csv')), engine = new MomentumBacktest(data, membership);
  const sectorPath = argument('sectors', '');
  if (sectorPath && !existsSync(sectorPath)) throw new Error(
    `Sector history not found: ${sectorPath}\n` +
    'The --sectors value must be a real point-in-time sector snapshot file; it is not bundled with the repository.\n' +
    'Run without sector caps: npm run momentum:improve -- --to 2026-12-17\n' +
    'Or provide an existing file: npm run momentum:improve -- --to 2026-12-17 --sectors C:\\path\\to\\sector-history.json',
  );
  const sectorHistory: SectorSnapshot[] | undefined = sectorPath ? JSON.parse(readFileSync(sectorPath, 'utf8')) : undefined;
  const to = argument('to', data.sessions.at(-1)), from = (years: number) => addDays(`${Number(to.slice(0, 4)) - years}${to.slice(4)}`, 1);
  const candidates: Candidate[] = [];
  for (const stocks of [10, 15, 20]) for (const rebalanceMonths of [[6, 12], [3, 6, 9, 12]]) for (const portfolioProtection of [false, true]) for (const sectorCapPct of sectorHistory ? [undefined, 0.25] : [undefined]) {
    const cfg = loadMomentumConfig({ STRATEGY: 'NIFTY500_MOMENTUM', MOMENTUM_MAX_STOCKS: String(stocks), MOMENTUM_REBALANCE_MONTHS: rebalanceMonths.join(','), MOMENTUM_PORTFOLIO_PROTECTION_ENABLED: String(portfolioProtection) });
    const periods = [1, 5, 10].map(years => {
      const select = sectorCapPct ? ((ranking: ReturnType<MomentumBacktest['rank']>) => selectWithSectorCap(ranking.ranked, stocks, sectorCapPct, sectorSnapshot(ranking.signalDate, sectorHistory!).sectors)) : undefined;
      const run = engine.run(cfg, { from: from(years), to, select }), s = summarise(run, benchmark);
      return { years, cagrPct: s.cagrPct, maxDrawdownPct: s.maxDrawdownPct, sharpe: s.sharpe, turnover: run.ledger.turnover, charges: run.ledger.charges };
    });
    candidates.push({ stocks, rebalanceMonths, portfolioProtection, sectorCapPct, periods, score: candidateScore(periods) });
  }
  candidates.sort((a, b) => b.score - a.score);
  console.log('stocks  schedule    protection sector    score | 1y CAGR/DD | 5y CAGR/DD | 10y CAGR/DD');
  for (const c of candidates) console.log(`${String(c.stocks).padStart(6)}  ${(c.rebalanceMonths.length === 2 ? 'semiannual' : 'quarterly').padEnd(10)} ${(c.portfolioProtection ? '15% DD' : 'off').padEnd(10)} ${(c.sectorCapPct ? '25% cap' : 'off').padEnd(8)} ${c.score.toFixed(2).padStart(7)} | ${c.periods.map(p => `${p.cagrPct.toFixed(1).padStart(5)}/${p.maxDrawdownPct.toFixed(1).padStart(4)}`).join(' | ')}`);
  const out = argument('out', join(root, 'reports')); mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'improvement-study.json'), JSON.stringify({ generatedAt: new Date().toISOString(), dataTo: to, method: 'score = worst(CAGR - 0.6*drawdown) + mean(CAGR - 0.6*drawdown), across 1/5/10 years', candidates }, null, 2));
  console.log(`\nBest research candidate: top ${candidates[0].stocks}, ${candidates[0].rebalanceMonths.length === 2 ? 'semiannual' : 'quarterly'}, protection ${candidates[0].portfolioProtection ? '15% drawdown' : 'off'}, sector cap ${candidates[0].sectorCapPct ? '25%' : 'off'}. Production configuration was not changed.`);
}

if (require.main === module) main();
