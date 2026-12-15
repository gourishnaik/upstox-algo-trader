/**
 * Backtest CLI.
 *
 *   npm run backtest -- [--from 2016-01-01] [--to 2026-12-12] [--capital 100000]
 *                       [--etf-csv path --index-csv path] [--refresh] [--out data/reports]
 *                       [--lot-size N]   (MCX: default is the current contract's lot size)
 *
 * Strategy parameters come from the same environment variables as live trading (.env is read
 * if present), so a backtest always runs the configuration you would trade.
 */
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { configuredCapital, describeConfig, loadConfig } from '../config';
import { istDate } from '../core/calendar';
import { runBacktest } from './backtest';
import { Candle } from '../domain';
import { downloadDailyCandles, downloadYahooDaily, proxyCandles, proxyScale, readCandlesCsv, resolveInstrumentKey, resolveMcxContract, writeCandlesCsv } from './history';

function args() {
  const out: Record<string, string | boolean> = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2), next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true; else { out[key] = next; i++; }
  }
  return out;
}

async function main() {
  const a = args();
  const envFile = typeof a.env === 'string' ? a.env : '.env';
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const cfg = loadConfig();
  const capital = typeof a.capital === 'string' ? Number(a.capital) : configuredCapital();
  if (!(capital > 0)) throw new Error('--capital must be a positive number');
  const historyFrom = typeof a['history-from'] === 'string' ? a['history-from'] : '2005-01-01';
  const to = typeof a.to === 'string' ? a.to : istDate();
  const dataDir = join(process.cwd(), 'data', 'history');
  const proxy = cfg.signalSource === 'PROXY';
  const etfCsv = typeof a['etf-csv'] === 'string' ? a['etf-csv'] : join(dataDir, proxy ? `${cfg.symbol}_PROXY.csv` : `${cfg.symbol}.csv`);
  const indexCsv = typeof a['index-csv'] === 'string' ? a['index-csv'] : cfg.indexSelf ? etfCsv : join(dataDir, `${cfg.indexInstrumentKey.replace(/[^A-Za-z0-9]+/g, '_')}.csv`);

  // MCX futures trade in whole lots: size the backtest the same way as the engine.
  let lotSize = typeof a['lot-size'] === 'string' ? Number(a['lot-size']) : 1;
  if (!(Number.isInteger(lotSize) && lotSize >= 1)) throw new Error('--lot-size must be a whole number >= 1');
  const contract = cfg.exchange === 'MCX' ? await resolveMcxContract(cfg.symbol, cfg.rollDaysBeforeExpiry, istDate()) : undefined;
  if (contract && typeof a['lot-size'] !== 'string') lotSize = contract.lotSize;

  if (proxy && (a.refresh || !existsSync(etfCsv))) {
    console.log(`Downloading ${cfg.proxySymbol} and ${cfg.proxyFxSymbol} daily history from Yahoo…`);
    const [asset, fx] = await Promise.all([downloadYahooDaily(cfg.proxySymbol, '25y'), downloadYahooDaily(cfg.proxyFxSymbol, '25y')]);
    const raw = proxyCandles(asset, fx, cfg.proxyUnitDivisor);
    // Scale to the traded contract's price level, so lot sizing and rupee amounts are realistic.
    let scale = 1, broker: Candle[] = [];
    if (contract) {
      broker = await downloadDailyCandles(contract.instrumentKey, `${Number(to.slice(0, 4)) - 1}-01-01`, to);
      scale = proxyScale(raw, broker);
      console.log(`Scale ${scale.toFixed(4)} from ${broker.length} ${contract.tradingSymbol} candles: MCX trades ${((scale - 1) * 100).toFixed(2)}% over ${cfg.proxySymbol} x ${cfg.proxyFxSymbol} / ${cfg.proxyUnitDivisor}`);
    }
    const candles = proxyCandles(asset, fx, cfg.proxyUnitDivisor, scale);
    writeCandlesCsv(etfCsv, candles);
    console.log(`Saved ${candles.length} proxy candles (${candles[0]?.timestamp}..${candles[candles.length - 1]?.timestamp}) to ${etfCsv}`);
  }
  if (!proxy && (a.refresh || !existsSync(etfCsv) || !existsSync(indexCsv))) {
    console.log(`Downloading daily candles ${historyFrom}..${to} from Upstox…`);
    const etfKey = await resolveInstrumentKey(cfg.symbol);
    const [etf, index] = await Promise.all([downloadDailyCandles(etfKey, historyFrom, to), cfg.indexSelf ? Promise.resolve([] as Candle[]) : downloadDailyCandles(cfg.indexInstrumentKey, historyFrom, to)]);
    writeCandlesCsv(etfCsv, etf); if (!cfg.indexSelf) writeCandlesCsv(indexCsv, index);
    console.log(`Saved ${etf.length} ${cfg.symbol} and ${index.length} index candles to ${dataDir}`);
  }
  // Only completed sessions: drop today's candle if the market is still open.
  const today = istDate();
  const etf = readCandlesCsv(etfCsv).filter(c => c.timestamp.slice(0, 10) < today);
  const index = readCandlesCsv(indexCsv).filter(c => c.timestamp.slice(0, 10) < today);

  const from = typeof a.from === 'string' ? a.from : undefined;
  const result = runBacktest(etf, index, cfg, { initialCapital: capital, from, to, lotSize });
  const m = result.metrics;
  const inr = (x: number) => `₹${x.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '∞');

  console.log(`\nConfig: ${describeConfig(cfg)}`);
  console.log(`Data: ${etf.length} ${cfg.symbol} candles (${etf[0]?.timestamp.slice(0, 10)}..${etf[etf.length - 1]?.timestamp.slice(0, 10)}), ${index.length} index candles; ${cfg.indexSelf ? 'no separate index' : `${result.adjustedBars} ETF bars had bad open/high/low prints replaced by Nifty-implied prices`}`);
  console.log(`\n=== Backtest ${m.startDate} → ${m.endDate} (${m.years.toFixed(1)} years) ===`);
  const rows: [string, string][] = [
    ['Initial capital', inr(m.initialCapital)], ['Final equity', inr(m.finalEquity)],
    ['Net profit', `${inr(m.netProfit)} (${f2(m.netProfitPct)}%)`], ['CAGR', `${f2(m.cagrPct)}%`],
    ['Max drawdown', `${f2(m.maxDrawdownPct)}% (${inr(m.maxDrawdownAmount)}, ${m.maxDrawdownPeakDate} → ${m.maxDrawdownTroughDate})`],
    [`Sharpe (rf ${m.riskFreeRatePct}%)`, f2(m.sharpe)], ['Trades', String(m.trades)], ['Win rate', `${f2(m.winRatePct)}% (${m.wins}W / ${m.losses}L)`],
    ['Profit factor', f2(m.profitFactor)], ['Average win / loss', `${inr(m.averageWin)} / ${inr(m.averageLoss)}`], ['Expectancy per trade', inr(m.expectancy)],
    ['Max consecutive losses', String(m.maxConsecutiveLosses)], ['Max consecutive wins', String(m.maxConsecutiveWins)],
    ['Worst day / worst trade', `${f2(m.worstDayPct)}% of equity / ${f2(m.worstTradePctOfEquity)}% of equity`],
    ['Gap exits through a stop', `${m.gapStopExits} (worst filled ${f2(m.worstGapBeyondStopPct)}% below the stop)`],
    ['Average holding', `${f2(m.averageSessionsHeld)} sessions`], ['Time in market', `${f2(m.exposurePct)}%`], ['Total charges', inr(m.totalCharges)],
    ...(cfg.exchange === 'MCX' ? [['Contract rolls', `${result.rolls} (cost ${inr(result.rollCosts)}, inside total charges)`] as [string, string]] : []),
    ['Exit reasons', Object.entries(m.exitReasons).map(([k, v]) => `${k} ${v}`).join(', ') || '-'],
    [`${cfg.symbol} buy & hold`, `${f2(m.benchmark.buyAndHoldReturnPct)}% total, ${f2(m.benchmark.buyAndHoldCagrPct)}% CAGR, ${f2(m.benchmark.buyAndHoldMaxDrawdownPct)}% max DD`],
  ];
  const width = Math.max(...rows.map(r => r[0].length));
  for (const [k, v] of rows) console.log(`  ${k.padEnd(width)}  ${v}`);

  const outDir = typeof a.out === 'string' ? a.out : join(process.cwd(), 'data', 'reports');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = join(outDir, `backtest-${stamp}.json`), tradesPath = join(outDir, `backtest-${stamp}-trades.csv`);
  writeFileSync(jsonPath, JSON.stringify(result, null, 2));
  writeFileSync(join(outDir, 'backtest-latest.json'), JSON.stringify(result, null, 2));
  const cols = ['signalDate', 'entryDate', 'exitDate', 'quantity', 'entryPrice', 'exitPrice', 'initialStop', 'target', 'highestPrice', 'finalStop', 'trailingActivated', 'exitReason', 'sessionsHeld', 'grossPnl', 'charges', 'netPnl', 'returnPct', 'gapExit'] as const;
  writeFileSync(tradesPath, [cols.join(','), ...result.trades.map(t => cols.map(c => { const v = t[c]; return typeof v === 'number' ? +v.toFixed(4) : v; }).join(','))].join('\n') + '\n');
  console.log(`\nReport: ${jsonPath}\nTrades: ${tradesPath}`);
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
