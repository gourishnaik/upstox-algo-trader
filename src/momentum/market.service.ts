import { Injectable } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { downloadDailyCandles, resolveInstrumentKey } from '../backtest/history';
import { istDate } from '../core/calendar';
import { Candle, QuoteSnapshot } from '../domain';
import { StoreService } from '../store.service';
import { UpstoxService } from '../upstox.service';
import { loadMomentumConfig } from './momentum.config';

export interface Constituent { symbol: string; name: string; key: string; }
export interface Universe { date: string; stocks: Constituent[]; source: string; }
const INDEX_KEY = 'NSE_INDEX|Nifty 500';
/** A cached constituent list older than this is not used for a ranking. The index changes twice a year. */
const MAX_UNIVERSE_AGE_DAYS = 45;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Splits one CSV line; quoted fields may contain commas. */
const csvFields = (line: string) => (line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').trim());

export function parseConstituents(csv: string): Constituent[] {
  const lines = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/), head = csvFields(lines[0]).map(h => h.toLowerCase());
  const symbol = head.indexOf('symbol'), isin = head.findIndex(h => h.startsWith('isin')), name = head.findIndex(h => h.startsWith('company')), series = head.indexOf('series');
  if (symbol < 0 || isin < 0) throw new Error('not a constituent list');
  return lines.slice(1).map(csvFields)
    // NSE adds DUMMY lines while a company is being demerged; they cannot be traded.
    .filter(f => /^IN[A-Z0-9]{10}$/.test(f[isin] || '') && !/^DUMMY/i.test(f[symbol]) && (series < 0 || ['EQ', 'BE', 'BZ', ''].includes(f[series])))
    .map(f => ({ symbol: f[symbol], name: f[name] || f[symbol], key: `NSE_EQ|${f[isin]}` }));
}

/**
 * Everything the momentum engine can see of the outside world. Read only on purpose: the engine
 * gets this service and not UpstoxService, so it has no way to place, change or cancel an order.
 */
@Injectable()
export class MomentumMarketService {
  private nextSlot = 0;
  constructor(private readonly store: StoreService, private readonly upstox: UpstoxService) {}

  /** Quotes need a login; candles, holidays and constituents are public. */
  connected() { return !!this.upstox.token(); }

  /** NSE trading holidays Upstox knows about (normally the current calendar year). */
  async holidays(): Promise<string[]> {
    const body: any = await this.retry('Market holidays', () => fetch('https://api.upstox.com/v2/market/holidays', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }));
    if (!Array.isArray(body?.data) || !body.data.length) throw new Error('Market holidays: empty answer');
    return body.data.filter((x: any) => x.holiday_type === 'TRADING_HOLIDAY' && (!x.closed_exchanges || x.closed_exchanges.includes('NSE'))).map((x: any) => String(x.date).slice(0, 10)).sort();
  }

  /** Sessions that really took place, from the Nifty 500 index candles. */
  async sessions(from: string, to: string): Promise<string[]> { return (await this.candles(INDEX_KEY, from, to)).map(c => c.timestamp.slice(0, 10)); }

  /** Daily candles, adjusted by Upstox for splits and bonuses. Throttled and retried. */
  candles(key: string, from: string, to: string): Promise<Candle[]> {
    return this.retry(`Candles ${key}`, async () => {
      await this.slot();
      let timer: NodeJS.Timeout | undefined;
      try { return await Promise.race([downloadDailyCandles(key, from, to), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), 30000); })]); } finally { clearTimeout(timer); }
    });
  }

  quotes(keys: string[]): Promise<Record<string, QuoteSnapshot>> { return this.upstox.quotes(keys); }

  /** Current key of a symbol: a split gives the share a new ISIN and so a new key. */
  instrumentKey(symbol: string) { return resolveInstrumentKey(symbol); }

  /** Nifty 500 constituents of today, refreshed daily; a recent saved copy is used if the site is down. */
  async universe(now = new Date()): Promise<Universe> {
    const file = join(this.store.dataDir, 'momentum', 'universe.json'), today = istDate(now);
    let saved: Universe | undefined;
    try { if (existsSync(file)) saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* downloaded again below */ }
    if (saved?.date === today) return saved;
    const errors: string[] = [];
    for (const url of loadMomentumConfig().universeUrls) {
      try {
        const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/csv,*/*' }, signal: AbortSignal.timeout(20000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const stocks = parseConstituents(await response.text());
        if (stocks.length < 450 || stocks.length > 520) throw new Error(`${stocks.length} constituents, about 500 expected`);
        const universe = { date: today, stocks, source: url };
        mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(universe));
        return universe;
      } catch (error) { errors.push(`${new URL(url).host}: ${(error as Error).message}`); }
    }
    if (saved && (Date.parse(today) - Date.parse(saved.date)) / 86400000 <= MAX_UNIVERSE_AGE_DAYS) { this.store.log('WARN', 'momentum', `Nifty 500 list not refreshed (${errors.join('; ')}); using the copy of ${saved.date}`); return saved; }
    throw new Error(`Nifty 500 constituents unavailable: ${errors.join('; ')}`);
  }

  /** Spaces requests evenly so a full ranking stays below the Upstox rate limits. */
  private async slot() {
    const now = Date.now(), at = Math.max(now, this.nextSlot);
    this.nextSlot = at + 60000 / loadMomentumConfig().requestsPerMinute;
    if (at > now) await pause(at - now);
  }
  private async retry<T>(what: string, job: () => Promise<T>, attempts = 4): Promise<T> {
    for (let i = 1; ; i++) {
      try { return await job(); } catch (error) {
        const message = (error as Error).message;
        // A wrong key stays wrong; only rate limits, server and network errors are worth another try.
        if (i >= attempts || /HTTP 4(?!29)\d\d/.test(message)) throw new Error(`${what}: ${message}`);
        await pause((/HTTP 429/.test(message) ? 5000 : 500) * 2 ** (i - 1));
      }
    }
  }
}
