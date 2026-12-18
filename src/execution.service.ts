import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ChargesConfig, loadConfig, ORDER_TAG_PREFIX } from './config';
import { estimateCharges } from './core/charges';
import { OrderRecord, OrderStatus, Side } from './domain';
import { StoreService } from './store.service';
import { BrokerError, UpstoxService } from './upstox.service';

export const TERMINAL: OrderStatus[] = ['COMPLETE', 'REJECTED', 'CANCELLED', 'FAILED'];
const isActive = (o: OrderRecord) => !TERMINAL.includes(o.status);

/** For a futures position left behind after its strategy and its settings were removed. */
const MCX_FUTURES_CHARGES: ChargesConfig = { brokeragePerOrder: 30, brokerageMaxPct: 1, sttBuyPct: 0, sttSellPct: 0.0001, exchangeTxnPct: 0.000021, sebiFeePct: 0.000001, stampDutyBuyPct: 0.00002, gstPct: 0.18, dpChargePerSell: 0 };

export class DuplicateOrderError extends Error {}

export interface OrderIntent { side: Side; quantity: number; refPrice: number; reason: string; tag: string; positionId?: string; }

/** Maps Upstox order statuses to ours. Anything still working at the exchange is OPEN. */
export function mapBrokerStatus(status: string, filled: number, quantity: number): OrderStatus {
  const s = String(status || '').toLowerCase();
  if (s === 'complete') return 'COMPLETE';
  if (s === 'rejected') return filled > 0 ? 'PARTIAL' : 'REJECTED';
  if (s === 'cancelled') return filled > 0 ? 'PARTIAL' : 'CANCELLED';
  void quantity;
  return 'OPEN';
}
/** A PARTIAL order is final: the rest was cancelled or rejected. */
export const isFinal = (o: OrderRecord) => TERMINAL.includes(o.status) || o.status === 'PARTIAL';

/**
 * Order lifecycle for paper and live modes.
 *
 * Duplicate protection, in order:
 *  1. A tag is used once. An active order with the same tag, or any active order on the same
 *     side, blocks a new one.
 *  2. The order is saved as PENDING_SUBMIT before it is sent, so a crash mid-send is visible.
 *  3. Before sending, and after any send error, the broker order book is searched for the tag;
 *     a match is adopted instead of placing again.
 * Partial fills: after ORDER_FILL_TIMEOUT_SECONDS the unfilled rest is cancelled, and the filled
 * part is booked. Fills that arrive later are booked by reconciliation via `bookedQuantity`.
 */
@Injectable()
export class ExecutionService {
  constructor(private store: StoreService, private upstox: UpstoxService) {}

  activeOrders() { return this.store.book().orders.filter(o => o.status === 'PENDING_SUBMIT' || o.status === 'OPEN'); }

  async execute(intent: OrderIntent, instrumentKey: string, symbol: string): Promise<OrderRecord> {
    const cfg = loadConfig();
    if (!(intent.quantity >= 1) || !Number.isInteger(intent.quantity)) throw new Error(`Invalid order quantity ${intent.quantity}`);
    if (cfg.mode === 'LIVE' && !cfg.liveConfirmed) throw new Error('Live trading safety lock is active: set LIVE_TRADING_CONFIRMATION to place real orders');
    if (!intent.tag.startsWith(ORDER_TAG_PREFIX)) throw new Error(`Order tag ${intent.tag} must start with ${ORDER_TAG_PREFIX}`);
    const book = this.store.book();
    const sameTag = book.orders.find(o => o.tag === intent.tag);
    if (sameTag) throw new DuplicateOrderError(`Order tag ${intent.tag} was already used (${sameTag.status})`);
    const working = book.orders.find(o => o.side === intent.side && (o.status === 'PENDING_SUBMIT' || o.status === 'OPEN'));
    if (working) throw new DuplicateOrderError(`A ${intent.side} order is already working (${working.tag}, ${working.status})`);

    const now = new Date().toISOString();
    const order: OrderRecord = { id: randomUUID(), positionId: intent.positionId, instrumentKey, symbol, side: intent.side, quantity: intent.quantity, price: intent.refPrice, status: 'PENDING_SUBMIT', mode: cfg.mode, tag: intent.tag, createdAt: now, updatedAt: now, reason: intent.reason, filledQuantity: 0, bookedQuantity: 0, charges: 0 };
    this.store.updateBook(b => b.orders.unshift(order));
    this.store.log('INFO', 'order', `Submitting ${cfg.mode} ${intent.side} ${intent.quantity} ${symbol} at market (ref ${intent.refPrice.toFixed(2)}), reason ${intent.reason}, tag ${intent.tag}`);

    if (cfg.mode === 'PAPER') return this.paperFill(order.id);
    return this.liveSubmit(order.id);
  }

  private patch(id: string, fn: (o: OrderRecord) => void) {
    let result: OrderRecord | undefined;
    this.store.updateBook(b => { const o = b.orders.find(x => x.id === id); if (o) { fn(o); o.updatedAt = new Date().toISOString(); result = o; } });
    if (!result) throw new Error(`Order ${id} disappeared from the book`);
    return { ...result };
  }

  /** Paper fill: the reference price moved against us by SLIPPAGE_PERCENT, modelled charges. */
  private paperFill(id: string) {
    const cfg = loadConfig();
    return this.patch(id, o => {
      const price = o.side === 'BUY' ? o.price * (1 + cfg.slippagePct) : o.price * (1 - cfg.slippagePct);
      o.executedPrice = price;
      o.filledQuantity = o.quantity;
      o.charges = estimateCharges(o.side, price, o.quantity, o.instrumentKey.startsWith('MCX_FO|') && cfg.exchange !== 'MCX' ? MCX_FUTURES_CHARGES : cfg.charges).total;
      o.slippage = Math.abs(price - o.price) * o.quantity;
      o.status = 'COMPLETE';
    });
  }

  private async liveSubmit(id: string): Promise<OrderRecord> {
    const order = this.store.book().orders.find(o => o.id === id)!;
    let brokerOrderId = (await this.findByTag(order.tag))?.order_id as string | undefined;
    if (brokerOrderId) this.store.log('WARN', 'order', `Found existing broker order ${brokerOrderId} for tag ${order.tag}; adopting instead of placing a duplicate`);
    else {
      try {
        brokerOrderId = await this.upstox.placeMarketOrder({ instrumentKey: order.instrumentKey, side: order.side, quantity: order.quantity, tag: order.tag });
      } catch (error) {
        const recovered = await this.findByTag(order.tag);
        if (recovered) { brokerOrderId = String(recovered.order_id); this.store.log('WARN', 'order', `Order request for ${order.tag} errored (${(error as Error).message}) but the broker has order ${brokerOrderId}; adopting it`); }
        else {
          const message = (error as Error).message;
          const rejected = error instanceof BrokerError && error.status !== undefined && error.status < 500;
          this.patch(id, o => { o.status = rejected ? 'REJECTED' : 'FAILED'; o.statusMessage = message; });
          this.store.log('ERROR', 'order', `${order.side} ${order.quantity} ${order.symbol} ${rejected ? 'rejected' : 'failed'}: ${message}${/fund|margin|balance/i.test(message) ? ' (insufficient funds)' : ''}`);
          throw error;
        }
      }
    }
    this.patch(id, o => { o.brokerOrderId = brokerOrderId; o.status = 'OPEN'; });
    this.store.log('INFO', 'order', `Broker accepted ${order.tag} as order ${brokerOrderId}`);
    return this.awaitFill(id);
  }

  /** Polls the broker until the order is final or the timeout passes, then cancels any rest. */
  private async awaitFill(id: string): Promise<OrderRecord> {
    const cfg = loadConfig(), deadline = Date.now() + cfg.orderFillTimeoutSeconds * 1000;
    let order = this.store.book().orders.find(o => o.id === id)!;
    while (Date.now() < deadline) {
      order = await this.refresh(id);
      if (isFinal(order)) break;
      await new Promise(resolve => setTimeout(resolve, 700));
    }
    if (!isFinal(order)) {
      this.store.log('WARN', 'order', `${order.tag} not complete after ${cfg.orderFillTimeoutSeconds}s (${order.filledQuantity}/${order.quantity} filled); cancelling the rest`);
      await this.upstox.cancelOrder(order.brokerOrderId!).catch(error => this.store.log('ERROR', 'order', `Cancel of ${order.brokerOrderId} failed: ${(error as Error).message}`));
      await new Promise(resolve => setTimeout(resolve, 1000));
      order = await this.refresh(id).catch(() => order);
    }
    return order;
  }

  /** Pulls the broker's view of one order into the book. Charges follow the filled quantity. */
  async refresh(id: string): Promise<OrderRecord> {
    const current = this.store.book().orders.find(o => o.id === id)!;
    if (!current.brokerOrderId) return current;
    const details: any = await this.upstox.orderDetails(current.brokerOrderId);
    const filled = Math.max(0, Number(details?.filled_quantity) || 0);
    const average = Number(details?.average_price);
    const status = mapBrokerStatus(details?.status, filled, current.quantity);
    const message = details?.status_message || details?.status_message_raw;
    let charges = current.charges || 0;
    if (filled > 0 && Number.isFinite(average) && average > 0 && (filled !== current.filledQuantity || !charges)) {
      charges = await this.upstox.brokerage(current.instrumentKey, filled, current.side, average)
        .catch(() => estimateCharges(current.side, average, filled, loadConfig().charges).total);
    }
    const updated = this.patch(id, o => {
      o.filledQuantity = filled;
      if (Number.isFinite(average) && average > 0) { o.executedPrice = average; o.slippage = Math.abs(average - o.price) * filled; }
      o.charges = charges;
      if (message) o.statusMessage = String(message);
      o.status = status;
    });
    if (status !== current.status || filled !== current.filledQuantity) {
      this.store.log(status === 'REJECTED' ? 'ERROR' : 'INFO', 'order', `${updated.tag} (${updated.brokerOrderId}) ${status}: ${filled}/${updated.quantity} filled${updated.executedPrice ? ` at avg ${updated.executedPrice.toFixed(2)}` : ''}${message ? ` - ${message}` : ''}`);
    }
    return updated;
  }

  async findByTag(tag: string): Promise<any | undefined> {
    const orders = await this.upstox.orders().catch(error => { this.store.log('WARN', 'order', `Order book lookup failed: ${(error as Error).message}`); return [] as any[]; });
    return orders.find(o => o.tag === tag);
  }

  /** Marks the booked part of an order. Returns the not-yet-booked quantity and charges. */
  takeUnbooked(id: string): { quantity: number; price: number; charges: number; order: OrderRecord } {
    let result = { quantity: 0, price: 0, charges: 0, order: undefined as unknown as OrderRecord };
    this.store.updateBook(b => {
      const o = b.orders.find(x => x.id === id)!;
      const filled = o.filledQuantity || 0, booked = o.bookedQuantity || 0;
      const quantity = Math.max(0, filled - booked);
      const chargesShare = filled > 0 ? (o.charges || 0) * (quantity / filled) : 0;
      o.bookedQuantity = filled;
      result = { quantity, price: o.executedPrice || o.price, charges: chargesShare, order: { ...o } };
    });
    return result;
  }

  newTag(side: Side, date: string, attempt: number) {
    return `${ORDER_TAG_PREFIX}${side === 'BUY' ? 'B' : 'S'}-${date.slice(2).replaceAll('-', '')}-${attempt}`;
  }

  /** Follows an order already at the broker until it is final or times out (the rest is then cancelled). */
  follow(id: string) { return this.awaitFill(id); }

  /**
   * Records a broker order the book does not know: one with our tag (e.g. after state loss), or
   * one the broker placed for us (a triggered GTT stop).
   */
  adoptBrokerOrder(broker: any, opts: { reason?: string; positionId?: string } = {}): OrderRecord {
    const filled = Number(broker.filled_quantity) || 0, quantity = Number(broker.quantity) || filled;
    const order: OrderRecord = {
      id: randomUUID(), brokerOrderId: String(broker.order_id), instrumentKey: String(broker.instrument_token), symbol: String(broker.trading_symbol || broker.tradingsymbol || '').replace(/-EQ$/, ''),
      side: String(broker.transaction_type).toUpperCase() === 'SELL' ? 'SELL' : 'BUY', quantity, price: Number(broker.average_price) || Number(broker.price) || 0,
      executedPrice: Number(broker.average_price) || undefined, filledQuantity: filled, bookedQuantity: 0, charges: 0,
      status: mapBrokerStatus(broker.status, filled, quantity), mode: 'LIVE', tag: String(broker.tag || `EXT-${broker.order_id}`), createdAt: new Date().toISOString(), reason: opts.reason || 'RECOVERED_FROM_BROKER', positionId: opts.positionId,
    };
    this.store.updateBook(b => b.orders.unshift(order));
    this.store.log('WARN', 'reconcile', `Adopted unknown broker order ${order.brokerOrderId} (${order.tag}, ${order.side} ${filled}/${quantity})`);
    return order;
  }

  isActive = isActive;
}
