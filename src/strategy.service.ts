import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { loadConfig, STRATEGY_ID } from './config';
import { istDate, istTime, previousTradingDay, tradingDaysBetween, tradingDaysInclusive } from './core/calendar';
import { entryBlockers, indicatorExitReason, openLevels, priceExitReason, sizeEntry, updateLevels } from './core/strategy-core';
import { ExitReason, OrderRecord, Position } from './domain';
import { DuplicateOrderError, ExecutionService, isFinal } from './execution.service';
import { MarketDataService, MarketQuote } from './market-data.service';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { UpstoxService } from './upstox.service';

const f2 = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? '-' : x.toFixed(2));
const MAX_ENTRY_ATTEMPTS = 3;

@Injectable()
export class StrategyService {
  /** Throttles repeated log lines: key -> last message. */
  private lastLogged = new Map<string, string>();
  private lastStopLog = 0;
  constructor(private store: StoreService, private upstox: UpstoxService, private marketData: MarketDataService, private risk: RiskService, private execution: ExecutionService) {}

  private logOnce(key: string, level: 'INFO' | 'WARN' | 'ERROR', category: string, message: string, data?: unknown) {
    if (this.lastLogged.get(key) === message) return;
    this.lastLogged.set(key, message);
    this.store.log(level, category, message, data);
  }

  position() { return this.risk.openPosition(); }

  /**
   * One market-hours cycle: price exits on every tick, indicator exits once the configured time
   * has passed, and entries only inside the buy window.
   */
  async onTick(now = new Date()) {
    const cfg = loadConfig(), time = istTime(now);
    let quote: MarketQuote;
    try { quote = await this.marketData.quote(); }
    catch (error) { this.logOnce('quote', 'ERROR', 'market-data', `Quote unavailable: ${(error as Error).message}; exits and entries wait for the next tick`); return; }
    this.lastLogged.delete('quote');
    if (quote.stale) this.logOnce('stale', 'WARN', 'market-data', `${cfg.symbol} quote is stale (last trade ${quote.ageSeconds.toFixed(0)}s ago, limit ${cfg.maxQuoteAgeSeconds}s): entries blocked`);
    else this.lastLogged.delete('stale');

    const position = this.position();
    if (position && !quote.suspect) await this.monitorPosition(position, quote.etf.price, now);
    this.risk.track(now);

    if (this.position() && time >= cfg.indicatorExitTime) await this.checkIndicatorExit(now);
    if (!this.position() && time >= cfg.buyWindowStart && time < cfg.buyWindowEnd) await this.tryEntry(now, quote);
  }

  /** Updates highest price / trailing stop, persists them, and exits on stop or target. */
  async monitorPosition(position: Position, price: number, now = new Date()) {
    const cfg = loadConfig();
    const update = updateLevels(position, price, position.entryPrice, cfg);
    this.store.updateBook(b => {
      const p = b.positions.find(x => x.id === position.id)!;
      Object.assign(p, update.levels, { lastPrice: price, lastPriceAt: now.toISOString() });
    });
    const p = this.position()!;
    if (update.activatedNow) this.store.log('TRADE', 'trailing', `Trailing stop ACTIVATED: high ${f2(p.highestPrice)} is ${f2((p.highestPrice / p.entryPrice - 1) * 100)}% above entry ${f2(p.entryPrice)}; stop raised to ${f2(p.effectiveStop)}`, { highestPrice: p.highestPrice, effectiveStop: p.effectiveStop });
    else if (update.stopRaisedBy > 0 && Date.now() - this.lastStopLog > 60000) {
      this.lastStopLog = Date.now();
      this.store.log('INFO', 'trailing', `Stop raised to ${f2(p.effectiveStop)} (new high ${f2(p.highestPrice)})`);
    }
    const reason = priceExitReason(p, price);
    if (reason) {
      this.store.log('TRADE', 'exit', `${reason} triggered at ${f2(price)} (stop ${f2(p.effectiveStop)}, target ${f2(p.target)}, high ${f2(p.highestPrice)})`);
      await this.exit(reason, price, now);
    }
  }

  /** EMA cross-down or holding-period exit, from the last completed daily candle. */
  async checkIndicatorExit(now = new Date()) {
    const p = this.position();
    if (!p) return;
    const cfg = loadConfig(), date = istDate(now), holidays = this.marketData.holidays();
    const signal = this.store.get().signal;
    if (!this.marketData.signalFresh(date)) { this.logOnce('ind-exit-stale', 'WARN', 'exit', `Indicator exit check skipped: daily signal is stale (${signal?.date ?? 'none'})`); return; }
    const sessionsHeld = tradingDaysInclusive(p.entryDate, signal!.date, holidays);
    const reason = indicatorExitReason(signal!.date >= p.entryDate ? signal : undefined, sessionsHeld, cfg);
    if (!reason) return;
    const price = p.lastPrice || p.entryPrice;
    this.logOnce(`ind-exit-${p.id}-${date}`, 'INFO', 'exit', `${reason}: ${reason === 'EMA_CROSS_DOWN' ? `EMA${cfg.emaFast} crossed below EMA${cfg.emaSlow} on ${signal!.date}` : `held ${sessionsHeld} sessions (max ${cfg.maxHoldingDays})`}`);
    await this.exit(reason, price, now);
  }

  /** Sells the whole open position at market. Retried on later ticks until flat. */
  async exit(reason: ExitReason, refPrice: number, now = new Date()) {
    const p = this.position();
    if (!p) return;
    const cfg = loadConfig(), date = istDate(now), key = `${p.id}:${date}`;
    const attempts = this.store.book().exitAttempts[key] || 0;
    if (this.execution.activeOrders().some(o => o.side === 'SELL')) { this.logOnce(`exit-working-${p.id}`, 'INFO', 'exit', 'Exit order already working; waiting for it to finish'); return; }
    if (attempts >= cfg.maxExitAttemptsPerDay) {
      this.logOnce(`exit-cap-${key}`, 'ERROR', 'exit', `Exit for ${reason} has failed ${attempts} times today (MAX_EXIT_ATTEMPTS_PER_DAY); manual action required: sell ${p.quantity} ${p.symbol} at the broker`);
      return;
    }
    this.store.updateBook(b => { b.exitAttempts[key] = attempts + 1; });
    try {
      const order = await this.execution.execute({ side: 'SELL', quantity: p.quantity, refPrice, reason, tag: this.execution.newTag('SELL', date, attempts + 1), positionId: p.id }, p.instrumentKey, p.symbol);
      this.applyFill(order, now);
      if (this.position()) this.store.log('WARN', 'exit', `Exit only partly filled; ${this.position()!.quantity} ${p.symbol} remain and will be retried`);
    } catch (error) {
      if (error instanceof DuplicateOrderError) { this.logOnce(`exit-dup-${p.id}`, 'WARN', 'exit', error.message); return; }
      this.store.log('ERROR', 'exit', `Exit order failed (${reason}, attempt ${attempts + 1}/${cfg.maxExitAttemptsPerDay}): ${(error as Error).message}`);
    }
  }

  /** Reasons a buy is blocked right now; empty means a buy may go ahead. */
  entryBlockers(now: Date, etfPrice: number, indexPrice: number) {
    const cfg = loadConfig(), date = istDate(now), holidays = this.marketData.holidays();
    const p = this.store.book().portfolio;
    const reasons = entryBlockers({
      signal: this.store.get().signal, previousSession: previousTradingDay(date, holidays), hasOpenPosition: !!this.position(),
      lastExitDate: p.lastExitDate, sessionsSinceExit: p.lastExitDate ? tradingDaysBetween(p.lastExitDate, date, holidays) : Number.MAX_SAFE_INTEGER,
      lastEntrySignalDate: p.lastEntrySignalDate, etfPrice, indexPrice, risk: this.risk.gate(), cfg,
    });
    if (this.execution.activeOrders().length) reasons.push('An order is still working');
    return reasons;
  }

  async tryEntry(now: Date, quote: MarketQuote) {
    const cfg = loadConfig(), date = istDate(now);
    const reasons = this.entryBlockers(now, quote.etf.price, quote.index.price);
    if (quote.stale) reasons.push('Market data is stale');
    if (quote.suspect) reasons.push('ETF price failed the Nifty tracking check');
    const signalDate = this.store.get().signal?.date || '';
    const attempts = this.store.book().entryAttempts[signalDate] || 0;
    if (attempts >= MAX_ENTRY_ATTEMPTS) reasons.push(`Entry already attempted ${attempts} times for the ${signalDate} signal`);
    if (reasons.length) {
      // Logged once per day (and again only if the reasons change); a missed real signal is a WARN.
      const signal = this.store.get().signal;
      this.logOnce('entry', signal?.entrySignal ? 'WARN' : 'INFO', 'entry', `No buy today: ${reasons.join(' · ')}`);
      return;
    }

    const book = this.store.book(), equity = this.risk.equity();
    let cash = book.portfolio.cash;
    if (cfg.mode === 'LIVE') {
      try {
        const brokerCash = await this.upstox.brokerCash();
        if (brokerCash < cash) this.store.log('WARN', 'entry', `Broker cash ${f2(brokerCash)} is below strategy cash ${f2(cash)}; sizing on broker cash`);
        cash = Math.min(cash, brokerCash);
      } catch (error) { this.logOnce(`funds-${date}`, 'ERROR', 'entry', `Cannot read broker funds (${(error as Error).message}); entry postponed`); return; }
    }
    const size = sizeEntry({ price: quote.etf.price, cash, equity, cfg });
    const sizing = { price: quote.etf.price, cash, equity, byCash: size.byCash, byAllocation: size.byAllocation, byRisk: size.byRisk, limitedBy: size.limitedBy, plannedRisk: +size.plannedRisk.toFixed(2), riskBudget: +size.riskBudget.toFixed(2), allocationBudget: +size.allocationBudget.toFixed(2), estimatedCost: +size.estimatedCost.toFixed(2) };
    if (size.quantity < 1) {
      this.store.updateBook(b => { b.portfolio.lastEntrySignalDate = signalDate; });
      this.store.log('WARN', 'entry', `Buy signal ${signalDate} skipped: position size is 0 units (insufficient funds or risk budget)`, sizing);
      return;
    }
    // The signal is marked used before the order goes out, so a crash cannot buy twice.
    this.store.updateBook(b => { b.portfolio.lastEntrySignalDate = signalDate; b.entryAttempts[signalDate] = attempts + 1; });
    this.store.log('TRADE', 'entry', `BUY ${size.quantity} ${cfg.symbol} on the ${signalDate} signal (limited by ${size.limitedBy}; planned risk ${f2(size.plannedRisk)} of ${f2(size.riskBudget)} budget)`, sizing);
    try {
      const order = await this.execution.execute({ side: 'BUY', quantity: size.quantity, refPrice: quote.etf.price, reason: 'ENTRY_EMA_CROSS_UP', tag: this.execution.newTag('BUY', date, attempts + 1) }, this.marketData.etfKey(), cfg.symbol);
      this.applyFill(order, now, { signalDate, plannedRisk: size.plannedRisk });
    } catch (error) {
      const message = (error as Error).message;
      const order = this.store.book().orders.find(o => o.tag === this.execution.newTag('BUY', date, attempts + 1));
      // Only a request that never reached the broker may be retried inside the window.
      if (order?.status === 'FAILED' && !order.brokerOrderId) this.store.updateBook(b => { delete b.portfolio.lastEntrySignalDate; });
      this.store.log('ERROR', 'entry', `Buy failed: ${message}${order?.status === 'FAILED' && !order.brokerOrderId ? ' (not sent; will retry in the window)' : ' (no retry for this signal)'}`);
    }
  }

  /**
   * Books the unbooked filled part of an order into positions and cash. Safe to call more than
   * once per order: `bookedQuantity` makes it idempotent.
   */
  applyFill(order: OrderRecord, now = new Date(), entry?: { signalDate: string; plannedRisk: number }) {
    const cfg = loadConfig();
    const { quantity, price, charges, order: o } = this.execution.takeUnbooked(order.id);
    if (quantity <= 0) {
      if (isFinal(o) && (o.filledQuantity || 0) === 0) this.store.log('WARN', 'order', `${o.tag} ended ${o.status} with nothing filled${o.statusMessage ? `: ${o.statusMessage}` : ''}`);
      return;
    }
    const date = istDate(now);
    if (o.side === 'BUY') {
      this.store.updateBook(b => {
        let p = b.positions.find(x => x.status === 'OPEN' && x.strategy === STRATEGY_ID);
        if (!p) {
          p = { id: randomUUID(), strategy: STRATEGY_ID, symbol: o.symbol, instrumentKey: o.instrumentKey, status: 'OPEN', quantity: 0, entryQuantity: 0, entryPrice: price, entryDate: date, entryTime: now.toISOString(), signalDate: entry?.signalDate || b.portfolio.lastEntrySignalDate || '', entryCharges: 0, plannedRisk: entry?.plannedRisk || 0, ...openLevels(price, cfg) };
          b.positions.unshift(p);
        }
        const totalQty = p.quantity + quantity;
        p.entryPrice = (p.entryPrice * p.quantity + price * quantity) / totalQty;
        p.quantity = totalQty;
        p.entryQuantity += quantity;
        p.entryCharges += charges;
        // Levels always follow the actual average fill. The stop may only rise.
        const fresh = openLevels(p.entryPrice, cfg);
        p.initialStop = fresh.initialStop;
        p.target = fresh.target;
        p.highestPrice = Math.max(p.highestPrice, p.entryPrice);
        p.effectiveStop = p.trailingActive ? Math.max(p.effectiveStop, fresh.initialStop) : fresh.initialStop;
        o.positionId = p.id;
        const stored = b.orders.find(x => x.id === o.id);
        if (stored) stored.positionId = p.id;
        b.portfolio.cash -= price * quantity + charges;
        b.portfolio.totalCharges += charges;
      });
      const p = this.position()!;
      this.store.log('TRADE', 'entry', `BOUGHT ${quantity} ${o.symbol} at ${f2(price)} (charges ${f2(charges)}). Position ${p.quantity} @ ${f2(p.entryPrice)}; stop ${f2(p.initialStop)} (-${f2(cfg.stopLossPct * 100)}%), target ${f2(p.target)} (+${f2(cfg.profitTargetPct * 100)}%), trailing ${cfg.trailingEnabled ? `from ${f2(p.entryPrice * (1 + cfg.trailingActivationPct))}` : 'off'}`, { positionId: p.id, quantity: p.quantity, entryPrice: p.entryPrice, initialStop: p.initialStop, target: p.target, cash: this.store.book().portfolio.cash });
      return;
    }

    // SELL
    let closed: Position | undefined;
    this.store.updateBook(b => {
      const p = b.positions.find(x => x.id === o.positionId) || b.positions.find(x => x.status === 'OPEN' && x.strategy === STRATEGY_ID);
      if (!p) return;
      const sold = Math.min(quantity, p.quantity);
      p.quantity -= sold;
      p.soldQuantity = (p.soldQuantity || 0) + sold;
      p.soldProceeds = (p.soldProceeds || 0) + sold * price - charges;
      p.exitCharges = (p.exitCharges || 0) + charges;
      b.portfolio.cash += sold * price - charges;
      b.portfolio.totalCharges += charges;
      if (p.quantity <= 0) {
        p.status = 'CLOSED';
        p.exitDate = date;
        p.exitTime = now.toISOString();
        p.exitReason = (o.reason as ExitReason) || 'MANUAL_EXIT';
        p.exitPrice = (p.soldProceeds + p.exitCharges) / p.soldQuantity;
        p.realizedPnl = p.soldProceeds - (p.entryQuantity * p.entryPrice + p.entryCharges);
        b.portfolio.realizedPnl += p.realizedPnl;
        b.portfolio.lastExitDate = date;
        b.portfolio.consecutiveLosses = p.realizedPnl > 0 ? 0 : b.portfolio.consecutiveLosses + 1;
        closed = { ...p };
      }
    });
    if (closed) {
      const c = closed as Position;
      this.store.log('TRADE', 'exit', `SOLD ${c.soldQuantity} ${c.symbol}, ${c.exitReason}: avg exit ${f2(c.exitPrice)} vs entry ${f2(c.entryPrice)}; net P&L ${f2(c.realizedPnl)} after ${f2(c.entryCharges + (c.exitCharges || 0))} charges. Cash ${f2(this.store.book().portfolio.cash)}. Re-entry needs a fresh signal and ${cfg.reentryCooldownDays} trading days.`, { positionId: c.id, realizedPnl: c.realizedPnl, exitReason: c.exitReason, highestPrice: c.highestPrice, effectiveStop: c.effectiveStop, trailingActive: c.trailingActive });
    } else this.store.log('TRADE', 'exit', `Sold ${quantity} ${o.symbol} at ${f2(price)} (partial)`);
  }

  /** Operator action: sell the whole position now, outside the strategy rules. */
  async manualExit() {
    const p = this.position();
    if (!p) throw new Error('No open position');
    const quote = await this.marketData.quote();
    this.store.log('WARN', 'exit', `Manual exit requested by operator at ~${f2(quote.etf.price)}`);
    await this.exit('MANUAL_EXIT', quote.etf.price);
    return this.position() ? { status: 'pending', remaining: this.position()!.quantity } : { status: 'closed' };
  }
}
