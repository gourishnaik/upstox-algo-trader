/**
 * Daily-bar backtester for the MA trend strategy.
 *
 * No look-ahead: the signal of day D uses candles up to D's close and is acted on at D+1.
 *  - Entries fill at D+1's open plus slippage, after re-checking the trend against that open.
 *  - EMA-cross-down and max-holding exits are decided at D's close and fill at D+1's open.
 *  - Stops and targets are checked on an assumed intraday path: open, then low before high on
 *    an up day (high before low on a down day), then close. A gap through a level fills at the
 *    open, not at the level. Fills get slippage; every order pays modelled charges.
 *  - The trailing high only updates as the path reaches it, so a stop never benefits from a
 *    high printed later in the same day.
 *  - EXCHANGE=MCX: a held futures position is rolled at the first session of each month (the
 *    contracts expire at month end): a sell and a buy at the open, each with slippage and charges.
 *  - With EXIT_ON_DAILY_LOSS_LIMIT / EXIT_ON_MONTHLY_DRAWDOWN_LIMIT, the price at which equity
 *    reaches the limit acts as one more stop for the day (fixed at the day's start).
 */
import { StrategyConfig } from '../config';
import { Candle, DailySignal, ExitReason, PositionLevels } from '../domain';
import { monthOf } from '../core/calendar';
import { estimateCharges } from '../core/charges';
import { candleDate, cleanEtfBars, entryBlockers, indicatorExitReason, LossLimitStop, lossLimitStop, openLevels, priceExitReason, riskGate, signalSeries, sizeEntry, stopConfig, updateLevels } from '../core/strategy-core';
import { computeMetrics, Metrics } from './metrics';

export interface BacktestTrade {
  signalDate: string;
  entryDate: string;
  exitDate: string;
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  initialStop: number;
  target?: number;
  highestPrice: number;
  finalStop: number;
  trailingActivated: boolean;
  exitReason: ExitReason;
  sessionsHeld: number;
  grossPnl: number;
  charges: number;
  netPnl: number;
  returnPct: number;
  plannedRisk: number;
  equityAtEntry: number;
  gapExit: boolean;
  /** Stop level in force when a stop-type exit happened (stop, trailing stop or loss limit). */
  stopLevelAtExit?: number;
}

export interface EquityPoint { date: string; equity: number; cash: number; inPosition: boolean; }
export interface BacktestOptions {
  initialCapital: number; from?: string; to?: string;
  /** Units per lot (MCX futures): positions are whole lots. Default 1. */
  lotSize?: number;
}
export interface BacktestResult { config: StrategyConfig; options: BacktestOptions; adjustedBars: number; rolls: number; rollCosts: number; trades: BacktestTrade[]; equity: EquityPoint[]; blockedEntries: { date: string; reasons: string[] }[]; metrics: Metrics; }

interface OpenPosition { entryAtrPct?: number; levels: PositionLevels; quantity: number; entryPrice: number; entryIndex: number; entryDate: string; signalDate: string; entryCharges: number; plannedRisk: number; equityAtEntry: number; }

export function runBacktest(rawEtf: Candle[], index: Candle[], cfg: StrategyConfig, options: BacktestOptions): BacktestResult {
  const { candles: etf, adjusted: adjustedBars } = cleanEtfBars(rawEtf, index, cfg.maxTrackingDeviationPct);
  const signals = signalSeries(etf, index, cfg);
  const indexByDate = new Map(index.map(c => [candleDate(c), c]));
  /** Stop distances for a held position on day i: ATR from the last completed candle (i - 1). */
  const levelCfg = (p: OpenPosition, i: number) => stopConfig(cfg, p.entryAtrPct, signals[i - 1]?.atrPct ?? p.entryAtrPct);
  const inRange = (date: string) => (!options.from || date >= options.from) && (!options.to || date <= options.to);

  let cash = options.initialCapital;
  let position: OpenPosition | undefined;
  let pendingExit: ExitReason | undefined;
  let lastExitIndex: number | undefined, lastExitDate: string | undefined, lastEntrySignalDate: string | undefined;
  let dayStartEquity = cash, monthPeakEquity = cash, month = '', rolls = 0, rollCosts = 0;
  const trades: BacktestTrade[] = [], equity: EquityPoint[] = [], blockedEntries: { date: string; reasons: string[] }[] = [];

  /** Loss-limit stop for the current day; recomputed at the day's start and after an entry. */
  let limit: LossLimitStop | undefined;
  const refreshLimit = () => { limit = position ? lossLimitStop({ cash, quantity: position.quantity, dayStartEquity, monthPeakEquity, cfg }) : undefined; };
  const stopLevel = (p: OpenPosition) => Math.max(p.levels.effectiveStop, limit?.price ?? Number.NEGATIVE_INFINITY);
  /** The higher level is reached first on a fall, so it names the exit. */
  const stopReason = (p: OpenPosition): ExitReason => (limit && limit.price > p.levels.effectiveStop ? limit.reason : priceExitReason(p.levels, p.levels.effectiveStop)!);

  const close = (i: number, rawPrice: number, reason: ExitReason, gapExit: boolean, stopLevelAtExit?: number) => {
    const p = position!;
    const fill = rawPrice * (1 - cfg.slippagePct);
    const charges = estimateCharges('SELL', fill, p.quantity, cfg.charges).total;
    cash += p.quantity * fill - charges;
    const grossPnl = p.quantity * (fill - p.entryPrice), totalCharges = p.entryCharges + charges, netPnl = grossPnl - totalCharges;
    trades.push({
      signalDate: p.signalDate, entryDate: p.entryDate, exitDate: candleDate(etf[i]), quantity: p.quantity, entryPrice: p.entryPrice, exitPrice: fill,
      initialStop: p.levels.initialStop, target: p.levels.target, highestPrice: p.levels.highestPrice, finalStop: p.levels.effectiveStop, trailingActivated: p.levels.trailingActive,
      exitReason: reason, sessionsHeld: i - p.entryIndex + 1, grossPnl, charges: totalCharges, netPnl, returnPct: netPnl / (p.quantity * p.entryPrice), plannedRisk: p.plannedRisk, equityAtEntry: p.equityAtEntry, gapExit, stopLevelAtExit,
    });
    position = undefined; pendingExit = undefined; lastExitIndex = i; lastExitDate = candleDate(etf[i]);
  };

  /** Walks one price vertex of the intraday path. Returns true if the position was closed. */
  const visit = (i: number, from: number, to: number, isOpenGap: boolean) => {
    const lcfg = levelCfg(position!, i);
    const p = position!;
    const level = stopLevel(p);
    if (isOpenGap) {
      // Overnight gap: a market order at the open fills at the open, beyond the level.
      if (to <= level) { close(i, to, stopReason(p), true, level); return true; }
      const reason = priceExitReason(p.levels, to);
      if (reason) { close(i, to, reason, true); return true; }
    } else if (to < from && to <= level) {
      close(i, Math.min(from, level), stopReason(p), false, level); return true;
    } else if (to > from && p.levels.target !== undefined && to >= p.levels.target) {
      close(i, Math.max(from, p.levels.target), 'PROFIT_TARGET', false); return true;
    }
    p.levels = updateLevels(p.levels, to, p.entryPrice, lcfg).levels;
    // A rise can lift the stop above the next low on the path; the next falling leg checks it.
    return false;
  };

  for (let i = 1; i < etf.length; i++) {
    const bar = etf[i], date = candleDate(bar);
    if (options.to && date > options.to) break;
    const tradable = inRange(date);
    const markToMarket = (price: number) => cash + (position ? position.quantity * price : 0);

    // Day and month roll: risk limits measure from the previous close.
    const prevEquity = equity.length ? equity[equity.length - 1].equity : cash;
    dayStartEquity = prevEquity;
    const newMonth = monthOf(date) !== month;
    if (newMonth) { month = monthOf(date); monthPeakEquity = prevEquity; }
    if (newMonth && position && cfg.exchange === 'MCX' && tradable) {
      const q = position.quantity, cost = 2 * q * bar.open * cfg.slippagePct + estimateCharges('SELL', bar.open, q, cfg.charges).total + estimateCharges('BUY', bar.open, q, cfg.charges).total;
      cash -= cost; position.entryCharges += cost; rolls++; rollCosts += cost;
    }

    let enteredToday = false;
    refreshLimit();
    // 1. Indicator exit decided at yesterday's close fills at today's open.
    if (position && pendingExit) {
      const level = stopLevel(position), gap = bar.open <= level;
      close(i, bar.open, gap ? stopReason(position) : pendingExit, gap, gap ? level : undefined);
    }

    // 2. Entry from yesterday's signal, executed at today's open if the trend still holds.
    const prevSignal = signals[i - 1];
    if (!position && tradable && prevSignal?.entrySignal) {
      const idx = indexByDate.get(date);
      const equityNow = markToMarket(bar.open);
      const gate = riskGate({ equity: equityNow, dayStartEquity, monthPeakEquity, emergencyStop: false, cfg });
      const reasons = entryBlockers({
        signal: prevSignal, previousSession: candleDate(etf[i - 1]), hasOpenPosition: false, lastExitDate,
        sessionsSinceExit: lastExitIndex === undefined ? Number.MAX_SAFE_INTEGER : i - lastExitIndex - 1, lastEntrySignalDate,
        etfPrice: bar.open, indexPrice: idx?.open ?? Number.NaN, risk: gate, cfg, etfOpen: bar.open, etfPrevClose: etf[i - 1].close,
      });
      if (!idx) reasons.push('No Nifty candle for this session');
      lastEntrySignalDate = prevSignal.date;
      const entryCfg = stopConfig(cfg, prevSignal.atrPct);
      const size = reasons.length ? undefined : sizeEntry({ price: bar.open, cash, equity: equityNow, cfg: entryCfg, lotSize: options.lotSize });
      if (size && size.quantity < 1) reasons.push(`Position size is zero${size.lotSize > 1 ? ` lots (lot ${size.lotSize})` : ''} (cash ${cash.toFixed(0)}, risk budget ${size.riskBudget.toFixed(0)})`);
      if (reasons.length) blockedEntries.push({ date, reasons });
      else if (size) {
        const fill = size.expectedFill, charges = estimateCharges('BUY', fill, size.quantity, cfg.charges).total;
        cash -= size.quantity * fill + charges;
        position = { entryAtrPct: prevSignal.atrPct, levels: openLevels(fill, entryCfg), quantity: size.quantity, entryPrice: fill, entryIndex: i, entryDate: date, signalDate: prevSignal.date, entryCharges: charges, plannedRisk: size.plannedRisk, equityAtEntry: equityNow };
        enteredToday = true;
        refreshLimit();
      }
    }

    // 3. Intraday path for stops, targets and the trailing high.
    if (position) {
      const path = bar.close >= bar.open ? [bar.low, bar.high, bar.close] : [bar.high, bar.low, bar.close];
      let prev = bar.open, closed = false;
      if (!enteredToday) closed = visit(i, bar.open, bar.open, true);
      else position.levels = updateLevels(position.levels, bar.open, position.entryPrice, levelCfg(position, i)).levels;
      for (const v of path) { if (closed) break; closed = visit(i, prev, v, false); prev = v; }
    }

    // 4. End of day: equity, then the indicator decision for tomorrow from today's completed candle.
    const eod = markToMarket(bar.close);
    monthPeakEquity = Math.max(monthPeakEquity, eod);
    if (tradable) equity.push({ date, equity: eod, cash, inPosition: !!position });
    if (position) pendingExit = indicatorExitReason(signals[i], i - position.entryIndex + 1, cfg);
  }

  // Close anything still open at the last close so metrics are fully realised.
  if (position && equity.length) {
    const lastIndex = etf.findIndex(c => candleDate(c) === equity[equity.length - 1].date);
    close(lastIndex, etf[lastIndex].close, 'END_OF_DATA', false);
    equity[equity.length - 1] = { ...equity[equity.length - 1], equity: cash, cash, inPosition: false };
  }

  const firstTradable = equity[0]?.date;
  const benchmark = etf.filter(c => firstTradable && candleDate(c) >= firstTradable && inRange(candleDate(c)));
  return { config: cfg, options, adjustedBars, rolls, rollCosts, trades, equity, blockedEntries, metrics: computeMetrics(options.initialCapital, equity, trades, benchmark) };
}

export type { DailySignal };
