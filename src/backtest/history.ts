/** Historical daily candles: Upstox download with a local CSV cache. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { gunzipSync } from 'zlib';
import { Candle } from '../domain';

const API = 'https://api.upstox.com';

export function parseUpstoxCandles(rows: any[]): Candle[] {
  return (rows || [])
    .map((x: any[]) => ({ timestamp: String(x[0]), open: Number(x[1]), high: Number(x[2]), low: Number(x[3]), close: Number(x[4]), volume: Number(x[5] || 0) }))
    .filter(c => [c.open, c.high, c.low, c.close].every(v => Number.isFinite(v) && v > 0))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/** Daily candles between two dates, fetched in chunks (Upstox caps one daily request at a decade). */
export async function downloadDailyCandles(instrumentKey: string, from: string, to: string, token?: string): Promise<Candle[]> {
  const byDate = new Map<string, Candle>();
  let start = from;
  while (start <= to) {
    const endYear = Math.min(Number(start.slice(0, 4)) + 4, Number(to.slice(0, 4)));
    const end = endYear === Number(to.slice(0, 4)) ? to : `${endYear}-12-31`;
    const url = `${API}/v3/historical-candle/${encodeURIComponent(instrumentKey)}/days/1/${end}/${start}`;
    const response = await fetch(url, { headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    const body: any = await response.json().catch(() => ({}));
    if (!response.ok || body.status === 'error') throw new Error(`Historical candles for ${instrumentKey} ${start}..${end}: HTTP ${response.status} ${body?.errors?.[0]?.message || ''}`);
    for (const c of parseUpstoxCandles(body.data?.candles)) byDate.set(c.timestamp.slice(0, 10), c);
    start = `${endYear + 1}-01-01`;
  }
  return [...byDate.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

export async function resolveInstrumentKey(symbol: string, url = process.env.UPSTOX_INSTRUMENTS_URL || 'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz') {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Instrument master HTTP ${response.status}`);
  const raw = Buffer.from(await response.arrayBuffer());
  const rows: any[] = JSON.parse((raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw).toString('utf8'));
  const row = rows.find(x => x.segment === 'NSE_EQ' && String(x.trading_symbol || '').replace(/-EQ$/, '') === symbol);
  if (!row?.instrument_key) throw new Error(`${symbol} is not in the Upstox NSE instrument master`);
  return String(row.instrument_key);
}

export function writeCandlesCsv(path: string, candles: Candle[]) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, ['date,open,high,low,close,volume', ...candles.map(c => `${c.timestamp.slice(0, 10)},${c.open},${c.high},${c.low},${c.close},${c.volume}`)].join('\n') + '\n');
}

/** Reads a CSV with a header containing date, open, high, low, close (and optionally volume). */
export function readCandlesCsv(path: string): Candle[] {
  if (!existsSync(path)) throw new Error(`CSV not found: ${path}`);
  const [header, ...lines] = readFileSync(path, 'utf8').trim().split(/\r?\n/);
  const cols = header.toLowerCase().split(',').map(s => s.trim());
  const at = (name: string) => { const i = cols.findIndex(c => c === name || (name === 'date' && ['timestamp', 'datetime'].includes(c))); if (i < 0) throw new Error(`${path}: missing column ${name}`); return i; };
  const [d, o, h, l, c] = ['date', 'open', 'high', 'low', 'close'].map(at), v = cols.indexOf('volume');
  return lines.map(line => line.split(',')).map(f => ({ timestamp: f[d].trim().slice(0, 10), open: Number(f[o]), high: Number(f[h]), low: Number(f[l]), close: Number(f[c]), volume: v >= 0 ? Number(f[v]) : 0 }))
    .filter(x => [x.open, x.high, x.low, x.close].every(n => Number.isFinite(n) && n > 0))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}
