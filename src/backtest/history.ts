/** Historical daily candles: Upstox download with a local CSV cache. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { gunzipSync } from 'zlib';
import { Candle, ContractInfo } from '../domain';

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

/** Downloads and parses an Upstox instrument master file (gzipped JSON). */
async function instrumentMaster(url: string): Promise<any[]> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Instrument master HTTP ${response.status}`);
  const raw = Buffer.from(await response.arrayBuffer());
  return JSON.parse((raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw).toString('utf8'));
}

/**
 * The MCX futures contract of `symbol` to trade on `today`: the nearest expiry that is more than
 * `rollDays` calendar days away, so a position is rolled before the delivery period.
 */
export async function resolveMcxContract(symbol: string, rollDays: number, today: string, url = 'https://assets.upstox.com/market-quote/instruments/exchange/MCX.json.gz'): Promise<ContractInfo> {
  const rows = await instrumentMaster(url);
  const cutoff = Date.parse(`${today}T00:00:00+05:30`) + rollDays * 86400000;
  const contracts = rows
    .filter(x => x.segment === 'MCX_FO' && x.instrument_type === 'FUT' && String(x.trading_symbol || '').split(' ')[0] === symbol && Number(x.expiry) > cutoff)
    .sort((a, b) => Number(a.expiry) - Number(b.expiry));
  const row = contracts[0];
  if (!row?.instrument_key) throw new Error(`No ${symbol} futures contract expiring after ${rollDays} days in the Upstox MCX instrument master`);
  return { symbol, instrumentKey: String(row.instrument_key), tradingSymbol: String(row.trading_symbol), expiry: istDateOf(Number(row.expiry)), lotSize: Number(row.lot_size) || 1 };
}

const istDateOf = (ms: number) => new Date(ms + 5.5 * 3600000).toISOString().slice(0, 10);

/** Daily candles from Yahoo Finance's chart API, dated by the bar's IST calendar date. */
export async function downloadYahooDaily(symbol: string, range = '20y'): Promise<Candle[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`;
  const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
  const body: any = await response.json().catch(() => ({}));
  const r = body?.chart?.result?.[0];
  if (!response.ok || !r?.timestamp) throw new Error(`Yahoo daily candles for ${symbol}: HTTP ${response.status} ${body?.chart?.error?.description || ''}`);
  const q = r.indicators?.quote?.[0] || {};
  const byDate = new Map<string, Candle>();
  r.timestamp.forEach((t: number, i: number) => {
    const c = { timestamp: istDateOf(t * 1000), open: Number(q.open?.[i]), high: Number(q.high?.[i]), low: Number(q.low?.[i]), close: Number(q.close?.[i]), volume: Number(q.volume?.[i] || 0) };
    if ([c.open, c.high, c.low, c.close].every(v => Number.isFinite(v) && v > 0)) byDate.set(c.timestamp, c);
  });
  return [...byDate.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/**
 * Local-currency proxy candles: each price of `asset` x that day's FX close (the last known one
 * on FX holidays) / `divisor` x `scale`. For MCX gold: COMEX gold (USD/oz) x USD-INR / 31.1035
 * gives rupees per gram; `scale` carries MCX's premium (import duty, GST, futures carry).
 */
export function proxyCandles(asset: Candle[], fx: Candle[], divisor: number, scale = 1): Candle[] {
  const fxByDate = new Map(fx.map(c => [c.timestamp.slice(0, 10), c.close]));
  const fxDates = [...fxByDate.keys()].sort();
  const out: Candle[] = [];
  let j = 0, rate: number | undefined;
  for (const c of asset) {
    const d = c.timestamp.slice(0, 10);
    while (j < fxDates.length && fxDates[j] <= d) rate = fxByDate.get(fxDates[j++]);
    if (!rate) continue;
    const k = (rate / divisor) * scale;
    out.push({ timestamp: d, open: c.open * k, high: c.high * k, low: c.low * k, close: c.close * k, volume: c.volume });
  }
  return out;
}

/** Median ratio broker close / proxy close over the last `days` common dates (1 when none overlap). */
export function proxyScale(proxy: Candle[], broker: Candle[], days = 20) {
  const byDate = new Map(proxy.map(c => [c.timestamp.slice(0, 10), c.close]));
  const ratios = broker.map(c => { const p = byDate.get(c.timestamp.slice(0, 10)); return p ? c.close / p : NaN; }).filter(Number.isFinite).slice(-days).sort((a, b) => a - b);
  return ratios.length ? ratios[Math.floor(ratios.length / 2)] : 1;
}
