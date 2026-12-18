import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { BrokerStopService } from './broker-stop.service';
import { loadConfig, ORDER_TAG_PREFIX, STRATEGY_ID } from './config';
import { addDays, istDate, istTime, previousTradingDay, tradingDaysBetween, tradingDaysInclusive } from './core/calendar';
import { entryBlockers, indicatorExitReason, lossLimitStop, openLevels, priceExitReason, sizeEntry, stopConfig, updateLevels } from './core/strategy-core';
import { estimateCharges } from './core/charges';
import { ExitReason, OrderRecord, Position, QuoteSnapshot } from './domain';
import { DuplicateOrderError, ExecutionService, isFinal } from './execution.service';
import { MarketDataService, MarketQuote } from './market-data.service';
import { MA_TREND, strategyActive } from './momentum/momentum.config';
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
  /** Last time a usable (fresh, sane) price was seen; the start time until then. */
  private lastGoodQuoteAt = Date.now();
  private blindAlerted = false;
  constructor(private store: StoreService, private upstox: UpstoxService, private marketData: MarketDataService, private risk: RiskService, private execution: ExecutionService, private brokerStop: BrokerStopService) {}

  private logOnce(key: string, level: 'INFO' | 'WARN' | 'ERROR', category: string, message: string, data?: unknown) {
    if (this.lastLogged.get(key) === message) return;
    this.lastLogged.set(key, message);
    this.store.log(level, category, message, data);
  }

  position() { return this.risk.openPosition(); }

  /** Monitoring health for the dashboard: how long the engine has gone without a usable price. */
  health(now = Date.now()) {
    const blindSeconds = Math.max(0, (now - this.lastGoodQuoteAt) / 1000);
    return { lastGoodQuoteAt: new Date(this.lastGoodQuoteAt).toISOString(), blindSeconds, alert: this.blindAlerted, brokerStopEnabled: this.brokerStop.enabled() };
  }

  /** What still protects the position while the engine cannot see prices. */
  protectionText() {
    const p = this.position(), bs = p?.brokerStop;
    if (bs?.status === 'ACTIVE') return `Broker stop GTT ${bs.gttId} at ${f2(bs.triggerPrice)} is resting at Upstox.`;
    if (!this.brokerStop.enabled()) return loadConfig().mode === 'LIVE' ? 'BROKER_STOP_ENABLED=false: nothing protects the position at the broker. Check it in the Upstox app.' : 'Paper mode: no broker-side stop.';
    return `No broker stop is active${bs?.lastError ? ` (${bs.lastError})` : ''}: nothing protects the position at the broker. Check it in the Upstox app.`;
  }

  /** Called when no usable price arrived this tick. Alerts once the gap passes DATA_OUTAGE_ALERT_SECONDS. */
  noteBlind(why: string, now = new Date()) {
    const p = this.position(), cfg = loadConfig();
    if (!p || this.blindAlerted) return;
    const seconds = (now.getTime() - this.lastGoodQuoteAt) / 1000;
    if (seconds < cfg.dataOutageAlertSeconds) return;
    this.blindAlerted = true;
    this.store.log('ERROR', 'monitoring', `No usable ${cfg.symbol} price for ${seconds.toFixed(0)}s (${why}) while holding ${p.quantity} units: the engine cannot check its stop at ${f2(p.effectiveStop)}. ${this.protectionText()}`);
  }
  private noteSeen(now: Date) {
    if (this.blindAlerted) this.store.log('INFO', 'monitoring', `Price feed recovered after ${((now.getTime() - this.lastGoodQuoteAt) / 1000).toFixed(0)}s; stop monitoring resumed`);
    this.blindAlerted = false;
    this.lastGoodQuoteAt = now.getTime();
  }

  /**
   * One market-hours cycle: price exits on every tick, indicator exits once the configured time
   * has passed, and entries only inside the buy window.
   */
  async onTick(now = new Date()) {
    const cfg = loadConfig(), time = istTime(now);
    let quote: MarketQuote;
    try { quote = await this.marketData.quote(); }
    catch (error) {
      this.logOnce('quote', 'ERROR', 'market-data', `Quote unavailable: ${(error as Error).message}; exits and entries wait for the next tick`);
      this.noteBlind((error as Error).message, now);
      return;
    }
    this.lastLogged.delete('quote');
    if (quote.stale || quote.suspect) this.noteBlind(quote.stale ? `last trade ${quote.ageSeconds.toFixed(0)}s old` : 'price failed the Nifty tracking check', now);
    else this.noteSeen(now);
    if (quote.stale) this.logOnce('stale', 'WARN', 'market-data', `${cfg.symbol} quote is stale (last trade ${quote.ageSeconds.toFixed(0)}s ago, limit ${cfg.maxQuoteAgeSeconds}s): entries blocked`);
    else this.lastLogged.delete('stale');

    // Roll the day/month references first, so a loss-limit exit measures from today's start.
    this.risk.track(now);
    const held = this.position();
    if (held && cfg.exchange === 'MCX' && held.instrumentKey !== this.marketData.etfKey()) await this.rollPosition(held, quote, now);
    const position = this.position();
    if (position && cfg.exchange === 'MCX' && position.instrumentKey !== this.marketData.etfKey()) await this.guardUnrolled(position, now);
    else if (position && !quote.suspect && position.instrumentKey === this.marketData.etfKey()) await this.monitorPosition(position, quote.etf.price, now);
    this.risk.track(now);

    if (this.position() && time >= cfg.indicatorExitTime) await this.checkIndicatorExit(now);
    if (!this.position() && time >= cfg.buyWindowStart && time < cfg.buyWindowEnd) await this.tryEntry(now, quote);
  }

  /** Updates highest price / trailing stop, persists them, and exits on stop or target. */
  async monitorPosition(position: Position, price: number, now = new Date()) {
    const cfg = loadConfig();
    // ATR trailing distance from the latest completed candle; the entry ATR if no signal is loaded.
    const update = updateLevels(position, price, position.entryPrice, stopConfig(cfg, position.entryAtrPct, this.store.get().signal?.atrPct ?? position.entryAtrPct));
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
    const portfolio = this.store.book().portfolio;
    const limit = lossLimitStop({ cash: portfolio.cash, quantity: p.quantity, dayStartEquity: portfolio.dayStartEquity, monthPeakEquity: portfolio.monthPeakEquity, cfg });
    const reason = priceExitReason(p, price) ?? (limit && price <= limit.price ? limit.reason : undefined);
    if (reason) {
      this.store.log('TRADE', 'exit', `${reason} triggered at ${f2(price)} (stop ${f2(p.effectiveStop)}${limit ? `, loss-limit level ${f2(limit.price)}` : ''}, target ${f2(p.target)}, high ${f2(p.highestPrice)})`);
      await this.exit(reason, price, now);
      return;
    }
    await this.brokerStop.sync(p, now);
  }

  /**
   * Books a sell the broker made for this position without the engine: the GTT stop firing.
   * Matched by the GTT's order id when Upstox reports it, otherwise by an untagged SELL of the
   * same instrument and quantity. Other untagged sells (manual sales) are left to the holdings
   * reconciliation. Returns true if something was booked.
   */
  async bookBrokerStopSell(): Promise<boolean> {
    const p = this.position(), bs = p?.brokerStop;
    if (!p || !bs?.gttId || loadConfig().mode !== 'LIVE') return false;
    const [orders, details] = await Promise.all([this.upstox.orders(), this.upstox.gttDetails(bs.gttId).catch(() => undefined)]);
    const known = new Set(this.store.book().orders.map(o => o.brokerOrderId).filter(Boolean));
    const gttOrderId = details?.rules?.find((r: any) => r?.order_id)?.order_id;
    const match = orders.find(o => !known.has(String(o.order_id)) && (gttOrderId
      ? String(o.order_id) === String(gttOrderId)
      : o.instrument_token === p.instrumentKey && String(o.transaction_type).toUpperCase() === 'SELL' && !String(o.tag || '').startsWith(ORDER_TAG_PREFIX) && Number(o.quantity) === bs.quantity && !['rejected', 'cancelled'].includes(String(o.status).toLowerCase())));
    if (!match) return false;
    this.brokerStop.markTriggered(p.id);
    this.store.log('TRADE', 'broker-stop', `Broker stop GTT ${bs.gttId} fired: broker order ${match.order_id} (${match.status}, ${match.filled_quantity || 0}/${match.quantity} filled)`);
    const record = this.execution.adoptBrokerOrder(match, { reason: 'BROKER_STOP', positionId: p.id });
    const followed = this.execution.isActive(record) ? await this.execution.follow(record.id) : await this.execution.refresh(record.id);
    this.applyFill(followed);
    return true;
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

  /**
   * Sells the whole open position at market. Retried on later ticks until flat. In live mode
   * the broker stop is cancelled first; if it has already fired, its sell is booked instead.
   * `force` (operator exits) ignores MAX_EXIT_ATTEMPTS_PER_DAY.
   */
  async exit(reason: ExitReason, refPrice: number, now = new Date(), force = false) {
    let p = this.position();
    if (!p) return;
    const cfg = loadConfig(), date = istDate(now), key = `${p.id}:${date}`;
    const attempts = this.store.book().exitAttempts[key] || 0;
    if (this.execution.activeOrders().some(o => o.side === 'SELL')) { this.logOnce(`exit-working-${p.id}`, 'INFO', 'exit', 'Exit order already working; waiting for it to finish'); return; }
    if (attempts >= cfg.maxExitAttemptsPerDay && !force) {
      this.logOnce(`exit-cap-${key}`, 'ERROR', 'exit', `Exit for ${reason} has failed ${attempts} times today (MAX_EXIT_ATTEMPTS_PER_DAY); manual action required: sell ${p.quantity} ${p.symbol} at the broker`);
      // The engine cannot sell: keep (or restore) the broker stop as the remaining protection.
      await this.brokerStop.sync(p, now);
      return;
    }
    if (p.brokerStop?.status === 'ACTIVE' || p.brokerStop?.status === 'TRIGGERED') {
      const cancelled = p.brokerStop.status === 'ACTIVE' ? await this.brokerStop.cancel(p, `engine exit: ${reason}`) : 'triggered';
      if (cancelled === 'triggered' || cancelled === 'unknown') {
        const booked = await this.bookBrokerStopSell().catch(error => { this.store.log('ERROR', 'broker-stop', `Could not book the broker stop's sell: ${(error as Error).message}`); return false; });
        if (booked || this.execution.activeOrders().some(o => o.side === 'SELL')) { if (!this.position()) return; this.logOnce(`exit-gtt-${p.id}`, 'INFO', 'exit', 'Broker stop sell is working; waiting for it'); return; }
        if (cancelled === 'unknown') this.store.log('WARN', 'exit', 'Broker stop state unknown and no broker sell found; selling now (a second sell would be refused for lack of holdings)');
      }
      p = this.position();
      if (!p) return;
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
  entryBlockers(now: Date, etfPrice: number, indexPrice: number, etf?: QuoteSnapshot) {
    const cfg = loadConfig(), date = istDate(now), holidays = this.marketData.holidays();
    const p = this.store.book().portfolio;
    const reasons = entryBlockers({
      signal: this.store.get().signal, previousSession: previousTradingDay(date, holidays), hasOpenPosition: !!this.position(),
      lastExitDate: p.lastExitDate, sessionsSinceExit: p.lastExitDate ? tradingDaysBetween(p.lastExitDate, date, holidays) : Number.MAX_SAFE_INTEGER,
      lastEntrySignalDate: p.lastEntrySignalDate, etfPrice, indexPrice, risk: this.risk.gate(), cfg,
      etfOpen: etf?.open, etfPrevClose: etf?.prevClose, depth: etf ? { bid: etf.bid, ask: etf.ask } : undefined,
    });
    if (this.execution.activeOrders().length) reasons.push('An order is still working');
    return reasons;
  }

  async tryEntry(now: Date, quote: MarketQuote) {
    const cfg = loadConfig(), date = istDate(now);
    const reasons = this.entryBlockers(now, quote.etf.price, quote.index.price, quote.etf);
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
    // MCX futures trade in whole lots of the contract; never guess the lot size.
    const contract = this.store.get().contract;
    if (cfg.exchange === 'MCX' && !(contract?.instrumentKey === this.marketData.etfKey() && contract.lotSize >= 1)) {
      this.logOnce(`lot-${date}`, 'ERROR', 'entry', `No lot size known for ${cfg.symbol} (contract ${contract?.tradingSymbol || 'not resolved'}); entry postponed`);
      return;
    }
    const lotSize = cfg.exchange === 'MCX' ? contract!.lotSize : 1;
    const entryCfg = stopConfig(cfg, this.store.get().signal?.atrPct);
    const size = sizeEntry({ price: quote.etf.price, cash, equity, cfg: entryCfg, lotSize });
    const sizing = { price: quote.etf.price, cash, equity, lotSize, lots: size.quantity / lotSize, byCash: size.byCash, byAllocation: size.byAllocation, byRisk: size.byRisk, limitedBy: size.limitedBy, plannedRisk: +size.plannedRisk.toFixed(2), riskBudget: +size.riskBudget.toFixed(2), allocationBudget: +size.allocationBudget.toFixed(2), estimatedCost: +size.estimatedCost.toFixed(2) };
    if (size.quantity < 1) {
      this.store.updateBook(b => { b.portfolio.lastEntrySignalDate = signalDate; });
      this.store.log('WARN', 'entry', `Buy signal ${signalDate} skipped: position size is 0 ${lotSize > 1 ? `lots (1 lot = ${lotSize} units costs ~${f2(lotSize * size.expectedFill)}, risks ~${f2(lotSize * size.expectedFill * entryCfg.stopLossPct)})` : 'units'}; insufficient funds or risk budget`, sizing);
      return;
    }
    // The signal is marked used before the order goes out, so a crash cannot buy twice.
    this.store.updateBook(b => { b.portfolio.lastEntrySignalDate = signalDate; b.entryAttempts[signalDate] = attempts + 1; });
    this.store.log('TRADE', 'entry', `BUY ${size.quantity} ${cfg.symbol}${lotSize > 1 ? ` (${size.quantity / lotSize} lot${size.quantity / lotSize > 1 ? 's' : ''} of ${lotSize})` : ''} on the ${signalDate} signal (limited by ${size.limitedBy}; planned risk ${f2(size.plannedRisk)} of ${f2(size.riskBudget)} budget)`, sizing);
    try {
      const order = await this.execution.execute({ side: 'BUY', quantity: size.quantity, refPrice: quote.etf.price, reason: 'ENTRY_EMA_CROSS_UP', tag: this.execution.newTag('BUY', date, attempts + 1) }, this.marketData.etfKey(), cfg.symbol);
      this.applyFill(order, now, { signalDate, plannedRisk: size.plannedRisk });
      // Put the broker-side stop in place straight after the fill, not on the next tick.
      if (this.position()) await this.brokerStop.sync(this.position()!, now);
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
          const held = this.store.get().contract;
          p = { id: randomUUID(), strategy: STRATEGY_ID, symbol: o.symbol, instrumentKey: o.instrumentKey, contractExpiry: cfg.exchange === 'MCX' && held?.instrumentKey === o.instrumentKey ? held.expiry : undefined, status: 'OPEN', quantity: 0, entryQuantity: 0, entryPrice: price, entryDate: date, entryTime: now.toISOString(), signalDate: entry?.signalDate || b.portfolio.lastEntrySignalDate || '', entryCharges: 0, plannedRisk: entry?.plannedRisk || 0, entryAtrPct: this.store.get().signal?.atrPct, ...openLevels(price, stopConfig(cfg, this.store.get().signal?.atrPct)) };
          b.positions.unshift(p);
        }
        const totalQty = p.quantity + quantity;
        p.entryPrice = (p.entryPrice * p.quantity + price * quantity) / totalQty;
        p.quantity = totalQty;
        p.entryQuantity += quantity;
        p.entryCharges += charges;
        // Levels always follow the actual average fill. The stop may only rise.
        const fresh = openLevels(p.entryPrice, stopConfig(cfg, p.entryAtrPct));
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

  /**
   * Paper MCX roll: the held contract is within ROLL_DAYS_BEFORE_EXPIRY of expiry, so it is sold
   * and the same quantity of the next contract bought, both at market with slippage and modelled
   * charges. The position stays open: its cost basis and every level shift by the price difference
   * of the two fills, so stop distances in rupees, P&L and the trailing state carry over.
   */
  async rollPosition(p: Position, next: MarketQuote, now = new Date()) {
    const cfg = loadConfig(), contract = this.store.get().contract;
    if (cfg.mode !== 'PAPER') { this.logOnce('roll-live', 'ERROR', 'roll', `Contract roll of ${p.instrumentKey} needs manual action: live MCX rolls are not implemented`); return; }
    let oldPrice: number | undefined;
    try { oldPrice = (await this.upstox.quotes([p.instrumentKey]))[p.instrumentKey]?.price; }
    catch (error) { this.logOnce(`roll-quote-${p.id}`, 'ERROR', 'roll', `Roll postponed: no quote for the held contract ${p.instrumentKey} (${(error as Error).message})`); return; }
    if (!(oldPrice && oldPrice > 0) || next.stale || next.suspect) { this.logOnce(`roll-quote-${p.id}`, 'WARN', 'roll', `Roll postponed: no usable quote for ${!(oldPrice && oldPrice > 0) ? `the held contract ${p.instrumentKey}` : 'the next contract'}`); return; }
    const sellFill = oldPrice * (1 - cfg.slippagePct), buyFill = next.etf.price * (1 + cfg.slippagePct), q = p.quantity;
    const charges = estimateCharges('SELL', sellFill, q, cfg.charges).total + estimateCharges('BUY', buyFill, q, cfg.charges).total;
    const shift = buyFill - sellFill, from = p.instrumentKey, to = this.marketData.etfKey();
    this.store.updateBook(b => {
      const x = b.positions.find(y => y.id === p.id)!;
      x.instrumentKey = to;
      x.contractExpiry = contract?.instrumentKey === to ? contract.expiry : undefined;
      x.entryPrice += shift; x.initialStop += shift; x.effectiveStop += shift; x.highestPrice += shift;
      if (x.target !== undefined) x.target += shift;
      x.entryCharges += charges;
      x.lastPrice = next.etf.price; x.lastPriceAt = now.toISOString();
      b.portfolio.cash -= q * shift + charges;
      b.portfolio.totalCharges += charges;
    });
    this.store.log('TRADE', 'roll', `ROLLED ${q} ${p.symbol} from ${from} (sold ${f2(sellFill)}) to ${contract?.tradingSymbol || to} (bought ${f2(buyFill)}); spread ${f2(shift)}/unit, charges ${f2(charges)}. Levels shifted by ${f2(shift)}: stop ${f2(this.position()?.effectiveStop)}`, { from, to, sellFill, buyFill, charges });
  }

  /**
   * MCX position still in the old contract because the roll could not be done yet. Its stops keep
   * running on the held contract's own price, and from the day before that contract's expiry it is
   * sold (CONTRACT_ROLL) rather than carried into expiry or delivery.
   */
  async guardUnrolled(p: Position, now = new Date()) {
    let price: number | undefined;
    try { price = (await this.upstox.quotes([p.instrumentKey]))[p.instrumentKey]?.price; }
    catch (error) { this.logOnce(`unrolled-quote-${p.id}`, 'ERROR', 'roll', `No quote for the held contract ${p.instrumentKey} (${(error as Error).message}); its stop cannot be checked`); }
    if (price && price > 0) await this.monitorPosition(p, price, now);
    const held = this.position();
    if (!held || held.instrumentKey !== p.instrumentKey) return;
    const today = istDate(now);
    if (!held.contractExpiry) { this.logOnce(`unrolled-expiry-${p.id}`, 'WARN', 'roll', `Expiry of the held contract ${p.instrumentKey} is unknown; roll it or exit manually before it expires`); return; }
    const lastSafeDay = addDays(held.contractExpiry, -1);
    if (today >= lastSafeDay) {
      this.logOnce(`unrolled-exit-${p.id}`, 'WARN', 'roll', `Roll of ${p.instrumentKey} still not done and it expires ${held.contractExpiry}: selling the position instead`);
      await this.exit('CONTRACT_ROLL', price || held.lastPrice || held.entryPrice, now, true);
    }
  }

  /**
   * Operator action: sell the whole position now, outside the strategy rules. Works without a
   * fresh quote (the last known price is only the paper fill / log reference) and ignores the
   * daily exit-attempt cap.
   */
  /**
   * PAPER only: buys now, without a buy signal and outside the buy window, so the order,
   * position, stop and exit flow can be tested. Sizing, the risk gate and quote checks still apply.
   */
  async manualPaperEntry(now = new Date()) {
    const cfg = loadConfig(), date = istDate(now);
    if (!strategyActive(MA_TREND)) throw new Error('The MA trend strategy is off');
    if (cfg.mode !== 'PAPER') throw new Error('Test buys are only allowed in PAPER mode');
    if (this.position()) throw new Error('A position is already open');
    if (this.execution.activeOrders().length) throw new Error('An order is still working');
    const gate = this.risk.gate();
    if (!gate.allowed) throw new Error(`Risk gate closed: ${gate.reasons.join('; ')}`);
    const quote = await this.marketData.quote();
    if (quote.stale || quote.suspect) throw new Error(`Quote is ${quote.stale ? 'stale' : 'suspect'}; try again in a moment`);
    const contract = this.store.get().contract;
    if (cfg.exchange === 'MCX' && !(contract?.instrumentKey === this.marketData.etfKey() && contract.lotSize >= 1)) throw new Error(`No lot size known for ${cfg.symbol}`);
    const lotSize = cfg.exchange === 'MCX' ? contract!.lotSize : 1;
    const book = this.store.book();
    const size = sizeEntry({ price: quote.etf.price, cash: book.portfolio.cash, equity: this.risk.equity(), cfg: stopConfig(cfg, this.store.get().signal?.atrPct), lotSize });
    if (size.quantity < 1) throw new Error(`Position size is 0 ${lotSize > 1 ? `lots of ${lotSize}` : 'units'} (cash ${f2(book.portfolio.cash)}, risk budget ${f2(size.riskBudget)})`);
    let attempt = 90;
    while (book.orders.some(o => o.tag === this.execution.newTag('BUY', date, attempt))) attempt++;
    this.store.log('TRADE', 'entry', `TEST BUY ${size.quantity} ${cfg.symbol} requested by operator (paper; no signal; limited by ${size.limitedBy}; planned risk ${f2(size.plannedRisk)} of ${f2(size.riskBudget)} budget)`);
    const order = await this.execution.execute({ side: 'BUY', quantity: size.quantity, refPrice: quote.etf.price, reason: 'MANUAL_TEST_ENTRY', tag: this.execution.newTag('BUY', date, attempt) }, this.marketData.etfKey(), cfg.symbol);
    this.applyFill(order, now, { signalDate: 'MANUAL', plannedRisk: size.plannedRisk });
    return this.position();
  }

  async manualExit(reason: 'MANUAL_EXIT' | 'EMERGENCY_EXIT' = 'MANUAL_EXIT') {
    const p = this.position();
    if (!p) throw new Error('No open position');
    let price = p.lastPrice || p.entryPrice;
    try { price = (await this.marketData.quote()).etf.price; }
    catch (error) { this.store.log('WARN', 'exit', `No fresh quote for the ${reason} (${(error as Error).message}); selling at market anyway, reference ${f2(price)}`); }
    this.store.log('WARN', 'exit', `${reason === 'EMERGENCY_EXIT' ? 'EMERGENCY EXIT' : 'Manual exit'} requested by operator at ~${f2(price)}`);
    await this.exit(reason, price, new Date(), true);
    return this.position() ? { status: 'pending', remaining: this.position()!.quantity } : { status: 'closed' };
  }
}
