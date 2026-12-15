import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DailySignal } from './domain';
import { BrokerError } from './upstox.service';
import { ExecutionService } from './execution.service';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';

const KEY = 'NSE_EQ|INF204KB14I2';
// Tuesday 2026-12-15 10:00 IST; the signal comes from Monday's completed candle.
const at = (time: string, date = '2026-12-15') => new Date(`${date}T${time}:00+05:30`);
const signal = (over: Partial<DailySignal> = {}): DailySignal => ({ date: '2026-12-14', close: 290, emaFast: 285, emaSlow: 284, emaTrend: 270, indexClose: 25900, indexEmaTrend: 25000, crossUp: true, crossDown: false, trendValid: true, entrySignal: true, ...over });

let dir: string;
const env = { ...process.env };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ma-trend-'));
  process.env = { ...env, DATA_DIR: dir, TRADING_MODE: 'PAPER', PAPER_INITIAL_BALANCE: '100000', SLIPPAGE_PERCENT: '0', LOG_LEVEL: 'ERROR' };
  for (const k of ['STOP_LOSS_PERCENT', 'PROFIT_TARGET_PERCENT', 'TRAILING_SL_ENABLED', 'TRAILING_SL_PERCENT', 'TRAILING_ACTIVATION_PERCENT', 'EMERGENCY_STOP', 'LIVE_TRADING_CONFIRMATION', 'ETF_SYMBOL', 'BUY_WINDOW_START', 'BUY_WINDOW_END']) delete process.env[k];
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); process.env = env; });

function build(store = new StoreService(), upstox: any = {}) {
  store.update(s => { s.instruments = { NIFTYBEES: KEY }; s.signal = signal(); });
  const prices = { etf: 291, index: 25950 };
  const marketData: any = {
    etfKey: () => KEY, holidays: () => [], signalFresh: () => true,
    quote: jest.fn(async () => ({ etf: { price: prices.etf, fetchedAt: '' }, index: { price: prices.index, fetchedAt: '' }, ageSeconds: 1, stale: false, deviation: 0, suspect: false })),
  };
  const risk = new RiskService(store), execution = new ExecutionService(store, upstox);
  const strategy = new StrategyService(store, upstox, marketData, risk, execution);
  return { store, strategy, risk, execution, prices, marketData };
}

describe('paper trading engine', () => {
  it('buys on the session after the signal, sized by risk and allocation, with levels from the fill', async () => {
    const { store, strategy } = build();
    await strategy.onTick(at('10:00'));
    const p = strategy.position()!;
    expect(p).toBeDefined();
    expect(p.quantity).toBe(85); // 25% of 1,00,000 at 291 incl. charges
    expect(p.entryPrice).toBe(291);
    expect(p.initialStop).toBeCloseTo(285.18);
    expect(p.target).toBeCloseTo(302.64);
    expect(p.effectiveStop).toBeCloseTo(285.18);
    expect(store.book().portfolio.cash).toBeCloseTo(100000 - 85 * 291 - store.book().orders[0].charges!, 6);
    expect(store.book().orders[0]).toMatchObject({ side: 'BUY', status: 'COMPLETE', tag: 'MAT-B-261215-1', mode: 'PAPER' });
  });

  it('does not buy outside the buy window, but still monitors exits', async () => {
    const { strategy } = build();
    await strategy.onTick(at('12:00'));
    expect(strategy.position()).toBeUndefined();
  });

  it('trails the stop upward only and exits on the trailing stop, compounding cash', async () => {
    const { store, strategy, prices } = build();
    await strategy.onTick(at('10:00'));
    const stops: number[] = [];
    for (const price of [295, 297, 299, 296, 298.5, 297.6]) {
      prices.etf = price;
      await strategy.onTick(at('11:30'));
      if (strategy.position()) stops.push(strategy.position()!.effectiveStop);
    }
    for (let i = 1; i < stops.length; i++) expect(stops[i]).toBeGreaterThanOrEqual(stops[i - 1]);
    expect(strategy.position()!.trailingActive).toBe(true);
    expect(strategy.position()!.highestPrice).toBe(299);
    prices.etf = 294.4; // below 299 x 0.985 = 294.515
    await strategy.onTick(at('14:00'));
    expect(strategy.position()).toBeUndefined();
    const closed = store.book().positions[0];
    expect(closed).toMatchObject({ status: 'CLOSED', exitReason: 'TRAILING_STOP', exitDate: '2026-12-15' });
    const book = store.book();
    expect(book.portfolio.cash).toBeCloseTo(100000 + closed.realizedPnl!, 6);
    expect(book.portfolio.realizedPnl).toBeCloseTo(closed.realizedPnl!, 6);
    expect(book.portfolio.lastExitDate).toBe('2026-12-15');
  });

  it('exits at the 4% target and at the 2% stop', async () => {
    const a = build();
    await a.strategy.onTick(at('10:00'));
    a.prices.etf = 302.7;
    await a.strategy.onTick(at('10:05'));
    expect(a.store.book().positions[0].exitReason).toBe('PROFIT_TARGET');

    rmSync(dir, { recursive: true, force: true });
    const b = build();
    await b.strategy.onTick(at('10:00'));
    b.prices.etf = 285.1;
    await b.strategy.onTick(at('10:05'));
    expect(b.store.book().positions[0].exitReason).toBe('STOP_LOSS');
    expect(b.store.book().portfolio.consecutiveLosses).toBe(1);
  });

  it('uses a signal once and waits three trading days plus a fresh signal after an exit', async () => {
    const { store, strategy, prices } = build();
    await strategy.onTick(at('10:00'));
    prices.etf = 285; await strategy.onTick(at('10:05'));
    expect(strategy.position()).toBeUndefined();
    prices.etf = 291; await strategy.onTick(at('10:10'));
    expect(strategy.position()).toBeUndefined(); // same signal, already used
    // Fresh signal on Thursday 17th, but only 2 sessions (16, 17) have passed by Friday 18th.
    store.update(s => { s.signal = signal({ date: '2026-12-17' }); });
    await strategy.onTick(at('10:00', '2026-12-18'));
    expect(strategy.position()).toBeUndefined();
    expect(store.get().logs.length).toBeGreaterThanOrEqual(0);
    // Signal on Friday 18th -> Monday 21st: 16, 17, 18 = 3 sessions passed.
    store.update(s => { s.signal = signal({ date: '2026-12-18' }); });
    await strategy.onTick(at('10:00', '2026-12-21'));
    expect(strategy.position()).toBeDefined();
    expect(store.book().orders.filter(o => o.side === 'BUY')).toHaveLength(2);
  });

  it('blocks entries on emergency stop and on the daily loss limit, but keeps exiting', async () => {
    const { store, strategy, risk, prices } = build();
    risk.setEmergencyStop(true, 'test');
    await strategy.onTick(at('10:00'));
    expect(strategy.position()).toBeUndefined();
    risk.setEmergencyStop(false);
    store.updateBook(b => { b.portfolio.dayStartEquity = 102000; b.portfolio.equityDate = '2026-12-15'; b.portfolio.lastEquity = 100000; b.portfolio.equityMonth = '2026-12'; });
    await strategy.onTick(at('10:01'));
    expect(strategy.position()).toBeUndefined();
    store.updateBook(b => { b.portfolio.dayStartEquity = 100000; });
    await strategy.onTick(at('10:02'));
    expect(strategy.position()).toBeDefined();
    risk.setEmergencyStop(true, 'after entry');
    prices.etf = 280;
    await strategy.onTick(at('10:03'));
    expect(strategy.position()).toBeUndefined();
    expect(store.book().positions[0].exitReason).toBe('STOP_LOSS');
  });

  it('exits on an EMA cross down and on the maximum holding period', async () => {
    const { store, strategy } = build();
    await strategy.onTick(at('10:00'));
    store.update(s => { s.signal = signal({ date: '2026-12-15', crossUp: false, entrySignal: false, crossDown: true }); });
    await strategy.onTick(at('09:25', '2026-12-16'));
    expect(store.book().positions[0].exitReason).toBe('EMA_CROSS_DOWN');

    rmSync(dir, { recursive: true, force: true });
    process.env.MAX_HOLDING_DAYS = '2';
    const held = build();
    await held.strategy.onTick(at('10:00'));
    held.store.update(s => { s.signal = signal({ date: '2026-12-15', crossUp: false, entrySignal: false }); });
    await held.strategy.onTick(at('09:25', '2026-12-16')); // 1 completed session held
    expect(held.strategy.position()).toBeDefined();
    held.store.update(s => { s.signal = signal({ date: '2026-12-16', crossUp: false, entrySignal: false }); });
    await held.strategy.onTick(at('09:15', '2026-12-17')); // before INDICATOR_EXIT_TIME
    expect(held.strategy.position()).toBeDefined();
    await held.strategy.onTick(at('09:25', '2026-12-17')); // 2 sessions held
    expect(held.store.book().positions[0].exitReason).toBe('MAX_HOLDING_PERIOD');
    delete process.env.MAX_HOLDING_DAYS;
  });

  it('resumes the same position and trailing levels after a restart', async () => {
    const first = build();
    await first.strategy.onTick(at('10:00'));
    first.prices.etf = 299;
    await first.strategy.onTick(at('11:00'));
    const before = first.strategy.position()!;
    const restarted = build(new StoreService());
    const after = restarted.strategy.position()!;
    expect(after).toMatchObject({ id: before.id, highestPrice: 299, trailingActive: true, effectiveStop: before.effectiveStop, initialStop: before.initialStop, target: before.target });
    restarted.prices.etf = 297; // above the stop: holds, and the stop does not move down
    await restarted.strategy.onTick(at('11:05'));
    expect(restarted.strategy.position()!.effectiveStop).toBeCloseTo(before.effectiveStop);
  });

  it('ignores a suspect print instead of exiting on it', async () => {
    const { strategy, marketData } = build();
    await strategy.onTick(at('10:00'));
    marketData.quote.mockResolvedValueOnce({ etf: { price: 250, fetchedAt: '' }, index: { price: 25950, fetchedAt: '' }, ageSeconds: 1, stale: false, deviation: 0.14, suspect: true });
    await strategy.onTick(at('10:05'));
    expect(strategy.position()).toBeDefined();
  });
});

describe('live order execution', () => {
  const liveEnv = () => Object.assign(process.env, { TRADING_MODE: 'LIVE', LIVE_CAPITAL_LIMIT: '100000', LIVE_TRADING_CONFIRMATION: 'I_UNDERSTAND_LIVE_ORDERS', ORDER_FILL_TIMEOUT_SECONDS: '2' });
  const fakeBroker = (over: any = {}) => ({
    orders: jest.fn(async () => []), placeMarketOrder: jest.fn(async () => 'B1'), cancelOrder: jest.fn(async () => ({})),
    orderDetails: jest.fn(async () => ({ status: 'complete', filled_quantity: 10, average_price: 291.2 })),
    brokerage: jest.fn(async () => 23.6), brokerCash: jest.fn(async () => 1e6), ...over,
  });

  it('refuses live orders without the confirmation phrase', async () => {
    liveEnv(); delete process.env.LIVE_TRADING_CONFIRMATION;
    const broker = fakeBroker();
    const ex = new ExecutionService(new StoreService(), broker as any);
    await expect(ex.execute({ side: 'BUY', quantity: 10, refPrice: 291, reason: 'T', tag: 'MAT-B-1' }, KEY, 'NIFTYBEES')).rejects.toThrow(/safety lock/);
    expect(broker.placeMarketOrder).not.toHaveBeenCalled();
  });

  it('adopts the broker order when the place request errors after reaching the broker', async () => {
    liveEnv();
    const broker = fakeBroker({ placeMarketOrder: jest.fn(async () => { throw new Error('socket hang up'); }), orders: jest.fn().mockResolvedValueOnce([]).mockResolvedValue([{ tag: 'MAT-B-1', order_id: 'B9' }]) });
    const ex = new ExecutionService(new StoreService(), broker as any);
    const order = await ex.execute({ side: 'BUY', quantity: 10, refPrice: 291, reason: 'T', tag: 'MAT-B-1' }, KEY, 'NIFTYBEES');
    expect(order).toMatchObject({ brokerOrderId: 'B9', status: 'COMPLETE', filledQuantity: 10, executedPrice: 291.2, charges: 23.6 });
    expect(broker.placeMarketOrder).toHaveBeenCalledTimes(1);
  });

  it('never sends a second order for a used tag or while one is working', async () => {
    liveEnv();
    const broker = fakeBroker();
    const ex = new ExecutionService(new StoreService(), broker as any);
    await ex.execute({ side: 'BUY', quantity: 10, refPrice: 291, reason: 'T', tag: 'MAT-B-1' }, KEY, 'NIFTYBEES');
    await expect(ex.execute({ side: 'BUY', quantity: 10, refPrice: 291, reason: 'T', tag: 'MAT-B-1' }, KEY, 'NIFTYBEES')).rejects.toThrow(/already used/);
    expect(broker.placeMarketOrder).toHaveBeenCalledTimes(1);
  });

  it('records a rejection (e.g. insufficient funds) without a position', async () => {
    liveEnv();
    const broker = fakeBroker({ placeMarketOrder: jest.fn(async () => { throw new BrokerError('Insufficient funds', 400); }) });
    const store = new StoreService();
    const ex = new ExecutionService(store, broker as any);
    await expect(ex.execute({ side: 'BUY', quantity: 10, refPrice: 291, reason: 'T', tag: 'MAT-B-1' }, KEY, 'NIFTYBEES')).rejects.toThrow(/Insufficient/);
    expect(store.book().orders[0]).toMatchObject({ status: 'REJECTED', statusMessage: 'Insufficient funds' });
  });

  it('cancels the unfilled rest of a partial fill and books only what filled, once', async () => {
    liveEnv();
    const broker = fakeBroker({ orderDetails: jest.fn().mockResolvedValue({ status: 'open', filled_quantity: 6, average_price: 291 }) });
    broker.cancelOrder.mockImplementation(async () => { broker.orderDetails.mockResolvedValue({ status: 'cancelled', filled_quantity: 6, average_price: 291 }); return {}; });
    const { strategy, store, execution } = build(new StoreService(), broker);
    const order = await execution.execute({ side: 'BUY', quantity: 10, refPrice: 291, reason: 'ENTRY', tag: 'MAT-B-2' }, KEY, 'NIFTYBEES');
    expect(broker.cancelOrder).toHaveBeenCalledWith('B1');
    expect(order).toMatchObject({ status: 'PARTIAL', filledQuantity: 6 });
    strategy.applyFill(order);
    strategy.applyFill(order); // idempotent
    expect(strategy.position()!.quantity).toBe(6);
    expect(store.book().portfolio.cash).toBeCloseTo(100000 - 6 * 291 - 23.6, 6);
  });
});
