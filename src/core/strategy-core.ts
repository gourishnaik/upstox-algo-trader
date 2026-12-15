/**
 * Pure decision logic of the conservative MA trend-following strategy.
 *
 * Both the backtester and the live/paper engine call these functions, so a backtest makes
 * exactly the decisions the live engine would. Nothing here does I/O or reads the clock.
 */
import { StrategyConfig } from '../config';
import { Candle, DailySignal, ExitReason, PositionLevels } from '../domain';
import { estimateCharges } from './charges';
import { atrAdx, ema } from './indicators';

export const candleDate = (c: Candle) => c.timestamp.slice(0, 10);

/**
 * Indicator snapshot for every ETF candle, aligned with the index by date. Each element uses
 * only candles up to and including its own date. Candles before the EMA warm-up, or without
 * an index candle on the same date, produce no signal.
 */
export function signalSeries(etf: Candle[], index: Candle[], cfg: StrategyConfig): (DailySignal | undefined)[] {
  const closes = etf.map(c => c.close);
  const fast = ema(closes, cfg.emaFast), slow = ema(closes, cfg.emaSlow), trend = ema(closes, cfg.emaTrend);
  const indexTrend = ema(index.map(c => c.close), cfg.emaTrend);
  const { atr } = atrAdx(etf, cfg.atrPeriod), { adx } = atrAdx(etf, cfg.adxPeriod);
  const indexByDate = new Map<string, { close: number; emaTrend: number }>();
  index.forEach((c, i) => indexByDate.set(candleDate(c), { close: c.close, emaTrend: indexTrend[i] }));
  return etf.map((c, i) => {
    const idx = indexByDate.get(candleDate(c));
    if (i === 0 || !idx || ![fast[i], slow[i], trend[i], fast[i - 1], slow[i - 1], idx.emaTrend].every(Number.isFinite)) return undefined;
    const crossUp = fast[i - 1] <= slow[i - 1] && fast[i] > slow[i];
    const crossDown = fast[i - 1] >= slow[i - 1] && fast[i] < slow[i];
    const aboveTrend = c.close > trend[i], indexAboveTrend = cfg.indexSelf ? aboveTrend : idx.close > idx.emaTrend;
    const adxOk = !(cfg.adxMin > 0) || adx[i] >= cfg.adxMin;
    return {
      date: candleDate(c), close: c.close, emaFast: fast[i], emaSlow: slow[i], emaTrend: trend[i],
      indexClose: idx.close, indexEmaTrend: idx.emaTrend, crossUp, crossDown, atrPct: atr[i] / c.close, adx: adx[i],
      trendValid: fast[i] > slow[i] && aboveTrend && indexAboveTrend,
      entrySignal: (cfg.entryMode === 'TREND' ? fast[i] > slow[i] : crossUp) && aboveTrend && indexAboveTrend && adxOk,
    };
  });
}

/**
 * How far the ETF's move from its previous close strays from Nifty's move, as a fraction.
 * NIFTYBEES tracks Nifty closely, so a large value means a bad print, not a real price.
 */
export function trackingDeviation(etfPrice: number, etfPrevClose: number, indexPrice: number, indexPrevClose: number) {
  if (![etfPrice, etfPrevClose, indexPrice, indexPrevClose].every(x => Number.isFinite(x) && x > 0)) return 0;
  return Math.abs((etfPrice / etfPrevClose - 1) - (indexPrice / indexPrevClose - 1));
}

/**
 * Historical ETF bars contain freak opening-auction prints. Each open/high/low further than
 * `tolerance` from the Nifty-implied price (Nifty's value scaled by that day's ETF/Nifty close
 * ratio) is replaced by the implied price. Closes are kept: signals use them as published.
 */
export function cleanEtfBars(etf: Candle[], index: Candle[], tolerance: number): { candles: Candle[]; adjusted: number } {
  const byDate = new Map(index.map(c => [candleDate(c), c]));
  let adjusted = 0;
  const candles = etf.map(c => {
    const idx = byDate.get(candleDate(c));
    if (!idx) return c;
    const ratio = c.close / idx.close;
    const fix = (value: number, implied: number) => (Math.abs(value / implied - 1) > tolerance ? implied : value);
    const open = fix(c.open, idx.open * ratio), high0 = fix(c.high, idx.high * ratio), low0 = fix(c.low, idx.low * ratio);
    const high = Math.max(high0, open, c.close), low = Math.min(low0, open, c.close);
    if (open !== c.open || high !== c.high || low !== c.low) adjusted++;
    return { ...c, open, high, low };
  });
  return { candles, adjusted };
}

/**
 * The config with ATR-based stop distances applied (ATR_STOP_MULTIPLIER / ATR_TRAILING_MULTIPLIER),
 * given ATR as a fraction of price. Without a usable ATR, or with both multipliers 0, it returns
 * `cfg` unchanged, so the percentage stops apply.
 */
export function stopConfig(cfg: StrategyConfig, atrPct?: number, trailingAtrPct = atrPct): StrategyConfig {
  const ok = (x?: number): x is number => Number.isFinite(x) && x! > 0;
  const initial = cfg.atrStopMultiplier > 0 && ok(atrPct), trailing = cfg.atrTrailingMultiplier > 0 && ok(trailingAtrPct);
  if (!initial && !trailing) return cfg;
  return {
    ...cfg,
    stopLossPct: initial ? Math.min(0.5, cfg.atrStopMultiplier * atrPct!) : cfg.stopLossPct,
    trailingDistancePct: trailing ? Math.min(0.5, cfg.atrTrailingMultiplier * trailingAtrPct!) : cfg.trailingDistancePct,
  };
}

/** Levels set immediately after a buy, from the actual average fill price. */
export function openLevels(fillPrice: number, cfg: StrategyConfig): PositionLevels {
  const initialStop = fillPrice * (1 - cfg.stopLossPct);
  return { initialStop, target: cfg.profitTargetEnabled ? fillPrice * (1 + cfg.profitTargetPct) : undefined, highestPrice: fillPrice, trailingActive: false, effectiveStop: initialStop };
}

export interface LevelUpdate { levels: PositionLevels; changed: boolean; activatedNow: boolean; stopRaisedBy: number; }

/**
 * Feeds one observed market price into the protective levels.
 * The highest price only rises; trailing activates once the high reaches the activation
 * threshold and then stays on; once the high reaches BREAKEVEN_ACTIVATION_PERCENT the stop is at
 * least the entry price. The effective stop is the max of its previous value, the initial stop,
 * the breakeven stop and the trailing stop, so it can never move down, widen or reset.
 */
export function updateLevels(current: PositionLevels, price: number, entryPrice: number, cfg: StrategyConfig): LevelUpdate {
  if (!(price > 0)) return { levels: current, changed: false, activatedNow: false, stopRaisedBy: 0 };
  const highestPrice = Math.max(current.highestPrice, price);
  const trailingActive = current.trailingActive || (cfg.trailingEnabled && highestPrice >= entryPrice * (1 + cfg.trailingActivationPct));
  const trailingStop = trailingActive ? highestPrice * (1 - cfg.trailingDistancePct) : Number.NEGATIVE_INFINITY;
  const breakevenStop = cfg.breakevenActivationPct > 0 && highestPrice >= entryPrice * (1 + cfg.breakevenActivationPct) ? entryPrice : Number.NEGATIVE_INFINITY;
  const effectiveStop = Math.max(current.effectiveStop, current.initialStop, trailingStop, breakevenStop);
  const levels = { ...current, highestPrice, trailingActive, effectiveStop };
  return {
    levels,
    changed: highestPrice !== current.highestPrice || trailingActive !== current.trailingActive || effectiveStop !== current.effectiveStop,
    activatedNow: trailingActive && !current.trailingActive,
    stopRaisedBy: effectiveStop - current.effectiveStop,
  };
}

/** Price-based exit check. Call after `updateLevels` with the same price. */
export function priceExitReason(levels: PositionLevels, price: number): ExitReason | undefined {
  if (!(price > 0)) return undefined;
  if (price <= levels.effectiveStop) return levels.effectiveStop <= levels.initialStop ? 'STOP_LOSS' : levels.trailingActive ? 'TRAILING_STOP' : 'BREAKEVEN_STOP';
  if (levels.target !== undefined && price >= levels.target) return 'PROFIT_TARGET';
  return undefined;
}

/**
 * Indicator-based exit from the last completed daily candle. `sessionsHeld` counts completed
 * sessions from the entry day through the signal's day, both included.
 */
export function indicatorExitReason(signal: DailySignal | undefined, sessionsHeld: number, cfg: StrategyConfig): ExitReason | undefined {
  if (signal?.crossDown) return 'EMA_CROSS_DOWN';
  if (sessionsHeld >= cfg.maxHoldingDays) return 'MAX_HOLDING_PERIOD';
  return undefined;
}

export interface SizingInput {
  price: number; cash: number; equity: number; cfg: StrategyConfig;
  /** Units per tradable lot (MCX futures). Quantities are whole lots. Default 1. */
  lotSize?: number;
}
export interface Sizing {
  /** Units, always a whole number of lots. */
  quantity: number;
  lotSize: number;
  expectedFill: number;
  byCash: number;
  byAllocation: number;
  byRisk: number;
  limitedBy: 'cash' | 'allocation' | 'risk' | 'none';
  plannedRisk: number;
  riskBudget: number;
  allocationBudget: number;
  estimatedBuyCharges: number;
  estimatedCost: number;
}

/**
 * Whole units to buy. The smallest of three limits wins:
 *  - cash:       cost incl. charges <= available cash after CASH_BUFFER_PERCENT
 *  - allocation: cost incl. charges <= MAX_POSITION_ALLOCATION_PERCENT of strategy equity
 *  - risk:       quantity x (fill - stop) <= MAX_RISK_PER_TRADE_PERCENT of strategy equity
 *                (plus round-trip charges when RISK_INCLUDES_COSTS=true)
 * No leverage: the cash limit never exceeds cash actually held. Each limit is rounded down to
 * whole lots, so a position never goes past a limit to reach a full lot.
 */
export function sizeEntry({ price, cash, equity, cfg, lotSize = 1 }: SizingInput): Sizing {
  const lot = Number.isFinite(lotSize) && lotSize >= 1 ? Math.floor(lotSize) : 1;
  const expectedFill = price * (1 + cfg.slippagePct);
  const riskBudget = Math.max(0, equity * cfg.maxRiskPerTradePct);
  const allocationBudget = Math.max(0, equity * cfg.maxAllocationPct);
  const cashBudget = Math.max(0, cash * (1 - cfg.cashBufferPct));
  const empty: Sizing = { quantity: 0, lotSize: lot, expectedFill, byCash: 0, byAllocation: 0, byRisk: 0, limitedBy: 'none', plannedRisk: 0, riskBudget, allocationBudget, estimatedBuyCharges: 0, estimatedCost: 0 };
  if (!(price > 0) || !(equity > 0) || !(cash > 0)) return empty;

  const buyCost = (q: number) => q * expectedFill + estimateCharges('BUY', expectedFill, q, cfg.charges).total;
  const stopFill = expectedFill * (1 - cfg.stopLossPct);
  const risk = (q: number) => q * (expectedFill - stopFill) + (cfg.riskIncludesCosts
    ? estimateCharges('BUY', expectedFill, q, cfg.charges).total + estimateCharges('SELL', stopFill, q, cfg.charges).total + q * stopFill * cfg.slippagePct
    : 0);
  /** Largest q with fn(q) <= budget; fn is increasing in q. */
  const largest = (fn: (q: number) => number, budget: number, perUnit: number) => {
    let q = Math.floor(budget / perUnit);
    while (q > 0 && fn(q) > budget) q--;
    return Math.max(0, Math.floor(q / lot) * lot);
  };
  const byCash = largest(buyCost, cashBudget, expectedFill);
  const byAllocation = largest(buyCost, allocationBudget, expectedFill);
  const byRisk = largest(risk, riskBudget, expectedFill - stopFill);
  const quantity = Math.min(byCash, byAllocation, byRisk);
  const limitedBy = quantity === byRisk ? 'risk' : quantity === byAllocation ? 'allocation' : 'cash';
  const estimatedBuyCharges = estimateCharges('BUY', expectedFill, quantity, cfg.charges).total;
  return { quantity, lotSize: lot, expectedFill, byCash, byAllocation, byRisk, limitedBy, plannedRisk: quantity * (expectedFill - stopFill), riskBudget, allocationBudget, estimatedBuyCharges, estimatedCost: quantity * expectedFill + estimatedBuyCharges };
}

export interface RiskInput { equity: number; dayStartEquity: number; monthPeakEquity: number; emergencyStop: boolean; emergencyReason?: string; cfg: StrategyConfig; }
export interface RiskGate { allowed: boolean; reasons: string[]; dailyLossPct: number; monthlyDrawdownPct: number; }

/** New purchases are blocked while any risk limit is breached. Exits are never blocked. */
export function riskGate({ equity, dayStartEquity, monthPeakEquity, emergencyStop, emergencyReason, cfg }: RiskInput): RiskGate {
  const dailyLossPct = dayStartEquity > 0 ? Math.max(0, (dayStartEquity - equity) / dayStartEquity) : 0;
  const monthlyDrawdownPct = monthPeakEquity > 0 ? Math.max(0, (monthPeakEquity - equity) / monthPeakEquity) : 0;
  const reasons: string[] = [];
  if (emergencyStop || cfg.emergencyStop) reasons.push(`Emergency stop active${emergencyReason ? `: ${emergencyReason}` : cfg.emergencyStop ? ' (EMERGENCY_STOP=true)' : ''}`);
  if (dailyLossPct >= cfg.maxDailyLossPct) reasons.push(`Daily loss ${(dailyLossPct * 100).toFixed(2)}% reached the ${(cfg.maxDailyLossPct * 100).toFixed(2)}% limit`);
  if (monthlyDrawdownPct >= cfg.maxMonthlyDrawdownPct) reasons.push(`Monthly drawdown ${(monthlyDrawdownPct * 100).toFixed(2)}% reached the ${(cfg.maxMonthlyDrawdownPct * 100).toFixed(2)}% limit`);
  return { allowed: reasons.length === 0, reasons, dailyLossPct, monthlyDrawdownPct };
}

export interface LossLimitInput { cash: number; quantity: number; dayStartEquity: number; monthPeakEquity: number; cfg: StrategyConfig; }
export interface LossLimitStop { price: number; reason: 'DAILY_LOSS_LIMIT' | 'MONTHLY_DRAWDOWN_LIMIT'; }

/**
 * Price of the held ETF at which equity (cash + quantity x price) reaches a loss limit that is
 * configured to close the position (EXIT_ON_DAILY_LOSS_LIMIT / EXIT_ON_MONTHLY_DRAWDOWN_LIMIT).
 * The higher of the two applies. Undefined when neither limit exits or nothing is held.
 */
export function lossLimitStop({ cash, quantity, dayStartEquity, monthPeakEquity, cfg }: LossLimitInput): LossLimitStop | undefined {
  if (!(quantity > 0)) return undefined;
  const levels: LossLimitStop[] = [];
  if (cfg.exitOnDailyLossLimit && dayStartEquity > 0) levels.push({ price: (dayStartEquity * (1 - cfg.maxDailyLossPct) - cash) / quantity, reason: 'DAILY_LOSS_LIMIT' });
  if (cfg.exitOnMonthlyDrawdownLimit && monthPeakEquity > 0) levels.push({ price: (monthPeakEquity * (1 - cfg.maxMonthlyDrawdownPct) - cash) / quantity, reason: 'MONTHLY_DRAWDOWN_LIMIT' });
  const best = levels.filter(l => l.price > 0).sort((a, b) => b.price - a.price)[0];
  return best;
}

/** Trigger price of the broker-side backstop stop: below the engine stop by the buffer, rounded down to the tick. */
export function brokerStopTrigger(effectiveStop: number, cfg: StrategyConfig) {
  const raw = effectiveStop * (1 - cfg.brokerStopBufferPct);
  return +(Math.floor(raw / cfg.brokerStopTick + 1e-9) * cfg.brokerStopTick).toFixed(2);
}

export interface EntryInput {
  /** Signal of the last completed session. */
  signal: DailySignal | undefined;
  /** The session before today: the signal must come from it (next-session execution). */
  previousSession: string;
  hasOpenPosition: boolean;
  lastExitDate?: string;
  /** Completed trading sessions strictly between the last exit and today. */
  sessionsSinceExit: number;
  lastEntrySignalDate?: string;
  /** Current prices at execution time, to confirm the trend still holds. */
  etfPrice: number;
  indexPrice: number;
  /** Today's open and the previous close, for MAX_ENTRY_GAP_PERCENT. Skipped when either is missing. */
  etfOpen?: number;
  etfPrevClose?: number;
  /** Best bid/ask for MAX_BID_ASK_SPREAD_PERCENT. Omit (backtest) to skip; pass with missing prices to block. */
  depth?: { bid?: number; ask?: number };
  risk: RiskGate;
  cfg: StrategyConfig;
}

/** All reasons blocking a purchase now; empty means buy. */
export function entryBlockers(i: EntryInput): string[] {
  const reasons: string[] = [];
  const s = i.signal;
  if (i.hasOpenPosition) reasons.push('A position is already open (one position at a time)');
  if (!s) reasons.push('No indicator signal available');
  else {
    if (s.date < i.previousSession) reasons.push(`Latest completed candle is ${s.date}, expected ${i.previousSession} (stale data or no signal for this session)`);
    if (!s.entrySignal) reasons.push(`No buy signal on ${s.date}: EMA${i.cfg.emaFast} ${i.cfg.entryMode === 'TREND' ? (s.emaFast > s.emaSlow ? 'is' : 'is not') : s.crossUp ? 'crossed' : 'did not cross'} above EMA${i.cfg.emaSlow}; close ${s.close > s.emaTrend ? '>' : '<='} EMA${i.cfg.emaTrend}${i.cfg.indexSelf ? '' : `; Nifty ${s.indexClose > s.indexEmaTrend ? '>' : '<='} EMA${i.cfg.emaTrend}`}${i.cfg.adxMin > 0 ? `; ADX ${Number.isFinite(s.adx) ? s.adx!.toFixed(1) : 'n/a'} ${(s.adx ?? Number.NaN) >= i.cfg.adxMin ? '>=' : '<'} ${i.cfg.adxMin}` : ''}`);
    if (s.date === i.lastEntrySignalDate) reasons.push(`The ${s.date} signal was already used`);
    if (i.lastExitDate && s.date <= i.lastExitDate) reasons.push(`Signal ${s.date} is not newer than the last exit ${i.lastExitDate}; a fresh signal is required`);
    if (s.entrySignal) {
      if (!(s.emaFast > s.emaSlow)) reasons.push('Trend no longer valid: EMA fast is not above EMA slow');
      if (!(i.etfPrice > s.emaTrend)) reasons.push(`Trend no longer valid: price ${i.etfPrice.toFixed(2)} is not above EMA${i.cfg.emaTrend} ${s.emaTrend.toFixed(2)}`);
      if (!i.cfg.indexSelf && !(i.indexPrice > s.indexEmaTrend)) reasons.push(`Trend no longer valid: Nifty ${i.indexPrice.toFixed(2)} is not above its EMA${i.cfg.emaTrend} ${s.indexEmaTrend.toFixed(2)}`);
    }
  }
  if (i.cfg.maxEntryGapPct > 0 && (i.etfOpen ?? 0) > 0 && (i.etfPrevClose ?? 0) > 0) {
    const gap = i.etfOpen! / i.etfPrevClose! - 1;
    if (Math.abs(gap) > i.cfg.maxEntryGapPct) reasons.push(`Opening gap ${(gap * 100).toFixed(2)}% from the previous close ${i.etfPrevClose!.toFixed(2)} exceeds ${(i.cfg.maxEntryGapPct * 100).toFixed(2)}%`);
  }
  if (i.cfg.maxBidAskSpreadPct > 0 && i.depth) {
    const { bid, ask } = i.depth;
    if (!(bid && ask && bid > 0 && ask >= bid)) reasons.push('No usable bid/ask to check the spread');
    else {
      const spread = (ask - bid) / ((ask + bid) / 2);
      if (spread > i.cfg.maxBidAskSpreadPct) reasons.push(`Bid/ask spread ${(spread * 100).toFixed(3)}% (${bid}/${ask}) exceeds ${(i.cfg.maxBidAskSpreadPct * 100).toFixed(2)}%`);
    }
  }
  if (i.lastExitDate && i.sessionsSinceExit < i.cfg.reentryCooldownDays) reasons.push(`Re-entry cooldown: ${i.sessionsSinceExit}/${i.cfg.reentryCooldownDays} trading days since the exit on ${i.lastExitDate}`);
  reasons.push(...i.risk.reasons);
  return reasons;
}
