/** Momentum ranking. Pure: the paper engine and the backtest call the same function. */
import { MomentumConfig } from '../momentum.config';

/** One stock aligned to the market calendar: element i belongs to sessions[i]; undefined = did not trade. */
export interface StockSeries { symbol: string; closes: (number | undefined)[]; turnover: (number | undefined)[]; }
export interface RankedStock {
  rank: number; symbol: string; score: number; zShort: number; zLong: number; returnShort: number; returnLong: number;
  volatility: number; ratioShort: number; ratioLong: number; averageTurnover: number; close: number;
}
export interface Ranking { signalDate: string; universe: number; ranked: RankedStock[]; excluded: { symbol: string; reason: string }[]; }

/** A reference price may come from at most this many sessions before the reference session. */
const MAX_REFERENCE_LAG = 5;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const deviation = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)); };

/**
 * Ranks on the last element of `sessions`; nothing after it is read.
 *
 * Returns run from the close `period` sessions earlier to the signal close. Volatility is the
 * sample deviation of daily log returns over VOLATILITY_PERIOD sessions, times sqrt(252). The
 * bottom LIQUIDITY_FILTER_PERCENT by average turnover is removed before the Z-scores are taken,
 * so those describe exactly the stocks that can be selected. Ties break on the symbol.
 */
export function rankStocks(sessions: readonly string[], stocks: readonly StockSeries[], cfg: MomentumConfig): Ranking {
  const t = sessions.length - 1, excluded: Ranking['excluded'] = [];
  const eligible: Omit<RankedStock, 'rank' | 'score' | 'zShort' | 'zLong'>[] = [];
  const reference = (s: StockSeries, i: number) => { for (let k = i; k >= Math.max(0, i - MAX_REFERENCE_LAG); k--) if (s.closes[k]) return s.closes[k]; return undefined; };
  for (const s of stocks) {
    const drop = (reason: string) => excluded.push({ symbol: s.symbol, reason });
    const close = s.closes[t];
    if (!close) { drop('No candle on the signal date'); continue; }
    const shortBase = t >= cfg.shortPeriod ? reference(s, t - cfg.shortPeriod) : undefined, longBase = t >= cfg.longPeriod ? reference(s, t - cfg.longPeriod) : undefined;
    if (!shortBase || !longBase) { drop(`Insufficient history: no close ${!longBase ? cfg.longPeriod : cfg.shortPeriod} sessions back`); continue; }
    const logReturns: number[] = [];
    for (let i = Math.max(1, t - cfg.volatilityPeriod + 1); i <= t; i++) { const a = s.closes[i - 1], b = s.closes[i]; if (a && b) logReturns.push(Math.log(b / a)); }
    if (logReturns.length < cfg.minVolatilityObservations) { drop(`Insufficient history: ${logReturns.length} daily returns, ${cfg.minVolatilityObservations} needed`); continue; }
    const traded: number[] = [];
    for (let i = Math.max(0, t - cfg.liquidityPeriod + 1); i <= t; i++) { const v = s.turnover[i]; if (v !== undefined && v > 0) traded.push(v); }
    if (traded.length < cfg.liquidityMinObservations) { drop(`Insufficient turnover data: ${traded.length} sessions, ${cfg.liquidityMinObservations} needed`); continue; }
    const volatility = deviation(logReturns) * Math.sqrt(252);
    if (!(volatility > 0)) { drop('Zero volatility'); continue; }
    const returnShort = close / shortBase - 1, returnLong = close / longBase - 1;
    eligible.push({ symbol: s.symbol, close, returnShort, returnLong, volatility, ratioShort: returnShort / volatility, ratioLong: returnLong / volatility, averageTurnover: mean(traded) });
  }
  eligible.sort((a, b) => a.averageTurnover - b.averageTurnover || a.symbol.localeCompare(b.symbol));
  const illiquid = Math.floor(eligible.length * cfg.liquidityFilterPct);
  for (const s of eligible.slice(0, illiquid)) excluded.push({ symbol: s.symbol, reason: `Illiquid: average daily turnover in the lowest ${+(cfg.liquidityFilterPct * 100).toFixed(2)}%` });
  const pool = eligible.slice(illiquid);
  const z = (pick: (s: (typeof pool)[number]) => number) => {
    const xs = pool.map(pick), m = xs.length ? mean(xs) : 0, sd = xs.length > 1 ? deviation(xs) : 0;
    return (s: (typeof pool)[number]) => (sd > 0 ? (pick(s) - m) / sd : 0);
  };
  const zs = z(s => s.ratioShort), zl = z(s => s.ratioLong);
  const ranked = pool.map(s => ({ ...s, zShort: zs(s), zLong: zl(s), score: 0.5 * zs(s) + 0.5 * zl(s), rank: 0 }))
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  ranked.forEach((s, i) => { s.rank = i + 1; });
  return { signalDate: sessions[t], universe: stocks.length, ranked, excluded };
}

/** Aligns candles to the market calendar; turnover is close x volume unless given. */
export function alignSeries(symbol: string, sessions: readonly string[], candles: readonly { date: string; close: number; volume?: number; turnover?: number }[]): StockSeries {
  const byDate = new Map(candles.map(c => [c.date, c]));
  return {
    symbol,
    closes: sessions.map(d => { const c = byDate.get(d)?.close; return c && c > 0 ? c : undefined; }),
    turnover: sessions.map(d => { const c = byDate.get(d); return c ? c.turnover ?? c.close * (c.volume || 0) : undefined; }),
  };
}
