import { Candle } from '../domain';

/** Daily candles on consecutive weekdays from a list of closes. */
export function candles(closes: number[], start = '2024-01-01'): Candle[] {
  const out: Candle[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  for (const close of closes) {
    while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
    out.push({ timestamp: `${d.toISOString().slice(0, 10)}T00:00:00+05:30`, open: close, high: close, low: close, close, volume: 1 });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
