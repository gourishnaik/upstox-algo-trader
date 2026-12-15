import { Candle } from '../domain';

export interface MetricTrade { netPnl: number; charges: number; sessionsHeld: number; exitReason: string; returnPct: number; equityAtEntry?: number; exitPrice?: number; gapExit?: boolean; stopLevelAtExit?: number; }
export interface MetricPoint { date: string; equity: number; inPosition: boolean; }

export interface Metrics {
  startDate?: string;
  endDate?: string;
  years: number;
  initialCapital: number;
  finalEquity: number;
  netProfit: number;
  netProfitPct: number;
  cagrPct: number;
  maxDrawdownPct: number;
  maxDrawdownAmount: number;
  maxDrawdownPeakDate?: string;
  maxDrawdownTroughDate?: string;
  sharpe: number;
  riskFreeRatePct: number;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number;
  grossProfit: number;
  grossLoss: number;
  averageWin: number;
  averageLoss: number;
  expectancy: number;
  maxConsecutiveLosses: number;
  maxConsecutiveWins: number;
  averageSessionsHeld: number;
  exposurePct: number;
  totalCharges: number;
  exitReasons: Record<string, number>;
  /** Largest loss of a single trade, as % of equity when it was opened. */
  worstTradePctOfEquity: number;
  /** Largest one-day fall in equity, %. */
  worstDayPct: number;
  /** Stop-type exits that filled at a gap open below the stop. */
  gapStopExits: number;
  /** Worst fill below the stop on a gap, as % of the stop price. */
  worstGapBeyondStopPct: number;
  benchmark: { buyAndHoldReturnPct: number; buyAndHoldCagrPct: number; buyAndHoldMaxDrawdownPct: number };
}

const YEAR_MS = 365.25 * 24 * 3600 * 1000;

function maxDrawdown(series: { date: string; value: number }[]) {
  let peak = series[0]?.value ?? 0, peakDate = series[0]?.date, worst = 0, worstAmount = 0, worstPeak: string | undefined, worstTrough: string | undefined;
  for (const p of series) {
    if (p.value > peak) { peak = p.value; peakDate = p.date; }
    const dd = peak > 0 ? (peak - p.value) / peak : 0;
    if (dd > worst) { worst = dd; worstAmount = peak - p.value; worstPeak = peakDate; worstTrough = p.date; }
  }
  return { pct: worst * 100, amount: worstAmount, peakDate: worstPeak, troughDate: worstTrough };
}

const cagr = (start: number, end: number, years: number) => (start > 0 && end > 0 && years > 0 ? (Math.pow(end / start, 1 / years) - 1) * 100 : 0);

export function computeMetrics(initialCapital: number, equity: MetricPoint[], trades: MetricTrade[], benchmark: Candle[], riskFreeRatePct = Number(process.env.BACKTEST_RISK_FREE_PERCENT || 0)): Metrics {
  const startDate = equity[0]?.date, endDate = equity[equity.length - 1]?.date;
  const years = startDate && endDate ? Math.max((Date.parse(endDate) - Date.parse(startDate)) / YEAR_MS, 1 / 365.25) : 0;
  const finalEquity = equity.length ? equity[equity.length - 1].equity : initialCapital;

  // Sharpe on daily equity returns, the first day measured from the initial capital.
  const returns: number[] = [];
  let prev = initialCapital;
  for (const p of equity) { if (prev > 0) returns.push(p.equity / prev - 1); prev = p.equity; }
  const rfDaily = riskFreeRatePct / 100 / 252;
  const excess = returns.map(r => r - rfDaily);
  const mean = excess.reduce((a, b) => a + b, 0) / (excess.length || 1);
  const sd = Math.sqrt(excess.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, excess.length - 1));
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(252) : 0;

  const wins = trades.filter(t => t.netPnl > 0), losses = trades.filter(t => t.netPnl <= 0);
  const grossProfit = wins.reduce((a, t) => a + t.netPnl, 0), grossLoss = Math.abs(losses.reduce((a, t) => a + t.netPnl, 0));
  let streakL = 0, streakW = 0, maxL = 0, maxW = 0;
  for (const t of trades) {
    if (t.netPnl > 0) { streakW++; streakL = 0; } else { streakL++; streakW = 0; }
    maxL = Math.max(maxL, streakL); maxW = Math.max(maxW, streakW);
  }
  const exitReasons: Record<string, number> = {};
  for (const t of trades) exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;

  const gapStops = trades.filter(t => t.gapExit && t.stopLevelAtExit !== undefined && t.exitPrice !== undefined);
  const worstTradePctOfEquity = Math.min(0, ...trades.filter(t => t.equityAtEntry).map(t => (t.netPnl / t.equityAtEntry!) * 100));
  const worstGapBeyondStopPct = Math.max(0, ...gapStops.map(t => ((t.stopLevelAtExit! - t.exitPrice!) / t.stopLevelAtExit!) * 100));

  const dd = maxDrawdown(equity.map(p => ({ date: p.date, value: p.equity })));
  const first = benchmark[0], last = benchmark[benchmark.length - 1];
  const bhDd = maxDrawdown(benchmark.map(c => ({ date: c.timestamp.slice(0, 10), value: c.close })));
  const netProfit = finalEquity - initialCapital;
  return {
    startDate, endDate, years, initialCapital, finalEquity, netProfit,
    netProfitPct: initialCapital > 0 ? (netProfit / initialCapital) * 100 : 0,
    cagrPct: cagr(initialCapital, finalEquity, years),
    maxDrawdownPct: dd.pct, maxDrawdownAmount: dd.amount, maxDrawdownPeakDate: dd.peakDate, maxDrawdownTroughDate: dd.troughDate,
    sharpe, riskFreeRatePct,
    trades: trades.length, wins: wins.length, losses: losses.length,
    winRatePct: trades.length ? (wins.length / trades.length) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Number.POSITIVE_INFINITY : 0,
    grossProfit, grossLoss,
    averageWin: wins.length ? grossProfit / wins.length : 0,
    averageLoss: losses.length ? -grossLoss / losses.length : 0,
    expectancy: trades.length ? (grossProfit - grossLoss) / trades.length : 0,
    maxConsecutiveLosses: maxL, maxConsecutiveWins: maxW,
    averageSessionsHeld: trades.length ? trades.reduce((a, t) => a + t.sessionsHeld, 0) / trades.length : 0,
    exposurePct: equity.length ? (equity.filter(p => p.inPosition).length / equity.length) * 100 : 0,
    totalCharges: trades.reduce((a, t) => a + t.charges, 0),
    exitReasons,
    worstTradePctOfEquity, worstDayPct: Math.min(0, ...returns) * 100, gapStopExits: gapStops.length, worstGapBeyondStopPct,
    benchmark: {
      buyAndHoldReturnPct: first && last ? (last.close / first.close - 1) * 100 : 0,
      buyAndHoldCagrPct: first && last ? cagr(first.close, last.close, years) : 0,
      buyAndHoldMaxDrawdownPct: bhDd.pct,
    },
  };
}
