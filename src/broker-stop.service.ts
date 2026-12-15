import { Injectable } from '@nestjs/common';
import { loadConfig, StrategyConfig } from './config';
import { brokerStopTrigger } from './core/strategy-core';
import { BrokerStop, Position } from './domain';
import { StoreService } from './store.service';
import { UpstoxService } from './upstox.service';

const f2 = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? '-' : x.toFixed(2));
const RETRY_MS = 60000;
/** GTT rule states meaning the broker has fired (or is firing) the sell. */
const FIRED = ['TRIGGERED', 'OPEN', 'COMPLETED', 'PENDING'];

export type CancelResult = 'none' | 'cancelled' | 'triggered' | 'unknown';

/**
 * Live mode: keeps a GTT stop-loss at Upstox for the open position, so a sell is waiting at the
 * broker even if this process, its network or the market-data feed goes down.
 *
 * The broker stop is a backstop, not the primary exit: its trigger sits BROKER_STOP_BUFFER_PERCENT
 * below the engine's own stop, so in normal operation the engine sells first (and cancels the
 * GTT just before). It follows the trailing stop upward in steps of at least
 * BROKER_STOP_MIN_STEP_PERCENT, never down. Failures are logged and retried; they never block
 * the engine, whose own stop keeps running.
 */
@Injectable()
export class BrokerStopService {
  private lastError = '';
  constructor(private store: StoreService, private upstox: UpstoxService) {}

  enabled(cfg: StrategyConfig = loadConfig()) { return cfg.mode === 'LIVE' && cfg.liveConfirmed && cfg.brokerStopEnabled; }

  private save(positionId: string, next: BrokerStop) {
    this.store.updateBook(b => { const p = b.positions.find(x => x.id === positionId); if (p) p.brokerStop = next; });
  }
  private fail(p: Position, next: BrokerStop, action: string, error: Error, now: Date) {
    this.save(p.id, { ...next, lastError: error.message, updatedAt: now.toISOString(), retryAfter: new Date(now.getTime() + RETRY_MS).toISOString() });
    const message = `Broker stop ${action} failed: ${error.message}. The engine's own stop (${f2(p.effectiveStop)}) still applies; retrying in ${RETRY_MS / 1000}s`;
    if (message !== this.lastError) { this.lastError = message; this.store.log('ERROR', 'broker-stop', message); }
  }

  /** Places, raises or resizes the broker stop to match the position. */
  async sync(p: Position, now = new Date()) {
    const cfg = loadConfig();
    if (!this.enabled(cfg) || p.status !== 'OPEN' || p.quantity < 1) return;
    const bs = p.brokerStop;
    if (bs?.status === 'TRIGGERED') return;
    if (bs?.retryAfter && now.toISOString() < bs.retryAfter) return;
    const wanted = brokerStopTrigger(p.effectiveStop, cfg);
    const live = bs?.status === 'ACTIVE' && !!bs.gttId;
    if (!live) {
      const draft: BrokerStop = { triggerPrice: wanted, quantity: p.quantity, status: 'FAILED', updatedAt: now.toISOString() };
      try {
        const gttId = await this.upstox.placeGttStop({ instrumentKey: p.instrumentKey, quantity: p.quantity, triggerPrice: wanted });
        this.save(p.id, { gttId, triggerPrice: wanted, quantity: p.quantity, status: 'ACTIVE', placedAt: now.toISOString(), updatedAt: now.toISOString() });
        this.lastError = '';
        this.store.log('TRADE', 'broker-stop', `Broker stop placed: GTT ${gttId} sells ${p.quantity} ${p.symbol} if the price falls to ${f2(wanted)} (engine stop ${f2(p.effectiveStop)})`, { gttId, triggerPrice: wanted, quantity: p.quantity });
      } catch (error) { this.fail(p, draft, 'placement', error as Error, now); }
      return;
    }
    const raise = wanted >= bs!.triggerPrice * (1 + cfg.brokerStopMinStepPct);
    const resize = bs!.quantity !== p.quantity;
    if (!raise && !resize) return;
    const trigger = Math.max(wanted, bs!.triggerPrice); // never lower
    try {
      const gttId = await this.upstox.modifyGttStop({ gttId: bs!.gttId!, quantity: p.quantity, triggerPrice: trigger });
      this.save(p.id, { ...bs!, gttId, triggerPrice: trigger, quantity: p.quantity, updatedAt: now.toISOString(), lastError: undefined, retryAfter: undefined });
      this.lastError = '';
      this.store.log('INFO', 'broker-stop', `Broker stop ${raise ? `raised ${f2(bs!.triggerPrice)} -> ${f2(trigger)}` : 'resized'} for ${p.quantity} ${p.symbol} (GTT ${gttId})`);
    } catch (error) { this.fail(p, bs!, 'update', error as Error, now); }
  }

  /**
   * Removes the broker stop before the engine sells by itself.
   *  - cancelled: removed (or it was already gone): safe to sell.
   *  - triggered: the broker already fired it: book its sell instead of selling again.
   *  - unknown:   cancel failed and its state could not be read.
   */
  async cancel(p: Position, why: string): Promise<CancelResult> {
    const bs = p.brokerStop;
    if (!bs?.gttId || bs.status !== 'ACTIVE') return 'none';
    const now = new Date().toISOString();
    try {
      await this.upstox.cancelGtt(bs.gttId);
      this.save(p.id, { ...bs, status: 'CANCELLED', updatedAt: now, lastError: undefined });
      this.store.log('INFO', 'broker-stop', `Broker stop GTT ${bs.gttId} cancelled (${why})`);
      return 'cancelled';
    } catch (error) {
      const details = await this.upstox.gttDetails(bs.gttId).catch(() => undefined);
      const state = String(details?.rules?.[0]?.status || '').toUpperCase();
      if (FIRED.includes(state)) {
        this.save(p.id, { ...bs, status: 'TRIGGERED', updatedAt: now });
        this.store.log('WARN', 'broker-stop', `Broker stop GTT ${bs.gttId} has already fired (${state}); booking its sell`);
        return 'triggered';
      }
      if (['CANCELLED', 'EXPIRED', 'FAILED', 'INACTIVE'].includes(state)) {
        this.save(p.id, { ...bs, status: 'CANCELLED', updatedAt: now });
        return 'cancelled';
      }
      this.save(p.id, { ...bs, lastError: (error as Error).message, updatedAt: now });
      this.store.log('ERROR', 'broker-stop', `Cancel of broker stop GTT ${bs.gttId} failed (${(error as Error).message}); state ${state || 'unreadable'}`);
      return 'unknown';
    }
  }

  markTriggered(positionId: string) {
    this.store.updateBook(b => { const p = b.positions.find(x => x.id === positionId); if (p?.brokerStop) p.brokerStop = { ...p.brokerStop, status: 'TRIGGERED', updatedAt: new Date().toISOString() }; });
  }

  /** Cancels broker stops still active on positions that are already closed (a cancel that failed earlier). */
  async cleanupClosed() {
    if (!this.enabled()) return;
    for (const p of this.store.book().positions.filter(x => x.status === 'CLOSED' && x.brokerStop?.status === 'ACTIVE')) await this.cancel(p, 'position already closed');
  }
}
