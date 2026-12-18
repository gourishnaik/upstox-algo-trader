import { Injectable } from '@nestjs/common';
import { parseUpstoxCandles } from './backtest/history';
import { LIVE_CONFIRMATION_PHRASE } from './config';
import { Candle, QuoteSnapshot, Side } from './domain';
import { StoreService } from './store.service';

export class BrokerError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) { super(message); }
}

/**
 * Thin Upstox REST client. It never changes positions or cash; ExecutionService does that.
 * GETs are retried with backoff on network errors, 429 and 5xx. Order placement is never
 * retried here: a retry could duplicate an order, so callers check the order book by tag.
 */
@Injectable()
export class UpstoxService {
  private readonly base = 'https://api.upstox.com';
  private readonly orderBase = 'https://api-hft.upstox.com';
  constructor(private store: StoreService) {}

  token() {
    const s = this.store.get();
    if (s.accessToken && !(s.tokenIssuedAt && Date.now() < UpstoxService.expiresAt(s.tokenIssuedAt))) this.expireSession('Upstox session expired (daily 03:30 IST reset); reconnect');
    return this.store.get().accessToken || '';
  }
  /** Upstox access tokens are valid until the next 03:30 IST (22:00 UTC) after issue. */
  static expiresAt(issuedAt: string) {
    const issued = new Date(issuedAt), expiry = Date.UTC(issued.getUTCFullYear(), issued.getUTCMonth(), issued.getUTCDate(), 22, 0, 0);
    return expiry > issued.getTime() ? expiry : expiry + 86400000;
  }
  private expireSession(message: string) {
    this.store.update(s => { delete s.accessToken; delete s.tokenIssuedAt; });
    this.store.log('WARN', 'auth', message);
  }

  authUrl(state: string) {
    const p = new URLSearchParams({ response_type: 'code', client_id: process.env.UPSTOX_API_KEY || '', redirect_uri: process.env.UPSTOX_REDIRECT_URI || '', state });
    return `${this.base}/v2/login/authorization/dialog?${p}`;
  }
  async exchangeCode(code: string) {
    const body = new URLSearchParams({ code, client_id: process.env.UPSTOX_API_KEY || '', client_secret: process.env.UPSTOX_API_SECRET || '', redirect_uri: process.env.UPSTOX_REDIRECT_URI || '', grant_type: 'authorization_code' });
    const r = await fetch(`${this.base}/v2/login/authorization/token`, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(15000) });
    const data: any = await r.json();
    if (!r.ok) throw new BrokerError(data?.errors?.[0]?.message || 'Token exchange failed', r.status);
    this.store.update(s => { s.accessToken = data.access_token; s.tokenIssuedAt = new Date().toISOString(); delete s.oauthState; });
    return data;
  }

  /**
   * Last line of defence against real orders: every request that is not a GET creates, changes or
   * cancels an order and is refused here unless live trading is on. PAPER never gets through.
   * LIVE needs the confirmation phrase, and LIVE_TRADING_ENABLED=false switches it off too; an
   * order that already rests at the broker can still be cancelled in LIVE.
   */
  static assertOrdersAllowed(method: string, env: NodeJS.ProcessEnv = process.env) {
    if ((env.TRADING_MODE || 'PAPER').trim().toUpperCase() !== 'LIVE') throw new BrokerError('Blocked: paper trading never sends orders to the broker', 403);
    if (method === 'DELETE') return;
    if (['false', '0', 'no', 'off'].includes((env.LIVE_TRADING_ENABLED || '').trim().toLowerCase())) throw new BrokerError('Blocked: LIVE_TRADING_ENABLED is false', 403);
    if ((env.LIVE_TRADING_CONFIRMATION || '').trim() !== LIVE_CONFIRMATION_PHRASE) throw new BrokerError('Blocked: LIVE_TRADING_CONFIRMATION is not set', 403);
  }

  private async api(path: string, init: RequestInit = {}, base = this.base) {
    const method = String(init.method || 'GET').toUpperCase();
    if (method !== 'GET') UpstoxService.assertOrdersAllowed(method);
    const token = this.token();
    if (!token) throw new BrokerError('Upstox is not authenticated', 401);
    const attempts = method === 'GET' ? 3 : 1;
    let last: Error | undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
        if (r.status === 401) { this.expireSession('Upstox rejected the access token; reconnect'); throw new BrokerError('Upstox is not authenticated', 401); }
        const data: any = await r.json().catch(() => ({}));
        if (r.ok && data.status !== 'error') return data.data;
        const error = new BrokerError(data?.errors?.[0]?.message || `Upstox HTTP ${r.status}`, r.status, data?.errors?.[0]?.errorCode || data?.errors?.[0]?.error_code);
        if (r.status < 500 && r.status !== 429) throw error;
        last = error;
      } catch (error) {
        last = error as Error;
        if (error instanceof BrokerError && error.status && error.status < 500 && error.status !== 429) throw error;
      }
      if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt));
    }
    throw last || new BrokerError('Upstox API request failed');
  }

  profile() { return this.api('/v2/user/profile'); }
  funds() { return this.api('/v3/user/get-funds-and-margin'); }
  /** Cash the broker reports as available to trade. */
  async brokerCash() {
    const data = await this.funds();
    const cash = Number(data?.available_to_trade?.cash_available_to_trade?.total ?? data?.equity?.available_margin);
    if (!Number.isFinite(cash) || cash < 0) throw new BrokerError('Upstox available cash is unavailable');
    return cash;
  }
  holdings() { return this.api('/v2/portfolio/long-term-holdings'); }
  positions() { return this.api('/v2/portfolio/short-term-positions'); }
  mutualFundHoldings() { return this.api('/v2/mf/holdings'); }
  orders(): Promise<any[]> { return this.api('/v2/order/retrieve-all').then(x => (Array.isArray(x) ? x : [])); }
  orderDetails(orderId: string) { return this.api(`/v2/order/details?order_id=${encodeURIComponent(orderId)}`); }
  cancelOrder(orderId: string) { return this.api(`/v3/order/cancel?order_id=${encodeURIComponent(orderId)}`, { method: 'DELETE' }, this.orderBase); }
  marketHolidays() { return this.api('/v2/market/holidays'); }

  async candles(key: string, from: string, to: string): Promise<Candle[]> {
    const data = await this.api(`/v3/historical-candle/${encodeURIComponent(key)}/days/1/${to}/${from}`);
    return parseUpstoxCandles(data?.candles);
  }

  /**
   * Full market quotes keyed by instrument key, with the exchange's last trade time so stale
   * prices can be detected. Previous close is derived from last price minus net change.
   */
  async quotes(keys: string[]): Promise<Record<string, QuoteSnapshot>> {
    if (!keys.length) return {};
    const fetchedAt = new Date().toISOString();
    const raw = await this.api(`/v2/market-quote/quotes?instrument_key=${keys.map(encodeURIComponent).join(',')}`);
    const out: Record<string, QuoteSnapshot> = {};
    for (const [name, value] of Object.entries(raw || {})) {
      const item: any = value;
      const key = item.instrument_token || item.instrument_key || name;
      const price = Number(item.last_price);
      if (!Number.isFinite(price) || price <= 0) continue;
      const netChange = Number(item.net_change);
      const ltt = Number(item.last_trade_time);
      const tradeTime = Number.isFinite(ltt) && ltt > 0 ? new Date(ltt).toISOString() : item.timestamp ? new Date(item.timestamp).toISOString() : undefined;
      const num = (x: unknown) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : undefined; };
      out[key] = { price, prevClose: Number.isFinite(netChange) ? price - netChange : undefined, open: num(item.ohlc?.open), bid: num(item.depth?.buy?.[0]?.price), ask: num(item.depth?.sell?.[0]?.price), tradeTime, fetchedAt };
    }
    return out;
  }

  async brokerage(instrumentKey: string, quantity: number, side: Side, price: number) {
    const q = new URLSearchParams({ instrument_token: instrumentKey, quantity: String(quantity), product: 'D', transaction_type: side, price: String(price) });
    const data = await this.api(`/v2/charges/brokerage?${q}`);
    const charges = data?.charges || {};
    const dp = side === 'SELL' && process.env.INCLUDE_DP_CHARGE !== 'false' ? Number(charges.dp_plan?.min_expense || 0) : 0;
    const total = Number(charges.total || 0) + dp;
    if (!Number.isFinite(total) || total < 0) throw new BrokerError('Upstox returned invalid charges');
    return total;
  }

  /**
   * Places a single-leg GTT that sells `quantity` (delivery) once the price falls to
   * `triggerPrice`: a stop-loss resting at the broker, valid while the engine is offline.
   * Never retried here. Returns the GTT id.
   */
  async placeGttStop(input: { instrumentKey: string; quantity: number; triggerPrice: number }) {
    const data: any = await this.api('/v3/order/gtt/place', {
      method: 'POST',
      body: JSON.stringify({ type: 'SINGLE', quantity: input.quantity, product: 'D', instrument_token: input.instrumentKey, transaction_type: 'SELL', rules: [{ strategy: 'ENTRY', trigger_type: 'BELOW', trigger_price: input.triggerPrice }] }),
    });
    const id = data?.gtt_order_ids?.[0] ?? data?.gtt_order_id;
    if (!id) throw new BrokerError('Upstox accepted the GTT but returned no id');
    return String(id);
  }
  /** Moves an untriggered GTT stop. Returns the GTT id the broker reports (normally unchanged). */
  async modifyGttStop(input: { gttId: string; quantity: number; triggerPrice: number }) {
    const data: any = await this.api('/v3/order/gtt/modify', {
      method: 'PUT',
      body: JSON.stringify({ type: 'SINGLE', quantity: input.quantity, gtt_order_id: input.gttId, rules: [{ strategy: 'ENTRY', trigger_type: 'BELOW', trigger_price: input.triggerPrice }] }),
    });
    return String(data?.gtt_order_ids?.[0] ?? data?.gtt_order_id ?? input.gttId);
  }
  cancelGtt(gttId: string) { return this.api('/v3/order/gtt/cancel', { method: 'DELETE', body: JSON.stringify({ gtt_order_id: gttId }) }); }
  /** GTT details, or undefined if the broker no longer lists it (completed GTTs are not returned). */
  async gttDetails(gttId: string): Promise<any | undefined> {
    const data = await this.api(`/v3/order/gtt?gtt_order_id=${encodeURIComponent(gttId)}`);
    return Array.isArray(data) ? data[0] : data || undefined;
  }

  /** Places a delivery MARKET order and returns the broker order id. Never retried. */
  async placeMarketOrder(input: { instrumentKey: string; side: Side; quantity: number; tag: string }) {
    const data: any = await this.api('/v3/order/place', {
      method: 'POST',
      body: JSON.stringify({ quantity: input.quantity, product: 'D', validity: 'DAY', price: 0, tag: input.tag, instrument_token: input.instrumentKey, order_type: 'MARKET', transaction_type: input.side, disclosed_quantity: 0, trigger_price: 0, is_amo: false, slice: false, market_protection: -1 }),
    }, this.orderBase);
    const id = data?.order_ids?.[0] || data?.order_id;
    if (!id) throw new BrokerError('Upstox accepted the order but returned no order id');
    return String(id);
  }
}
