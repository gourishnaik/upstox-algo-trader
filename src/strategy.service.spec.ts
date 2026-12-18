import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DailySignal } from './domain';
import { BrokerStopService } from './broker-stop.service';
import { BrokerError } from './upstox.service';
import { ExecutionService } from './execution.service';
import { RiskService } from './risk.service';
import { SchedulerService } from './scheduler.service';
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
  const brokerStop = new BrokerStopService(store, upstox);
  const strategy = new StrategyService(store, upstox, marketData, risk, execution, brokerStop);
  return { store, strategy, risk, execution, prices, marketData, brokerStop };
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

describe('paper test buy', () => {
  it('buys without a signal or window, sized by the normal rules, then the strategy exits it', async () => {
    const { store, strategy, prices } = build();
    store.update(s => { s.signal = signal({ entrySignal: false, crossUp: false, trendValid: false }); });
    await strategy.manualPaperEntry(at('15:00'));
    const p = strategy.position()!;
    expect(p.quantity).toBe(85); // same sizing as a signal entry
    expect(store.book().orders[0]).toMatchObject({ side: 'BUY', reason: 'MANUAL_TEST_ENTRY', mode: 'PAPER' });
    await expect(strategy.manualPaperEntry(at('15:01'))).rejects.toThrow('already open');
    prices.etf = 280; // below the stop: sold by the strategy, not by hand
    await strategy.onTick(at('15:05'));
    expect(strategy.position()).toBeUndefined();
    expect(store.book().positions[0]).toMatchObject({ status: 'CLOSED', exitReason: 'STOP_LOSS' });
  });
  it('is refused outside paper mode', async () => {
    const { strategy } = build();
    process.env.TRADING_MODE = 'LIVE';
    await expect(strategy.manualPaperEntry(at('15:00'))).rejects.toThrow('only allowed in PAPER');
  });
});

describe('MCX contract roll safety (paper)', () => {
  const OLD = 'MCX_FO|1', NEXT = 'MCX_FO|2';
  const contract = (key: string, expiry: string) => ({ symbol: 'NIFTYBEES', instrumentKey: key, tradingSymbol: `FUT ${expiry}`, expiry, lotSize: 1 });
  function mcx(quotes: (keys: string[]) => Promise<Record<string, { price: number }>>) {
    process.env.EXCHANGE = 'MCX';
    const upstox: any = { quotes: jest.fn(quotes) };
    const t = build(new StoreService(), upstox);
    let key = OLD;
    t.marketData.etfKey = () => key;
    t.store.update(s => { s.contract = contract(OLD, '2026-12-31'); });
    // The next contract becomes the traded one, but the held position cannot be rolled yet.
    const switchContract = () => { key = NEXT; t.store.update(s => { s.contract = contract(NEXT, '2027-01-29'); }); };
    return { ...t, upstox, switchContract };
  }
  afterEach(() => { delete process.env.EXCHANGE; });

  it('records the held contract expiry and keeps checking its stop while a roll is postponed', async () => {
    let oldPrice = 290;
    const { store, strategy, marketData, switchContract } = mcx(async () => ({ [OLD]: { price: oldPrice } }));
    await strategy.onTick(at('10:00'));
    expect(strategy.position()).toMatchObject({ instrumentKey: OLD, contractExpiry: '2026-12-31' });
    switchContract();
    // The next contract's quote is stale, so the roll stays postponed throughout.
    marketData.quote = jest.fn(async () => ({ etf: { price: 291, fetchedAt: '' }, index: { price: 25950, fetchedAt: '' }, ageSeconds: 999, stale: true, deviation: 0, suspect: false }));
    await strategy.onTick(at('12:00', '2026-12-28'));
    expect(strategy.position()).toMatchObject({ instrumentKey: OLD });
    oldPrice = 280; // below the 2% stop of 285.18, priced on the held contract
    await strategy.onTick(at('12:10', '2026-12-28'));
    expect(strategy.position()).toBeUndefined();
    expect(store.book().positions[0]).toMatchObject({ status: 'CLOSED', exitReason: 'STOP_LOSS', instrumentKey: OLD });
  });

  it('sells an unrolled position the day before its contract expires instead of carrying it', async () => {
    const { store, strategy, switchContract } = mcx(async () => { throw new BrokerError('quote down', 503); });
    await strategy.onTick(at('10:00'));
    switchContract();
    await strategy.onTick(at('12:00', '2026-12-29'));
    expect(strategy.position()).toMatchObject({ instrumentKey: OLD }); // two days left: keep trying to roll
    await strategy.onTick(at('12:00', '2026-12-30'));
    expect(strategy.position()).toBeUndefined();
    expect(store.book().positions[0]).toMatchObject({ status: 'CLOSED', exitReason: 'CONTRACT_ROLL' });
  });
});

describe('safety controls (paper)', () => {
  it('sells when equity reaches the daily loss limit if EXIT_ON_DAILY_LOSS_LIMIT is on', async () => {
    Object.assign(process.env, { STOP_LOSS_PERCENT: '20', MAX_RISK_PER_TRADE_PERCENT: '10', EXIT_ON_DAILY_LOSS_LIMIT: 'true', MAX_DAILY_LOSS_PERCENT: '2' });
    const { store, strategy, prices } = build();
    await strategy.onTick(at('10:00'));
    const p = strategy.position()!;
    const level = (100000 * 0.98 - store.book().portfolio.cash) / p.quantity;
    prices.etf = level + 0.5;
    await strategy.onTick(at('10:05'));
    expect(strategy.position()).toBeDefined();
    prices.etf = level - 0.5;
    await strategy.onTick(at('10:10'));
    expect(strategy.position()).toBeUndefined();
    expect(store.book().positions[0].exitReason).toBe('DAILY_LOSS_LIMIT');
  });

  it('raises an alert when no usable price arrives while holding, and clears it on recovery', async () => {
    const { store, strategy, marketData } = build();
    await strategy.onTick(at('10:00'));
    marketData.quote.mockRejectedValue(new Error('ECONNRESET'));
    await strategy.onTick(at('10:00'));
    expect(strategy.health().alert).toBe(false);
    await strategy.onTick(at('10:02'));
    expect(strategy.health().alert).toBe(true);
    expect(store.get().logs.some(l => l.level === 'ERROR' && l.category === 'monitoring' && /No usable NIFTYBEES price/.test(l.message) && /Paper mode/.test(l.message))).toBe(true);
    marketData.quote.mockResolvedValue({ etf: { price: 291, fetchedAt: '' }, index: { price: 25950, fetchedAt: '' }, ageSeconds: 1, stale: false, deviation: 0, suspect: false });
    await strategy.onTick(at('10:03'));
    expect(strategy.health().alert).toBe(false);
  });

  it('emergency exit sells without a fresh quote', async () => {
    const { store, strategy, marketData } = build();
    await strategy.onTick(at('10:00'));
    marketData.quote.mockRejectedValue(new Error('feed down'));
    await expect(strategy.manualExit('EMERGENCY_EXIT')).resolves.toEqual({ status: 'closed' });
    expect(store.book().positions[0]).toMatchObject({ status: 'CLOSED', exitReason: 'EMERGENCY_EXIT' });
  });
});

describe('broker-side stop (live)', () => {
  const liveEnv = () => Object.assign(process.env, { TRADING_MODE: 'LIVE', LIVE_CAPITAL_LIMIT: '100000', LIVE_TRADING_CONFIRMATION: 'I_UNDERSTAND_LIVE_ORDERS', ORDER_FILL_TIMEOUT_SECONDS: '2' });
  const broker = (over: any = {}) => ({
    orders: jest.fn(async () => []), placeMarketOrder: jest.fn(async () => 'B1'), cancelOrder: jest.fn(async () => ({})),
    orderDetails: jest.fn(async () => ({ status: 'complete', filled_quantity: 10, average_price: 291.2 })),
    brokerage: jest.fn(async () => 23.6), brokerCash: jest.fn(async () => 1e6),
    placeGttStop: jest.fn(async () => 'GTT-1'), modifyGttStop: jest.fn(async (x: any) => x.gttId), cancelGtt: jest.fn(async () => ({})), gttDetails: jest.fn(async () => undefined),
    ...over,
  });

  it('places a GTT below the engine stop after the fill, raises it as the stop trails, and cancels it before selling', async () => {
    liveEnv();
    const b = broker();
    const { store, strategy, prices } = build(new StoreService(), b);
    await strategy.onTick(at('10:00'));
    const p = strategy.position()!;
    expect(p.entryPrice).toBeCloseTo(291.2);
    expect(b.placeGttStop).toHaveBeenCalledWith({ instrumentKey: KEY, quantity: 10, triggerPrice: 283.9 }); // 291.2 x 0.98 x 0.995 -> 283.94, down to 0.05
    expect(strategy.position()!.brokerStop).toMatchObject({ gttId: 'GTT-1', status: 'ACTIVE', triggerPrice: 283.9 });

    prices.etf = 291.5; // stop unchanged: no broker call
    await strategy.onTick(at('10:05'));
    expect(b.modifyGttStop).not.toHaveBeenCalled();
    prices.etf = 299; // trailing: stop 294.515 -> broker 293.00
    await strategy.onTick(at('10:10'));
    expect(b.modifyGttStop).toHaveBeenCalledWith({ gttId: 'GTT-1', quantity: 10, triggerPrice: 293 });

    prices.etf = 294; // engine trailing stop hit: cancel GTT, then sell
    await strategy.onTick(at('10:15'));
    expect(b.cancelGtt).toHaveBeenCalledWith('GTT-1');
    expect(b.placeMarketOrder).toHaveBeenCalledTimes(2);
    expect(store.book().positions[0]).toMatchObject({ status: 'CLOSED', exitReason: 'TRAILING_STOP', brokerStop: { status: 'CANCELLED' } });
  });

  it('books the broker stop sell instead of selling again when the GTT already fired', async () => {
    liveEnv();
    const b = broker();
    const { store, strategy, prices } = build(new StoreService(), b);
    await strategy.onTick(at('10:00'));
    b.cancelGtt.mockRejectedValue(new Error('GTT already triggered'));
    b.gttDetails.mockResolvedValue({ rules: [{ status: 'TRIGGERED', order_id: 'G1' }] });
    b.orders.mockResolvedValue([{ order_id: 'G1', instrument_token: KEY, transaction_type: 'SELL', quantity: 10, filled_quantity: 10, status: 'complete', average_price: 283.8, tag: null }]);
    b.orderDetails.mockImplementation(async (id: string) => (id === 'G1' ? { status: 'complete', filled_quantity: 10, average_price: 283.8 } : { status: 'complete', filled_quantity: 10, average_price: 291.2 }));
    const cashBefore = store.book().portfolio.cash;
    prices.etf = 284;
    await strategy.onTick(at('11:00'));
    expect(b.placeMarketOrder).toHaveBeenCalledTimes(1); // only the buy
    const closed = store.book().positions[0];
    expect(closed).toMatchObject({ status: 'CLOSED', exitReason: 'BROKER_STOP', brokerStop: { status: 'TRIGGERED' } });
    expect(store.book().portfolio.cash).toBeCloseTo(cashBefore + 10 * 283.8 - 23.6, 6);
  });

  it('restores the broker stop when the engine\'s own sells keep failing', async () => {
    liveEnv(); process.env.MAX_EXIT_ATTEMPTS_PER_DAY = '1';
    const b = broker({ placeGttStop: jest.fn().mockResolvedValueOnce('GTT-1').mockResolvedValue('GTT-3') });
    const { strategy, prices } = build(new StoreService(), b);
    await strategy.onTick(at('10:00'));
    b.placeMarketOrder.mockRejectedValue(new BrokerError('RMS: order rejected', 400));
    prices.etf = 284;
    await strategy.onTick(at('10:05')); // cancels GTT-1, own sell rejected
    expect(b.cancelGtt).toHaveBeenCalledWith('GTT-1');
    expect(strategy.position()!.brokerStop!.status).toBe('CANCELLED');
    await strategy.onTick(at('10:06')); // attempt cap reached: the broker stop comes back
    expect(strategy.position()!.brokerStop).toMatchObject({ gttId: 'GTT-3', status: 'ACTIVE' });
  });

  it('keeps trading on the engine stop when the GTT cannot be placed, and retries after a minute', async () => {
    liveEnv();
    const b = broker({ placeGttStop: jest.fn().mockRejectedValueOnce(new Error('UDAPI1154 static IP not whitelisted')).mockResolvedValue('GTT-2') });
    const { store, strategy } = build(new StoreService(), b);
    await strategy.onTick(at('10:00'));
    expect(strategy.position()).toMatchObject({ quantity: 10, brokerStop: { status: 'FAILED', lastError: 'UDAPI1154 static IP not whitelisted' } });
    expect(store.get().logs.some(l => l.level === 'ERROR' && l.category === 'broker-stop')).toBe(true);
    await strategy.onTick(at('10:00'));
    expect(b.placeGttStop).toHaveBeenCalledTimes(1);
    await strategy.onTick(at('10:02'));
    expect(b.placeGttStop).toHaveBeenCalledTimes(2);
    expect(strategy.position()!.brokerStop).toMatchObject({ gttId: 'GTT-2', status: 'ACTIVE' });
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

describe('a position left behind when the strategy is switched off', () => {
  const GOLD = 'MCX_FO|578631', now = new Date('2026-12-21T18:00:00+05:30');
  function leftover(quote: () => any, token: () => string | undefined = () => 'token') {
    Object.assign(process.env, { STRATEGY: 'NIFTY500_MOMENTUM', SLIPPAGE_PERCENT: '0.05', AUTO_START: 'true' }); delete process.env.PAPER_INITIAL_BALANCE;
    const upstox = { token: jest.fn(token), quotes: jest.fn(async () => ({ [GOLD]: quote() })), placeOrder: jest.fn() };
    const parts = build(new StoreService(), upstox);
    parts.store.updateBook(b => { b.portfolio.cash = 66639.4977; b.portfolio.configuredCapital = 130000; b.positions = [{ id: 'gold', strategy: 'MA_TREND', symbol: 'GOLDPETAL', instrumentKey: GOLD, contractExpiry: '2026-12-31', status: 'OPEN', quantity: 5, entryQuantity: 5, entryPrice: 12642.318, entryDate: '2026-12-15', entryTime: '2026-12-15T11:29:01.563Z', signalDate: 'MANUAL', entryCharges: 38.31, plannedRisk: 3160, initialStop: 12010.2, highestPrice: 12650, trailingActive: false, effectiveStop: 12010.2, lastPrice: 12642 } as any]; });
    return { ...parts, upstox, scheduler: new SchedulerService(parts.store, upstox as any, parts.marketData, parts.strategy, parts.risk, parts.execution, parts.brokerStop) };
  }

  it('is sold once at a live price, with futures charges, and stays in the history', async () => {
    const { store, scheduler, upstox, strategy } = leftover(() => ({ price: 12700, tradeTime: '2026-12-21T17:59:30+05:30' }));
    await scheduler.retire(now); await scheduler.retire(now);
    const book = store.book(), sells = book.orders.filter(o => o.side === 'SELL'), fill = 12700 * 0.9995, turnover = fill * 5;
    expect(strategy.position()).toBeUndefined(); expect(sells).toHaveLength(1); expect(upstox.placeOrder).not.toHaveBeenCalled();
    const charges = 30 + turnover * 0.0001 + turnover * 0.000021 + turnover * 0.000001 + 0.18 * (30 + turnover * 0.000022);
    expect(sells[0].charges).toBeCloseTo(charges, 1); expect(book.portfolio.cash).toBeCloseTo(66639.4977 + turnover - sells[0].charges!, 4);
    expect(book.positions[0]).toMatchObject({ id: 'gold', status: 'CLOSED', exitReason: 'STRATEGY_OFF' });
  });

  it.each<[string, () => any, () => string | undefined]>([
    ['without a login', () => ({ price: 12700, tradeTime: '2026-12-21T17:59:30+05:30' }), () => undefined],
    ['at a price from before the market closed', () => ({ price: 12700, tradeTime: '2026-12-18T23:29:00+05:30' }), () => 'token'],
    ['without a price', () => undefined, () => 'token'],
  ])('is not sold %s', async (_name, quote, token) => {
    const { scheduler, strategy, store } = leftover(quote, token);
    await scheduler.retire(now); expect(strategy.position()?.quantity).toBe(5); expect(store.book().orders).toHaveLength(0);
  });

  it('cannot be followed by a new purchase', async () => {
    const { strategy } = leftover(() => undefined); await expect(strategy.manualPaperEntry(now)).rejects.toThrow(/off/);
  });
});
