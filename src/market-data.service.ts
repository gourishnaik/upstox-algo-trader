import { Injectable } from '@nestjs/common';
import { downloadYahooDaily, proxyCandles, proxyScale, resolveInstrumentKey, resolveMcxContract } from './backtest/history';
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
  indexKey() { const cfg = loadConfig(); return cfg.indexSelf ? this.etfKey() : cfg.indexInstrumentKey; }
  holidays() { return this.store.get().marketHolidays || []; }

  /**
   * Finds the traded instrument in the official Upstox instrument master: the ETF on NSE, or on
   * MCX the nearest futures contract more than ROLL_DAYS_BEFORE_EXPIRY days from expiry.
   */
  async refreshInstruments() {
    const cfg = loadConfig(), symbol = cfg.symbol;
    let key: string;
    if (cfg.exchange === 'MCX') {
      const contract = await resolveMcxContract(symbol, cfg.rollDaysBeforeExpiry, istDate());
      key = contract.instrumentKey;
      const before = this.store.get().contract;
      this.store.update(s => { s.contract = contract; });
      if (before?.instrumentKey !== key) this.store.log('INFO', 'market-data', `Trading contract ${contract.tradingSymbol} (${key}), expiry ${contract.expiry}, lot ${contract.lotSize}${before ? `; rolled from ${before.tradingSymbol}` : ''}`);
    } else key = await resolveInstrumentKey(symbol);
    const previous = this.etfKey();
    this.store.update(s => { s.instruments = { ...(s.instruments || {}), [symbol]: key }; });
    if (previous !== key) this.store.log('INFO', 'market-data', `Trading instrument ${symbol} = ${key}`);
    return key;
  }

  async refreshHolidays() {
    const rows: any[] = await this.upstox.marketHolidays(), exchange = loadConfig().exchange;
    const holidays = rows.filter(x => x.holiday_type === 'TRADING_HOLIDAY' && (!x.closed_exchanges || x.closed_exchanges.includes(exchange))).map(x => String(x.date).slice(0, 10)).sort();
    this.store.update(s => { s.marketHolidays = holidays; s.holidaysUpdatedAt = new Date().toISOString(); });
    this.store.log('INFO', 'market-data', `Loaded ${holidays.length} ${exchange} trading holidays`, { upcoming: holidays.filter(d => d >= istDate()).slice(0, 5) });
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
    const [etf, index] = cfg.signalSource === 'PROXY' ? await this.proxySeries(key, now).then(c => [c, c]) : cfg.indexSelf
      ? await this.completedCandles(key, now).then(c => [c, c])
      : await Promise.all([this.completedCandles(key, now), this.completedCandles(cfg.indexInstrumentKey, now)]);
    if (etf.length < cfg.emaTrend + 2 || index.length < cfg.emaTrend + 2) throw new Error(`Not enough history for EMA${cfg.emaTrend}: ${etf.length} ETF / ${index.length} index candles`);
    const series = signalSeries(etf, index, cfg);
    const signal = series[series.length - 1];
    if (!signal) throw new Error(`Latest ETF candle ${etf[etf.length - 1].timestamp.slice(0, 10)} has no matching Nifty candle`);
    const previous = this.store.get().signal;
    this.store.update(s => { s.signal = signal; s.signalUpdatedAt = new Date().toISOString(); });
    if (previous?.date !== signal.date) {
      const f = (x: number) => x.toFixed(2);
      this.store.log(signal.entrySignal ? 'TRADE' : 'INFO', 'signal',
        `Signal for ${signal.date}: close ${f(signal.close)}, EMA${cfg.emaFast} ${f(signal.emaFast)}, EMA${cfg.emaSlow} ${f(signal.emaSlow)}, EMA${cfg.emaTrend} ${f(signal.emaTrend)}${cfg.indexSelf ? '' : `; Nifty ${f(signal.indexClose)} vs EMA${cfg.emaTrend} ${f(signal.indexEmaTrend)}`}` +
        (signal.entrySignal ? ' -> BUY SIGNAL for the next session' : signal.crossDown ? ' -> EMA CROSS DOWN (exit signal)' : signal.crossUp ? ' -> cross up but trend filter failed' : ''),
        signal);
    }
    return signal;
  }

  /**
   * PROXY_SYMBOL x PROXY_FX_SYMBOL history (completed days only), scaled to the traded contract's
   * price level by the median ratio of their closes over the last 20 common sessions.
   */
  async proxySeries(key: string, now = new Date()): Promise<Candle[]> {
    const cfg = loadConfig(), today = istDate(now);
    const [asset, fx, broker] = await Promise.all([downloadYahooDaily(cfg.proxySymbol, '5y'), downloadYahooDaily(cfg.proxyFxSymbol, '5y'), this.completedCandles(key, now).catch(() => [] as Candle[])]);
    const raw = proxyCandles(asset, fx, cfg.proxyUnitDivisor).filter(c => c.timestamp < today);
    const scale = broker.length ? proxyScale(raw, broker) : this.store.get().proxyScale ?? 1;
    if (scale !== this.store.get().proxyScale) this.store.log('INFO', 'market-data', `Proxy scale ${scale.toFixed(4)}: ${cfg.symbol} trades at ${((scale - 1) * 100).toFixed(2)}% over ${cfg.proxySymbol} x ${cfg.proxyFxSymbol} / ${cfg.proxyUnitDivisor}`);
    this.store.update(s => { s.proxyScale = scale; });
    return proxyCandles(asset, fx, cfg.proxyUnitDivisor, scale).filter(c => c.timestamp < today);
  }

  /**
   * True when the stored signal comes from the session before `today`. A proxy series follows
   * another exchange's calendar, so a later completed day (an MCX holiday) also counts.
   */
  signalFresh(today = istDate()) {
    const signal = this.store.get().signal, previous = previousTradingDay(today, this.holidays());
    return !!signal && (signal.date === previous || (loadConfig().signalSource === 'PROXY' && signal.date > previous && signal.date < today));
  }

  /**
   * Current ETF and Nifty prices with staleness and bad-tick checks. A quote whose move from the
   * previous close disagrees with Nifty's by more than MAX_TRACKING_DEVIATION_PERCENT is suspect
   * until PRICE_SANITY_CONFIRMATIONS consecutive quotes agree, then accepted as real.
   */
  async quote(): Promise<MarketQuote> {
    const cfg = loadConfig(), etfKey = this.etfKey(), indexKey = this.indexKey();
    if (!etfKey) throw new Error(`No instrument key for ${cfg.symbol}`);
    const quotes = await this.upstox.quotes(indexKey === etfKey ? [etfKey] : [etfKey, indexKey]);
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
