/**
 * Exponential moving average, seeded with the simple average of the first `period` values.
 * Element i depends only on values[0..i], so the series never looks ahead.
 * Entries before the warm-up are NaN.
 */
export function ema(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(Number.NaN);
  if (period < 1 || values.length < period) return out;
  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  let prev = seed / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = prev + k * (values[i] - prev);
    out[i] = prev;
  }
  return out;
}

/**
 * Wilder's average true range and average directional index over OHLC bars. Element i uses
 * bars 0..i only. ATR starts at index `period`, ADX at index 2 x period - 1; earlier entries are NaN.
 */
export function atrAdx(bars: { high: number; low: number; close: number }[], period: number): { atr: number[]; adx: number[] } {
  const atr = new Array<number>(bars.length).fill(Number.NaN), adx = new Array<number>(bars.length).fill(Number.NaN);
  let tr = 0, plus = 0, minus = 0, adxValue = Number.NaN;
  const dxs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], a = bars[i - 1];
    const trueRange = Math.max(b.high - b.low, Math.abs(b.high - a.close), Math.abs(b.low - a.close));
    const up = b.high - a.high, down = a.low - b.low;
    const plusDm = up > down && up > 0 ? up : 0, minusDm = down > up && down > 0 ? down : 0;
    if (i <= period) {
      tr += trueRange; plus += plusDm; minus += minusDm;
      if (i < period) continue;
    } else {
      tr = tr - tr / period + trueRange; plus = plus - plus / period + plusDm; minus = minus - minus / period + minusDm;
    }
    atr[i] = tr / period;
    const pdi = tr > 0 ? (100 * plus) / tr : 0, mdi = tr > 0 ? (100 * minus) / tr : 0;
    const dx = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
    if (Number.isNaN(adxValue)) {
      dxs.push(dx);
      if (dxs.length === period) adxValue = dxs.reduce((x, y) => x + y, 0) / period;
    } else adxValue = (adxValue * (period - 1) + dx) / period;
    adx[i] = adxValue;
  }
  return { atr, adx };
}
