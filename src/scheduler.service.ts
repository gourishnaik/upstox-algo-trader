import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { join } from 'path';
import { BrokerStopService } from './broker-stop.service';
import { describeConfig, loadConfig, ORDER_TAG_PREFIX } from './config';
import { istDate, istTime, isTradingDay } from './core/calendar';
import { ExecutionService, isFinal } from './execution.service';
import { MarketDataService } from './market-data.service';
import { MA_TREND, strategyActive } from './momentum/momentum.config';
import { isManaged, RiskService } from './risk.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';

const f2 = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? '-' : x.toFixed(2));

/**
 * Drives the strategy on IST wall-clock time:
 *   08:30-open   refresh instruments, holidays and the daily signal; reconcile with the broker
 *   open-close   every MONITOR_INTERVAL_SECONDS: price exits, indicator exits, entries in window
 *   close+5min   reconcile, daily summary, preview signal from today's completed candle
 * Jobs keyed "once per day" are kept in memory; after a restart they run again, and each is
 * idempotent (signals are recomputed, orders are guarded by tags and persisted state).
 */
@Injectable()
export class SchedulerService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private completed = new Set<string>();
  private lastHeartbeat = 0;
  private lastWait = '';
  constructor(private store: StoreService, private upstox: UpstoxService, private marketData: MarketDataService, private strategy: StrategyService, private risk: RiskService, private execution: ExecutionService, private brokerStop: BrokerStopService) {}

  private get lockPath() { return join(this.store.dataDir, 'scheduler.lock'); }

  onModuleInit() {
    const cfg = loadConfig();
    if (!strategyActive(MA_TREND)) {
      const open = this.risk.openPosition();
      this.store.log(open ? 'WARN' : 'INFO', 'startup', `MA trend strategy is off (STRATEGY=${process.env.STRATEGY})${open ? `: its open position of ${open.quantity} ${open.symbol} will be sold at the next live price (paper)` : ''}`);
      if (open) { if (cfg.mode === 'LIVE') this.store.log('ERROR', 'startup', `Sell ${open.quantity} ${open.symbol} at the broker yourself: the strategy that managed it is off`); else this.timer = setInterval(() => void this.retire(), 30000); }
      return;
    }
    this.store.log('INFO', 'startup', `Conservative MA trend strategy: ${describeConfig(cfg)}`);
    if (cfg.mode === 'LIVE' && !cfg.liveConfirmed) this.store.log('WARN', 'startup', 'TRADING_MODE=LIVE but LIVE_TRADING_CONFIRMATION is not set: no real orders will be placed');
    const p = this.risk.openPosition();
    if (p) this.store.log('INFO', 'startup', `Resuming open position: ${p.quantity} ${p.symbol} @ ${f2(p.entryPrice)}, stop ${f2(p.effectiveStop)}${p.trailingActive ? ' (trailing)' : ''}, target ${f2(p.target)}, high ${f2(p.highestPrice)}`);
    if (process.env.AUTO_START !== 'true') { this.store.log('WARN', 'startup', 'AUTO_START is not true: the scheduler is OFF, no trading or monitoring'); return; }
    if (!this.acquireLock()) return;
    this.timer = setInterval(() => void this.tick(), cfg.monitorIntervalSeconds * 1000);
    void this.bootstrap();
    this.store.log('INFO', 'startup', `Scheduler started; tick every ${cfg.monitorIntervalSeconds}s`);
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.releaseLock();
  }

  /**
   * The strategy is off but its paper book still holds something: sell it at the first live price.
   * A price counts as live only if the contract traded within two minutes, so never outside its hours.
   */
  async retire(now = new Date()) {
    if (this.busy) return;
    this.busy = true;
    try {
      const p = this.risk.openPosition();
      if (!p) { clearInterval(this.timer); this.timer = undefined; return; }
      if (!this.upstox.token()) { this.waitLog(`${p.quantity} ${p.symbol} will be sold (paper) once Upstox is connected while its market is open${p.contractExpiry ? `; the contract expires ${p.contractExpiry}` : ''}`); return; }
      const quote = (await this.upstox.quotes([p.instrumentKey]))[p.instrumentKey];
      if (!quote?.tradeTime || now.getTime() - Date.parse(quote.tradeTime) > 120000) { this.waitLog(`${p.quantity} ${p.symbol}: waiting for a live price to sell at`); return; }
      await this.strategy.exit('STRATEGY_OFF', quote.price, now, true);
    } catch (error) { this.waitLog(`Closing the leftover position failed: ${(error as Error).message}; will be retried`); } finally { this.busy = false; }
  }

  /** One scheduler per data directory: a second process would double every order. */
  private acquireLock() {
    try {
      if (existsSync(this.lockPath)) {
        const lock = JSON.parse(readFileSync(this.lockPath, 'utf8'));
        const fresh = Date.now() - Date.parse(lock.heartbeat) < 90000;
        if (fresh && !(lock.pid === process.pid && lock.host === hostname())) {
          this.store.log('ERROR', 'startup', `Another scheduler (pid ${lock.pid} on ${lock.host}) holds ${this.lockPath}; this instance will not trade`);
          return false;
        }
      }
      this.heartbeatLock();
      return true;
    } catch (error) { this.store.log('ERROR', 'startup', `Scheduler lock failed: ${(error as Error).message}`); return false; }
  }
  private heartbeatLock() { writeFileSync(this.lockPath, JSON.stringify({ pid: process.pid, host: hostname(), heartbeat: new Date().toISOString() })); }
  private releaseLock() {
    try { if (existsSync(this.lockPath) && JSON.parse(readFileSync(this.lockPath, 'utf8')).pid === process.pid) unlinkSync(this.lockPath); } catch { /* ignore */ }
  }

  private async bootstrap() {
    if (!this.upstox.token()) { this.store.log('WARN', 'startup', 'Upstox is not connected: open /api/auth/login to start market data and trading'); return; }
    await this.step('bootstrap:instruments', () => this.marketData.refreshInstruments());
    await this.step('bootstrap:holidays', () => this.marketData.refreshHolidays());
    await this.step('bootstrap:signal', () => this.marketData.refreshSignal());
    await this.step('bootstrap:reconcile', () => this.reconcile());
  }

  /** Runs a job and logs failures instead of throwing; returns false on failure. */
  private async step(name: string, job: () => Promise<unknown>) {
    try { await job(); return true; } catch (error) { this.store.log('ERROR', 'scheduler', `${name} failed: ${(error as Error).message}`); return false; }
  }
  private async once(key: string, job: () => Promise<unknown>) {
    if (this.completed.has(key)) return;
    if (await this.step(key, job)) this.completed.add(key);
  }

  async tick(now = new Date()) {
    if (this.busy) return;
    this.busy = true;
    try {
      this.heartbeatLock();
      const cfg = loadConfig(), date = istDate(now), time = istTime(now);
      if (!this.upstox.token()) {
        const p = this.risk.openPosition(), inHours = time >= cfg.marketOpen && time < cfg.marketClose;
        if (p && inHours) {
          this.waitLog(`Upstox is not connected while holding ${p.quantity} ${p.symbol}: the engine cannot see prices or sell. ${this.strategy.protectionText()} Reconnect at /api/auth/login`, 'ERROR');
          this.strategy.noteBlind('Upstox not connected', now);
        } else this.waitLog('Waiting for Upstox login (/api/auth/login); positions are NOT being monitored');
        return;
      }
      if (!this.marketData.etfKey()) await this.once(`${date}:instruments`, () => this.marketData.refreshInstruments());
      if (!this.store.get().holidaysUpdatedAt || this.store.get().holidaysUpdatedAt!.slice(0, 10) < date) {
        if (!(await this.step(`${date}:holidays`, () => this.marketData.refreshHolidays())) && !this.store.get().marketHolidays) this.waitLog('Holiday calendar unavailable; using weekends only');
      }
      if (!isTradingDay(date, this.marketData.holidays())) { this.waitLog(`${date} is not a trading day (weekend or ${cfg.exchange} holiday)`); return; }

      if (time >= '08:30' && time < cfg.marketOpen) {
        await this.once(`${date}:preopen`, async () => {
          await this.marketData.refreshInstruments();
          await this.marketData.refreshSignal(now);
          await this.reconcile();
        });
      }
      if (time >= cfg.marketOpen && time < cfg.marketClose) {
        if (!this.marketData.signalFresh(date)) await this.once(`${date}:signal:${time.slice(0, 4)}`, () => this.marketData.refreshSignal(now));
        if (this.execution.activeOrders().length) await this.step('reconcile', () => this.reconcile());
        await this.strategy.onTick(now);
        this.heartbeat(now);
      }
      if (time >= addMinutes(cfg.marketClose, 5) && time <= '23:59') {
        await this.once(`${date}:close`, async () => { await this.reconcile(); this.dailySummary(date); });
        if (time >= addMinutes(cfg.marketClose, 30)) await this.once(`${date}:evening-signal`, () => this.marketData.refreshSignal(now));
      }
    } catch (error) {
      this.store.log('ERROR', 'scheduler', `Tick failed: ${(error as Error).message}`, { stack: (error as Error).stack?.split('\n').slice(0, 4) });
    } finally { this.busy = false; }
  }

  private waitLog(message: string, level: 'INFO' | 'ERROR' = 'INFO') { if (this.lastWait !== message) { this.lastWait = message; this.store.log(level, 'scheduler', message); } }

  /** Every 15 minutes in market hours: one line with price, position, stop and equity. */
  private heartbeat(now: Date) {
    if (Date.now() - this.lastHeartbeat < 15 * 60000) return;
    this.lastHeartbeat = Date.now();
    const cfg = loadConfig(), p = this.risk.openPosition(), gate = this.risk.gate(), quote = this.store.get().quotes?.[this.marketData.etfKey()];
    this.store.log('INFO', 'heartbeat', `${istTime(now)} ${cfg.symbol} ${f2(quote?.price)} | ${p ? `holding ${p.quantity} @ ${f2(p.entryPrice)}, stop ${f2(p.effectiveStop)}${p.trailingActive ? ' (trailing)' : ''}, target ${f2(p.target)}, high ${f2(p.highestPrice)}, unrealised ${f2(p.quantity * ((p.lastPrice || p.entryPrice) - p.entryPrice))}` : 'flat'} | equity ${f2(this.risk.equity())} | day loss ${f2(gate.dailyLossPct * 100)}%, month DD ${f2(gate.monthlyDrawdownPct * 100)}%${gate.allowed ? '' : ` | entries blocked: ${gate.reasons.join('; ')}`}`);
  }

  private dailySummary(date: string) {
    const book = this.store.book(), p = book.portfolio, pos = this.risk.openPosition();
    const closedToday = book.positions.filter(x => x.status === 'CLOSED' && x.exitDate === date);
    this.store.log('INFO', 'summary', `Day ${date} closed: equity ${f2(this.risk.equity())} (day start ${f2(p.dayStartEquity)}, ${f2(this.risk.equity() - p.dayStartEquity)}), cash ${f2(p.cash)}, realised total ${f2(p.realizedPnl)}, charges total ${f2(p.totalCharges)}; ${pos ? `open ${pos.quantity} ${pos.symbol}` : 'no position'}; ${closedToday.length} trade(s) closed today`);
  }

  /**
   * Brings the book in line with the broker (LIVE only):
   *  - refreshes every non-final order and books fills that arrived late;
   *  - resolves PENDING_SUBMIT orders left by a crash by looking up their tag;
   *  - adopts broker orders carrying our tag prefix that the book does not know;
   *  - closes or shrinks the position if the broker holds fewer units than booked.
   */
  async reconcile() {
    if (this.store.mode() !== 'LIVE') return;
    const book = this.store.book();
    for (const order of book.orders.filter(o => !isFinal(o) || (o.filledQuantity || 0) > (o.bookedQuantity || 0))) {
      if (order.status === 'PENDING_SUBMIT' && !order.brokerOrderId) {
        const broker = await this.execution.findByTag(order.tag);
        if (broker) {
          this.store.updateBook(b => { const o = b.orders.find(x => x.id === order.id)!; o.brokerOrderId = String(broker.order_id); o.status = 'OPEN'; });
          this.store.log('WARN', 'reconcile', `Order ${order.tag} was sent before a restart; broker order ${broker.order_id} adopted`);
        } else if (Date.now() - Date.parse(order.createdAt) > 120000) {
          this.store.updateBook(b => { const o = b.orders.find(x => x.id === order.id)!; o.status = 'FAILED'; o.statusMessage = 'Not found at broker after restart'; });
          this.store.log('WARN', 'reconcile', `Order ${order.tag} never reached the broker; marked FAILED`);
          continue;
        } else continue;
      }
      const refreshed = await this.execution.refresh(order.id).catch(error => { this.store.log('ERROR', 'reconcile', `Refresh of ${order.tag} failed: ${(error as Error).message}`); return undefined; });
      if (refreshed && (refreshed.filledQuantity || 0) > (refreshed.bookedQuantity || 0)) {
        this.store.log('WARN', 'reconcile', `Booking late fill for ${refreshed.tag}: ${(refreshed.filledQuantity || 0) - (refreshed.bookedQuantity || 0)} units`);
        this.strategy.applyFill(refreshed);
      }
    }

    const brokerOrders = await this.upstox.orders();
    for (const broker of brokerOrders.filter(x => String(x.tag || '').startsWith(ORDER_TAG_PREFIX) && Number(x.filled_quantity) > 0)) {
      if (this.store.book().orders.some(o => o.brokerOrderId === String(broker.order_id) || o.tag === broker.tag)) continue;
      const adopted = this.execution.adoptBrokerOrder(broker);
      this.strategy.applyFill(adopted);
    }

    // A broker stop that fired while the engine was away: book its sell before checking holdings.
    if (this.store.book().positions.find(isManaged)?.brokerStop?.gttId) {
      await this.strategy.bookBrokerStopSell().catch(error => this.store.log('ERROR', 'reconcile', `Broker stop check failed: ${(error as Error).message}`));
    }
    await this.brokerStop.cleanupClosed();

    const position = this.store.book().positions.find(isManaged);
    if (position) {
      const [holdings, positions]: any[] = await Promise.all([this.upstox.holdings().catch(() => undefined), this.upstox.positions().catch(() => undefined)]);
      if (!holdings || !positions) { this.store.log('WARN', 'reconcile', 'Holdings unavailable; position check skipped'); return; }
      let brokerQty = 0;
      for (const row of holdings) if ((row.instrument_token || row.instrument_key) === position.instrumentKey) brokerQty += Number(row.quantity || 0) + Number(row.t1_quantity || 0);
      for (const row of positions) if ((row.instrument_token || row.instrument_key) === position.instrumentKey && Number(row.quantity) > 0 && Number(row.day_buy_quantity || 0) > 0) brokerQty = Math.max(brokerQty, Number(row.quantity));
      if (brokerQty < position.quantity) {
        this.store.log('ERROR', 'reconcile', `Broker holds ${brokerQty} ${position.symbol} but the strategy booked ${position.quantity}; adjusting the position (units sold outside the strategy?)`);
        this.store.updateBook(b => {
          const p = b.positions.find(x => x.id === position.id)!;
          p.quantity = brokerQty;
          if (brokerQty === 0) { p.status = 'CLOSED'; p.exitDate = istDate(); p.exitTime = new Date().toISOString(); p.exitReason = 'BROKER_RECONCILIATION'; b.portfolio.lastExitDate = p.exitDate; }
        });
      } else this.store.log('INFO', 'reconcile', `Position check OK: broker holds ${brokerQty}, strategy ${position.quantity} ${position.symbol}`);
    }
  }
}

function addMinutes(hhmm: string, minutes: number) {
  const [h, m] = hhmm.split(':').map(Number), total = h * 60 + m + minutes;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
