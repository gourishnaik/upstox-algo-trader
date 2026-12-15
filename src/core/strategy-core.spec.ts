import { loadConfig, ConfigError } from '../config';
import { Candle, DailySignal } from '../domain';
import { candles } from './test-helpers';
import { previousTradingDay, tradingDaysBetween, tradingDaysInclusive } from './calendar';
import { estimateCharges } from './charges';
import { atrAdx, ema } from './indicators';
import { brokerStopTrigger, cleanEtfBars, entryBlockers, lossLimitStop, openLevels, priceExitReason, riskGate, signalSeries, sizeEntry, stopConfig, trackingDeviation, updateLevels } from './strategy-core';

const cfg = (env: Record<string, string> = {}) => loadConfig(env);

describe('configuration', () => {
  it('uses the specified defaults', () => {
    const c = cfg();
    expect(c).toMatchObject({ mode: 'PAPER', liveConfirmed: false, symbol: 'NIFTYBEES', emaFast: 20, emaSlow: 50, emaTrend: 200, maxHoldingDays: 30, reentryCooldownDays: 3, trailingEnabled: true });
    expect(c.stopLossPct).toBeCloseTo(0.02);
    expect(c.profitTargetPct).toBeCloseTo(0.04);
    expect(c.trailingActivationPct).toBeCloseTo(0.02);
    expect(c.trailingDistancePct).toBeCloseTo(0.015);
    expect(c.maxAllocationPct).toBeCloseTo(0.25);
    expect(c.maxRiskPerTradePct).toBeCloseTo(0.005);
  });
  it('reads every value from the environment', () => {
    const c = cfg({ STOP_LOSS_PERCENT: '3', PROFIT_TARGET_PERCENT: '6', TRAILING_SL_ENABLED: 'false', TRAILING_SL_PERCENT: '1', TRAILING_ACTIVATION_PERCENT: '2.5', ETF_SYMBOL: 'juniorbees', TRADING_MODE: 'live', LIVE_TRADING_CONFIRMATION: 'I_UNDERSTAND_LIVE_ORDERS' });
    expect(c).toMatchObject({ symbol: 'JUNIORBEES', trailingEnabled: false, mode: 'LIVE', liveConfirmed: true });
    expect(c.stopLossPct).toBeCloseTo(0.03);
    expect(c.trailingActivationPct).toBeCloseTo(0.025);
  });
  it('keeps live trading locked without the confirmation phrase', () => {
    expect(cfg({ TRADING_MODE: 'LIVE' }).liveConfirmed).toBe(false);
    expect(cfg({ TRADING_MODE: 'LIVE', LIVE_TRADING_CONFIRMATION: 'yes' }).liveConfirmed).toBe(false);
  });
  it('rejects invalid values instead of silently defaulting', () => {
    expect(() => cfg({ STOP_LOSS_PERCENT: 'two' })).toThrow(ConfigError);
    expect(() => cfg({ EMA_FAST: '60', EMA_SLOW: '50' })).toThrow(/EMA_FAST < EMA_SLOW/);
    expect(() => cfg({ BUY_WINDOW_START: '11:00', BUY_WINDOW_END: '10:00' })).toThrow(/BUY_WINDOW/);
    expect(() => cfg({ TRAILING_SL_ENABLED: 'maybe' })).toThrow(/true or false/);
  });
});

describe('indicators and signals', () => {
  it('computes an SMA-seeded EMA', () => {
    const out = ema([1, 2, 3, 4, 5], 3);
    expect(out.slice(0, 2).every(Number.isNaN)).toBe(true);
    expect(out[2]).toBeCloseTo(2);
    expect(out[3]).toBeCloseTo(3); // 2 + 0.5 * (4 - 2)
    expect(out[4]).toBeCloseTo(4);
  });

  const small = cfg({ EMA_FAST: '2', EMA_SLOW: '4', EMA_TREND: '6', HISTORICAL_CANDLES: '50' });
  const closes = [10, 10, 10, 10, 10, 10, 9, 8, 8, 9, 11, 12, 12, 11, 9, 8];

  it('flags the EMA cross up with both trend filters, and the cross down', () => {
    const etf = candles(closes), index = candles(closes.map(c => c * 100));
    const series = signalSeries(etf, index, small);
    const up = series.findIndex(s => s?.crossUp), down = series.findIndex((s, i) => i > up && s?.crossDown);
    expect(up).toBeGreaterThan(0);
    expect(series[up]).toMatchObject({ entrySignal: true, trendValid: true });
    expect(down).toBeGreaterThan(up);
  });

  it('suppresses the buy signal when Nifty is below its EMA trend', () => {
    const etf = candles(closes), index = candles(closes.map((_, i) => 1000 - i * 10));
    const series = signalSeries(etf, index, small);
    const up = series.find(s => s?.crossUp)!;
    expect(up.entrySignal).toBe(false);
  });

  it('ENTRY_MODE=TREND signals on every session the full trend holds, not only the cross day', () => {
    const trend = cfg({ EMA_FAST: '2', EMA_SLOW: '4', EMA_TREND: '6', HISTORICAL_CANDLES: '50', ENTRY_MODE: 'TREND' });
    const etf = candles(closes), index = candles(closes.map(c => c * 100));
    const cross = signalSeries(etf, index, small).filter(s => s?.entrySignal).length;
    const series = signalSeries(etf, index, trend);
    expect(series.filter(s => s?.entrySignal).length).toBeGreaterThan(cross);
    for (const s of series) if (s) expect(s.entrySignal).toBe(s.trendValid);
    expect(() => cfg({ ENTRY_MODE: 'SOMETIMES' })).toThrow(/ENTRY_MODE/);
  });

  it('never looks ahead: each snapshot is identical when computed without later candles', () => {
    const etf = candles(closes), index = candles(closes.map(c => c * 100));
    const full = signalSeries(etf, index, small);
    for (let n = 2; n <= etf.length; n++) {
      const partial = signalSeries(etf.slice(0, n), index.slice(0, n), small);
      expect(partial[n - 1]).toEqual(full[n - 1]);
    }
  });
});

describe('stop-loss, target and trailing stop', () => {
  const c = cfg();
  it('sets the initial stop 2% below and the target 4% above the actual fill', () => {
    const l = openLevels(250, c);
    expect(l.initialStop).toBeCloseTo(245);
    expect(l.target).toBeCloseTo(260);
    expect(l.effectiveStop).toBeCloseTo(245);
    expect(l.trailingActive).toBe(false);
  });

  it('activates trailing at +2% and keeps the stop 1.5% below the highest price', () => {
    let l = openLevels(100, c);
    l = updateLevels(l, 101.9, 100, c).levels;
    expect(l.trailingActive).toBe(false);
    expect(l.effectiveStop).toBeCloseTo(98);
    const u = updateLevels(l, 102, 100, c);
    expect(u.activatedNow).toBe(true);
    expect(u.levels.effectiveStop).toBeCloseTo(102 * 0.985);
    l = updateLevels(u.levels, 103.5, 100, c).levels;
    expect(l.highestPrice).toBe(103.5);
    expect(l.effectiveStop).toBeCloseTo(103.5 * 0.985);
  });

  it('never lowers, widens or resets the stop when the price falls', () => {
    let l = openLevels(100, c);
    const stops: number[] = [];
    for (const price of [101, 102.5, 103, 102, 101.6, 103.2, 102.9, 101.7]) {
      l = updateLevels(l, price, 100, c).levels;
      stops.push(l.effectiveStop);
    }
    for (let i = 1; i < stops.length; i++) expect(stops[i]).toBeGreaterThanOrEqual(stops[i - 1]);
    expect(l.highestPrice).toBe(103.2);
    expect(l.trailingActive).toBe(true);
  });

  it('names the exit: stop loss, trailing stop or profit target', () => {
    const l = openLevels(100, c);
    expect(priceExitReason(l, 98.01)).toBeUndefined();
    expect(priceExitReason(l, 98)).toBe('STOP_LOSS');
    expect(priceExitReason(l, 104)).toBe('PROFIT_TARGET');
    const trailed = updateLevels(l, 103, 100, c).levels;
    expect(priceExitReason(trailed, 101.4)).toBe('TRAILING_STOP');
  });

  it('has no target when PROFIT_TARGET_ENABLED=false, and the level survives JSON', () => {
    const noTarget = cfg({ PROFIT_TARGET_ENABLED: 'false' });
    const l = JSON.parse(JSON.stringify(openLevels(100, noTarget)));
    expect(l.target).toBeUndefined();
    expect(priceExitReason(l, 150)).toBeUndefined();
    expect(priceExitReason(l, 98)).toBe('STOP_LOSS');
  });

  it('does not trail when TRAILING_SL_ENABLED=false', () => {
    const off = cfg({ TRAILING_SL_ENABLED: 'false' });
    const l = updateLevels(openLevels(100, off), 103.9, 100, off).levels;
    expect(l.trailingActive).toBe(false);
    expect(l.effectiveStop).toBeCloseTo(98);
  });
});

describe('position sizing', () => {
  const c = cfg({ SLIPPAGE_PERCENT: '0' });
  it('caps the position at 25% of equity and planned risk at 0.5% of equity', () => {
    const s = sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: c });
    expect(s.quantity * 100 + s.estimatedBuyCharges).toBeLessThanOrEqual(25000);
    expect(s.plannedRisk).toBeLessThanOrEqual(500);
    expect(s.quantity).toBe(249); // 250 units would exceed 25% once charges are added
  });
  it('lets risk bind when the stop is wide', () => {
    const wide = cfg({ SLIPPAGE_PERCENT: '0', STOP_LOSS_PERCENT: '4' });
    const s = sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: wide });
    expect(s.limitedBy).toBe('risk');
    expect(s.quantity).toBe(125); // 0.5% of 1,00,000 / (100 x 4%)
  });
  it('never spends more than available cash (no leverage)', () => {
    const s = sizeEntry({ price: 100, cash: 5000, equity: 100000, cfg: c });
    expect(s.limitedBy).toBe('cash');
    expect(s.estimatedCost).toBeLessThanOrEqual(5000 * 0.99);
  });
  it('sizes MCX futures in whole lots, rounding each limit down', () => {
    const wide = cfg({ SLIPPAGE_PERCENT: '0', STOP_LOSS_PERCENT: '5', MAX_RISK_PER_TRADE_PERCENT: '2.5', MAX_POSITION_ALLOCATION_PERCENT: '100' });
    // Risk allows 181 units of a 358 contract with 1,30,000 equity; a 250-unit lot does not fit.
    const none = sizeEntry({ price: 358, cash: 130000, equity: 130000, cfg: wide, lotSize: 250 });
    expect(none.byRisk).toBe(0);
    expect(none.quantity).toBe(0);
    // With 10,00,000 equity risk allows 1396 units: 5 lots of 250, never 1396.
    const some = sizeEntry({ price: 358, cash: 1000000, equity: 1000000, cfg: wide, lotSize: 250 });
    expect(some.quantity).toBe(1250);
    expect(some.quantity % 250).toBe(0);
    expect(some.plannedRisk).toBeLessThanOrEqual(some.riskBudget);
    expect(some.lotSize).toBe(250);
  });
  it('treats a missing or invalid lot size as 1', () => {
    const a = sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: c });
    expect(sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: c, lotSize: 0 }).quantity).toBe(a.quantity);
    expect(sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: c, lotSize: Number.NaN }).quantity).toBe(a.quantity);
  });
  it('returns zero units when nothing fits', () => {
    expect(sizeEntry({ price: 300, cash: 200, equity: 200, cfg: c }).quantity).toBe(0);
    expect(sizeEntry({ price: 0, cash: 1000, equity: 1000, cfg: c }).quantity).toBe(0);
  });
  it('can include round-trip costs in planned risk', () => {
    const withCosts = cfg({ SLIPPAGE_PERCENT: '0', RISK_INCLUDES_COSTS: 'true' });
    const a = sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: c }), b = sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: withCosts });
    expect(b.quantity).toBeLessThan(a.quantity);
  });
});

describe('risk limits', () => {
  const c = cfg();
  it('blocks entries on daily loss, monthly drawdown and emergency stop', () => {
    expect(riskGate({ equity: 100000, dayStartEquity: 100000, monthPeakEquity: 100000, emergencyStop: false, cfg: c }).allowed).toBe(true);
    expect(riskGate({ equity: 98900, dayStartEquity: 100000, monthPeakEquity: 100000, emergencyStop: false, cfg: c }).reasons[0]).toMatch(/Daily loss/);
    expect(riskGate({ equity: 96900, dayStartEquity: 97000, monthPeakEquity: 100000, emergencyStop: false, cfg: c }).reasons[0]).toMatch(/Monthly drawdown/);
    expect(riskGate({ equity: 100000, dayStartEquity: 100000, monthPeakEquity: 100000, emergencyStop: true, emergencyReason: 'test', cfg: c }).reasons[0]).toMatch(/Emergency stop active: test/);
    expect(riskGate({ equity: 100000, dayStartEquity: 100000, monthPeakEquity: 100000, emergencyStop: false, cfg: cfg({ EMERGENCY_STOP: 'true' }) }).allowed).toBe(false);
  });
});

describe('entry rules', () => {
  const c = cfg();
  const signal: DailySignal = { date: '2026-12-14', close: 290, emaFast: 285, emaSlow: 284, emaTrend: 270, indexClose: 25900, indexEmaTrend: 25000, crossUp: true, crossDown: false, trendValid: true, entrySignal: true };
  const ok = riskGate({ equity: 1, dayStartEquity: 1, monthPeakEquity: 1, emergencyStop: false, cfg: c });
  const base = { signal, previousSession: '2026-12-14', hasOpenPosition: false, sessionsSinceExit: Number.MAX_SAFE_INTEGER, etfPrice: 291, indexPrice: 25950, risk: ok, cfg: c };

  it('buys the session after a valid signal', () => { expect(entryBlockers(base)).toEqual([]); });
  it('requires the signal to come from the previous session', () => { expect(entryBlockers({ ...base, previousSession: '2026-12-15' })[0]).toMatch(/expected 2026-12-15/); });
  it('re-checks the trend at execution time', () => {
    expect(entryBlockers({ ...base, etfPrice: 269 }).join()).toMatch(/price 269.00 is not above EMA200/);
    expect(entryBlockers({ ...base, indexPrice: 24900 }).join()).toMatch(/Nifty 24900.00 is not above/);
  });
  it('allows one position at a time and uses each signal once', () => {
    expect(entryBlockers({ ...base, hasOpenPosition: true }).join()).toMatch(/one position at a time/);
    expect(entryBlockers({ ...base, lastEntrySignalDate: '2026-12-14' }).join()).toMatch(/already used/);
  });
  it('waits three trading days after an exit and needs a fresh signal', () => {
    expect(entryBlockers({ ...base, lastExitDate: '2026-12-10', sessionsSinceExit: 2 }).join()).toMatch(/cooldown: 2\/3/);
    expect(entryBlockers({ ...base, lastExitDate: '2026-12-09', sessionsSinceExit: 3 })).toEqual([]);
    expect(entryBlockers({ ...base, lastExitDate: '2026-12-14', sessionsSinceExit: 3 }).join()).toMatch(/fresh signal is required/);
  });
  it('blocks on risk limits', () => {
    const blocked = riskGate({ equity: 1, dayStartEquity: 1, monthPeakEquity: 1, emergencyStop: true, cfg: c });
    expect(entryBlockers({ ...base, risk: blocked }).join()).toMatch(/Emergency stop/);
  });
});

describe('calendar', () => {
  it('skips weekends and holidays', () => {
    expect(previousTradingDay('2026-12-14')).toBe('2026-12-11'); // Monday -> Friday
    expect(previousTradingDay('2026-12-14', ['2026-12-11'])).toBe('2026-12-10');
    expect(tradingDaysBetween('2026-12-10', '2026-12-16')).toBe(3); // 11, 14, 15
    expect(tradingDaysBetween('2026-12-10', '2026-12-16', ['2026-12-14'])).toBe(2);
    expect(tradingDaysInclusive('2026-12-10', '2026-12-11')).toBe(2);
    expect(tradingDaysInclusive('2026-12-11', '2026-12-11')).toBe(1);
  });
});

describe('charges and data quality', () => {
  it('models delivery charges per order', () => {
    const c = cfg().charges;
    const buy = estimateCharges('BUY', 100, 100, c), sell = estimateCharges('SELL', 100, 100, c);
    expect(buy.brokerage).toBe(20);
    expect(buy.stamp).toBeCloseTo(1.5);
    expect(sell.dp).toBe(20);
    expect(sell.total).toBeGreaterThan(buy.total);
    expect(estimateCharges('BUY', 100, 0, c).total).toBe(0);
  });
  it('detects prints that do not track Nifty and cleans them from history', () => {
    expect(trackingDeviation(141.3, 122.9, 25100, 25000)).toBeGreaterThan(0.1);
    expect(trackingDeviation(123.4, 122.9, 25100, 25000)).toBeLessThan(0.001);
    const etf: Candle[] = [{ timestamp: '2026-01-05', open: 141.3, high: 141.3, low: 122, close: 123, volume: 1 }];
    const index: Candle[] = [{ timestamp: '2026-01-05', open: 25000, high: 25100, low: 24900, close: 25000, volume: 0 }];
    const { candles: cleaned, adjusted } = cleanEtfBars(etf, index, 0.02);
    expect(adjusted).toBe(1);
    expect(cleaned[0].open).toBeCloseTo(123);
    expect(cleaned[0].high).toBeCloseTo(123.492, 2);
  });
});

describe('loss-limit stop and broker stop levels', () => {
  const base = { cash: 50000, quantity: 200, dayStartEquity: 100000, monthPeakEquity: 104000 };
  it('is off unless a limit is configured to sell', () => {
    expect(lossLimitStop({ ...base, cfg: cfg() })).toBeUndefined();
  });
  it('gives the ETF price at which equity reaches each limit, and the higher one wins', () => {
    const daily = lossLimitStop({ ...base, cfg: cfg({ EXIT_ON_DAILY_LOSS_LIMIT: 'true', MAX_DAILY_LOSS_PERCENT: '2' }) })!;
    expect(daily.reason).toBe('DAILY_LOSS_LIMIT');
    expect(daily.price).toBeCloseTo((98000 - 50000) / 200); // 240
    const monthly = lossLimitStop({ ...base, cfg: cfg({ EXIT_ON_MONTHLY_DRAWDOWN_LIMIT: 'true', MAX_MONTHLY_DRAWDOWN_PERCENT: '5' }) })!;
    expect(monthly.price).toBeCloseTo((98800 - 50000) / 200); // 244
    const both = lossLimitStop({ ...base, cfg: cfg({ EXIT_ON_DAILY_LOSS_LIMIT: 'true', MAX_DAILY_LOSS_PERCENT: '2', EXIT_ON_MONTHLY_DRAWDOWN_LIMIT: 'true', MAX_MONTHLY_DRAWDOWN_PERCENT: '5' }) })!;
    expect(both).toMatchObject({ reason: 'MONTHLY_DRAWDOWN_LIMIT' });
    expect(lossLimitStop({ ...base, quantity: 0, cfg: cfg({ EXIT_ON_DAILY_LOSS_LIMIT: 'true' }) })).toBeUndefined();
  });
  it('puts the broker stop below the engine stop, rounded down to the tick', () => {
    expect(brokerStopTrigger(285.18, cfg())).toBe(283.75); // 285.18 x 0.995 = 283.75
    expect(brokerStopTrigger(285.18, cfg({ BROKER_STOP_BUFFER_PERCENT: '1', BROKER_STOP_TICK: '0.01' }))).toBe(282.32);
    expect(brokerStopTrigger(100, cfg({ BROKER_STOP_BUFFER_PERCENT: '0' }))).toBe(100);
  });
});

describe('breakeven stop, entry gap and spread filters', () => {
  const c = cfg({ STOP_LOSS_PERCENT: '3', BREAKEVEN_ACTIVATION_PERCENT: '3', TRAILING_ACTIVATION_PERCENT: '5', TRAILING_SL_PERCENT: '4', MAX_ENTRY_GAP_PERCENT: '1.5', MAX_BID_ASK_SPREAD_PERCENT: '0.2' });
  it('raises the stop to the entry once the high reaches +3%, and names the exit BREAKEVEN_STOP', () => {
    let l = openLevels(100, c);
    expect(l.effectiveStop).toBeCloseTo(97);
    l = updateLevels(l, 102.9, 100, c).levels;
    expect(l.effectiveStop).toBeCloseTo(97);
    l = updateLevels(l, 103, 100, c).levels;
    expect(l.effectiveStop).toBeCloseTo(100);
    expect(l.trailingActive).toBe(false);
    l = updateLevels(l, 100.5, 100, c).levels;
    expect(l.effectiveStop).toBeCloseTo(100);
    expect(priceExitReason(l, 100)).toBe('BREAKEVEN_STOP');
  });
  it('lets the trailing stop take over above the breakeven level', () => {
    let l = openLevels(100, c);
    l = updateLevels(l, 110, 100, c).levels;
    expect(l.effectiveStop).toBeCloseTo(105.6);
    expect(priceExitReason(l, 105)).toBe('TRAILING_STOP');
  });
  it('keeps the breakeven stop off when the setting is 0', () => {
    const off = cfg({ STOP_LOSS_PERCENT: '3', TRAILING_ACTIVATION_PERCENT: '5' });
    expect(updateLevels(openLevels(100, off), 104, 100, off).levels.effectiveStop).toBeCloseTo(97);
  });

  const signal: DailySignal = { date: '2026-12-14', close: 100, emaFast: 99, emaSlow: 98, emaTrend: 90, indexClose: 100, indexEmaTrend: 90, crossUp: false, crossDown: false, trendValid: true, entrySignal: true };
  const ok = riskGate({ equity: 1, dayStartEquity: 1, monthPeakEquity: 1, emergencyStop: false, cfg: c });
  const base = { signal, previousSession: '2026-12-14', hasOpenPosition: false, sessionsSinceExit: Number.MAX_SAFE_INTEGER, etfPrice: 100, indexPrice: 100, risk: ok, cfg: c };
  it('blocks a buy after an opening gap over the limit, in either direction', () => {
    expect(entryBlockers({ ...base, etfOpen: 101.4, etfPrevClose: 100 })).toEqual([]);
    expect(entryBlockers({ ...base, etfOpen: 101.6, etfPrevClose: 100 }).join()).toMatch(/Opening gap 1.60%/);
    expect(entryBlockers({ ...base, etfOpen: 98.4, etfPrevClose: 100 }).join()).toMatch(/Opening gap -1.60%/);
  });
  it('blocks a buy when the bid/ask spread is too wide or missing, and skips the check without depth', () => {
    expect(entryBlockers({ ...base, depth: { bid: 12668, ask: 12670 } })).toEqual([]);
    expect(entryBlockers({ ...base, depth: { bid: 12600, ask: 12670 } }).join()).toMatch(/spread 0.554%/);
    expect(entryBlockers({ ...base, depth: {} }).join()).toMatch(/No usable bid\/ask/);
    expect(entryBlockers(base)).toEqual([]);
  });
  it('uses the instrument as its own trend filter when NIFTY_INSTRUMENT_KEY=SELF', () => {
    const self = cfg({ NIFTY_INSTRUMENT_KEY: 'SELF', EXCHANGE: 'MCX', SIGNAL_SOURCE: 'PROXY' });
    expect(self).toMatchObject({ indexSelf: true, exchange: 'MCX', signalSource: 'PROXY' });
    expect(entryBlockers({ ...base, cfg: self, indexPrice: 1 })).toEqual([]);
  });
  it('refuses live trading on MCX', () => {
    expect(() => cfg({ EXCHANGE: 'MCX', TRADING_MODE: 'LIVE' })).toThrow(ConfigError);
  });
});

describe('ADX filter and ATR stops (off by default)', () => {
  /** Bars with a fixed high-low range around each close. */
  const ranged = (closes: number[], range: number) => candles(closes).map(c => ({ ...c, open: c.close, high: c.close + range / 2, low: c.close - range / 2 }));

  it('is off unless configured', () => {
    const c = cfg();
    expect(c).toMatchObject({ adxMin: 0, adxPeriod: 14, atrPeriod: 14, atrStopMultiplier: 0, atrTrailingMultiplier: 0 });
    expect(stopConfig(c, 0.01)).toBe(c);
  });
  it('computes Wilder ATR and ADX without look-ahead', () => {
    const bars = ranged(Array.from({ length: 40 }, (_, i) => 100 + i), 2);
    const { atr, adx } = atrAdx(bars, 5);
    expect(atr.slice(0, 5).every(Number.isNaN)).toBe(true);
    expect(atr[5]).toBeCloseTo(2); // steady +1 a day with a 2-point range: true range is 2
    expect(adx.slice(0, 9).every(Number.isNaN)).toBe(true);
    expect(adx[9]).toBeCloseTo(100); // only up-moves: +DI 50, -DI 0
    const partial = atrAdx(bars.slice(0, 20), 5);
    expect(partial.atr[19]).toBeCloseTo(atr[19]);
    expect(partial.adx[19]).toBeCloseTo(adx[19]);
  });
  it('blocks the buy signal while ADX is below ADX_MIN', () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + i + (i % 2 ? 3 : -3)); // rising but choppy
    const env = { EMA_FAST: '2', EMA_SLOW: '4', EMA_TREND: '6', ENTRY_MODE: 'TREND', ADX_PERIOD: '5' };
    const bars = ranged(closes, 4);
    const free = signalSeries(bars, bars, cfg(env)).filter(s => s?.entrySignal).length;
    const strict = signalSeries(bars, bars, cfg({ ...env, ADX_MIN: '99' }));
    expect(free).toBeGreaterThan(0);
    expect(strict.filter(s => s?.entrySignal).length).toBe(0);
    const last = strict[strict.length - 1]!;
    expect(last.adx).toBeLessThan(99);
    const reasons = entryBlockers({ signal: last, previousSession: last.date, hasOpenPosition: false, sessionsSinceExit: 99, etfPrice: last.close, indexPrice: last.close, risk: riskGate({ equity: 1, dayStartEquity: 1, monthPeakEquity: 1, emergencyStop: false, cfg: cfg(env) }), cfg: cfg({ ...env, ADX_MIN: '99' }) });
    expect(reasons.join(' ')).toMatch(/ADX [\d.]+ < 99/);
  });
  it('places the initial stop and sizes the trade from ATR', () => {
    const c = cfg({ STOP_LOSS_PERCENT: '5', MAX_RISK_PER_TRADE_PERCENT: '1', MAX_POSITION_ALLOCATION_PERCENT: '100', ATR_STOP_MULTIPLIER: '3' });
    const atrCfg = stopConfig(c, 0.01);
    expect(atrCfg.stopLossPct).toBeCloseTo(0.03);
    expect(openLevels(100, atrCfg).initialStop).toBeCloseTo(97);
    const pct = sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: c }), atr = sizeEntry({ price: 100, cash: 100000, equity: 100000, cfg: atrCfg });
    expect(atr.quantity).toBeGreaterThan(pct.quantity); // tighter stop, same rupee risk
    expect(atr.plannedRisk).toBeLessThanOrEqual(1000);
    expect(stopConfig(c, Number.NaN)).toBe(c); // no ATR yet: the percentage stop applies
  });
  it('trails by ATR below the high and never lowers the stop', () => {
    const c = cfg({ STOP_LOSS_PERCENT: '5', TRAILING_ACTIVATION_PERCENT: '5', TRAILING_SL_PERCENT: '12', ATR_TRAILING_MULTIPLIER: '8' });
    let l = openLevels(100, c);
    l = updateLevels(l, 110, 100, stopConfig(c, undefined, 0.01)).levels;
    expect(l.effectiveStop).toBeCloseTo(110 * 0.92);
    l = updateLevels(l, 109, 100, stopConfig(c, undefined, 0.02)).levels; // wider ATR later: stop stays
    expect(l.effectiveStop).toBeCloseTo(110 * 0.92);
  });
});
