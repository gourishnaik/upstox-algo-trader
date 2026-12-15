import { Injectable } from '@nestjs/common';
import { resolveInstrumentKey } from './backtest/history';
import { loadConfig } from './config';
import { addDays, istDate, istTime, previousTradingDay } from './core/calendar';
import { signalSeries, trackingDeviation } from './core/strategy-core';
import { Candle, DailySignal, QuoteSnapshot } from './domain';
import { StoreService } from './store.service';
import { UpstoxService } from './upstox.service';

export interface MarketQuote {
  etf: QuoteSnapshot;
  index: QuoteSnapshot;
  /** Seconds since the ETF's last trade (or since the fetch when the broker gives no time). */
  ageSeconds: number;
  stale: boolean;
  /** Fractional gap between the ETF's and Nifty's move from the previous close. */
  deviation: number;
  suspect: boolean;
}

@Injectable()
export class MarketDataService {
  private suspectStreak = 0;
  constructor(private store: StoreService, private upstox: UpstoxService) {}

  etfKey() { return this.store.get().instruments?.[loadConfig().symbol] || ''; }
  indexKey() { return loadConfig().indexInstrumentKey; }
  holidays() { return this.store.get().marketHolidays || []; }

  /** Finds the configured ETF's instrument key in the official Upstox NSE instrument master. */
  async refreshInstruments() {
    const symbol = loadConfig().symbol;
    const key = await resolveInstrumentKey(symbol);
    const previous = this.etfKey();
    this.store.update(s => { s.instruments = { ...(s.instruments || {}), [symbol]: key }; });
    if (previous !== key) this.store.log('INFO', 'market-data', `Trading instrument ${symbol} = ${key}`);
    return key;
  }

  async refreshHolidays() {
    const rows: any[] = await this.upstox.marketHolidays();
    const holidays = rows.filter(x => x.holiday_type === 'TRADING_HOLIDAY' && (!x.closed_exchanges || x.closed_exchanges.includes('NSE'))).map(x => String(x.date).slice(0, 10)).sort();
    this.store.update(s => { s.marketHolidays = holidays; s.holidaysUpdatedAt = new Date().toISOString(); });
    this.store.log('INFO', 'market-data', `Loaded ${holidays.length} NSE trading holidays`, { upcoming: holidays.filter(d => d >= istDate()).slice(0, 5) });
    return holidays;
  }

  /**
   * Daily candles of completed sessions only. Today's candle counts as completed only after the
   * close (plus a settling margin), so no partial bar ever reaches the indicators.
   */
  async completedCandles(key: string, now = new Date()): Promise<Candle[]> {
    const cfg = loadConfig(), today = istDate(now);
    const from = addDays(today, -Math.ceil(cfg.historicalCandles * 1.6));
    const candles = await this.upstox.candles(key, from, today);
    const sessionOver = istTime(now) >= addMinutes(cfg.marketClose, 15);
    return candles.filter(c => c.timestamp.slice(0, 10) < today || (sessionOver && c.timestamp.slice(0, 10) === today));
  }

  /** Recomputes EMAs from completed candles and stores the latest snapshot. */
  async refreshSignal(now = new Date()): Promise<DailySignal | undefined> {
    const cfg = loadConfig(), key = this.etfKey();
    if (!key) throw new Error(`No instrument key for ${cfg.symbol}; instrument refresh has not run`);
    const [etf, index] = await Promise.all([this.completedCandles(key, now), this.completedCandles(cfg.indexInstrumentKey, now)]);
    if (etf.length < cfg.emaTrend + 2 || index.length < cfg.emaTrend + 2) throw new Error(`Not enough history for EMA${cfg.emaTrend}: ${etf.length} ETF / ${index.length} index candles`);
    const series = signalSeries(etf, index, cfg);
    const signal = series[series.length - 1];
    if (!signal) throw new Error(`Latest ETF candle ${etf[etf.length - 1].timestamp.slice(0, 10)} has no matching Nifty candle`);
    const previous = this.store.get().signal;
    this.store.update(s => { s.signal = signal; s.signalUpdatedAt = new Date().toISOString(); });
    if (previous?.date !== signal.date) {
      const f = (x: number) => x.toFixed(2);
      this.store.log(signal.entrySignal ? 'TRADE' : 'INFO', 'signal',
        `Signal for ${signal.date}: close ${f(signal.close)}, EMA${cfg.emaFast} ${f(signal.emaFast)}, EMA${cfg.emaSlow} ${f(signal.emaSlow)}, EMA${cfg.emaTrend} ${f(signal.emaTrend)}; Nifty ${f(signal.indexClose)} vs EMA${cfg.emaTrend} ${f(signal.indexEmaTrend)}` +
        (signal.entrySignal ? ' -> BUY SIGNAL for the next session' : signal.crossDown ? ' -> EMA CROSS DOWN (exit signal)' : signal.crossUp ? ' -> cross up but trend filter failed' : ''),
        signal);
    }
    return signal;
  }

  /** True when the stored signal comes from the session before `today`. */
  signalFresh(today = istDate()) {
    const signal = this.store.get().signal;
    return !!signal && signal.date === previousTradingDay(today, this.holidays());
  }

  /**
   * Current ETF and Nifty prices with staleness and bad-tick checks. A quote whose move from the
   * previous close disagrees with Nifty's by more than MAX_TRACKING_DEVIATION_PERCENT is suspect
   * until PRICE_SANITY_CONFIRMATIONS consecutive quotes agree, then accepted as real.
   */
  async quote(): Promise<MarketQuote> {
    const cfg = loadConfig(), etfKey = this.etfKey(), indexKey = cfg.indexInstrumentKey;
    if (!etfKey) throw new Error(`No instrument key for ${cfg.symbol}`);
    const quotes = await this.upstox.quotes([etfKey, indexKey]);
    const etf = quotes[etfKey], index = quotes[indexKey];
    if (!etf) throw new Error(`No quote for ${cfg.symbol}`);
    if (!index) throw new Error(`No quote for ${indexKey}`);
    this.store.update(s => { s.quotes = { ...(s.quotes || {}), [etfKey]: etf, [indexKey]: index }; });

    const ageSeconds = Math.max(0, (Date.now() - Date.parse(etf.tradeTime || etf.fetchedAt)) / 1000);
    const signal = this.store.get().signal;
    const etfPrev = etf.prevClose ?? signal?.close ?? 0, indexPrev = index.prevClose ?? signal?.indexClose ?? 0;
    const deviation = trackingDeviation(etf.price, etfPrev, index.price, indexPrev);
    let suspect = deviation > cfg.maxTrackingDeviationPct;
    if (suspect) {
      this.suspectStreak++;
      if (this.suspectStreak >= cfg.priceSanityConfirmations) {
        if (this.suspectStreak === cfg.priceSanityConfirmations) this.store.log('WARN', 'market-data', `${cfg.symbol} has diverged from Nifty by ${(deviation * 100).toFixed(2)}% for ${this.suspectStreak} consecutive quotes; accepting ${etf.price} as a real price`);
        suspect = false;
      } else {
        this.store.log('WARN', 'market-data', `Ignoring suspect ${cfg.symbol} price ${etf.price}: its move differs from Nifty's by ${(deviation * 100).toFixed(2)}% (limit ${(cfg.maxTrackingDeviationPct * 100).toFixed(2)}%), check ${this.suspectStreak}/${cfg.priceSanityConfirmations}`, { etf, index, etfPrev, indexPrev });
      }
    } else this.suspectStreak = 0;
    return { etf, index, ageSeconds, stale: ageSeconds > cfg.maxQuoteAgeSeconds, deviation, suspect };
  }
}

function addMinutes(hhmm: string, minutes: number) {
  const [h, m] = hhmm.split(':').map(Number), total = h * 60 + m + minutes;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
