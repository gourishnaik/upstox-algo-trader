import { estimateCharges } from '../../core/charges';
import { activeStrategies, loadMomentumConfig } from '../momentum.config';
import { adjustmentFactors } from '../research/dataset';
import { adjustCloses, cashEvents, parseAction, readAnnouncements } from './corporate-actions';
import { affordable, applyCorporateAction, applyProtections, buy, equityOf, executePendingExits, executePendingPurchases, Ledger, markToMarket, newLedger, Quote, rebalance, sell, writeOff } from './portfolio';
import { rankStocks, StockSeries } from './ranking';
import { lastRebalanceDate, lastSessionOfMonth, nextRebalanceDate, nextTradingDay } from './schedule';

const ON = { STRATEGY: 'NIFTY500_MOMENTUM' };
const config = (env: Record<string, string> = {}) => loadMomentumConfig({ ...ON, ...env });
const cfg = config();
/** Cash plus everything paid for the open holdings equals the start capital plus realised profit. */
const expectBalanced = (l: Ledger) => expect(l.cash + l.holdings.reduce((a, h) => a + h.cost + h.entryCharges, 0)).toBeCloseTo(l.initialCapital + l.realizedNet, 4);
const prices = (map: Record<string, number | Quote>) => (s: string) => { const p = map[s]; return p === undefined ? undefined : typeof p === 'number' ? { price: p } : p; };
const pick = (...symbols: string[]) => symbols.map((symbol, i) => ({ symbol, rank: i + 1, score: 3 - i / 10 }));

describe('momentum configuration', () => {
  it('has the specified defaults, with every protection off', () => {
    expect(cfg).toMatchObject({ initialCapital: 100000, maxStocks: 10, shortPeriod: 126, longPeriod: 252, volatilityPeriod: 252, minVolatilityObservations: 240, liquidityFilterPct: 0.1, liquidityMinObservations: 110, rebalanceMonths: [6, 12], stopLossEnabled: false, stopLossPct: 0.15, trailingStopEnabled: false, trailingStopPct: 0.2, portfolioProtectionEnabled: false, maxPortfolioDrawdownPct: 0.15, takeProfitEnabled: false, slippagePct: 0.0005, maxBidAskSpreadPct: 0.005 });
  });
  it('reads the block from the specification', () => {
    const c = config({ TRADING_MODE: 'PAPER', LIVE_TRADING_ENABLED: 'false', MOMENTUM_INITIAL_CAPITAL: '100000', MOMENTUM_MAX_STOCKS: '10', MOMENTUM_SHORT_PERIOD: '126', MOMENTUM_LONG_PERIOD: '252', MOMENTUM_LEVERAGE: '1', MOMENTUM_REBALANCE_MONTHS: '6,12', MOMENTUM_STOP_LOSS_ENABLED: 'false', MOMENTUM_STOP_LOSS_PERCENT: '15', MOMENTUM_SLIPPAGE_PERCENT: '0.05', MOMENTUM_MARKET_OPEN: '09:15' });
    expect(c).toEqual(cfg);
  });
  it.each([[{ TRADING_MODE: 'LIVE' }], [{ LIVE_TRADING_ENABLED: 'true' }], [{ MOMENTUM_LEVERAGE: '5' }], [{ MOMENTUM_REBALANCE_MONTHS: '13' }], [{ MOMENTUM_MAX_STOCKS: 'ten' }], [{ MOMENTUM_STOP_LOSS_ENABLED: 'maybe' }]])('refuses %j', env => { expect(() => config(env as any)).toThrow(/Invalid/); });
  it('names a setting that lost its prefix instead of ignoring it', () => { expect(() => config({ INITIAL_CAPITAL: '1000000' })).toThrow(/MOMENTUM_INITIAL_CAPITAL/); });
  it('leaves the existing strategy in charge when STRATEGY is not set', () => {
    expect(activeStrategies({})).toEqual(['MA_TREND']);
    expect(activeStrategies({ STRATEGY: 'ma_trend, nifty500_momentum' })).toEqual(['MA_TREND', 'NIFTY500_MOMENTUM']);
    expect(() => activeStrategies({ STRATEGY: 'OTHER' })).toThrow();
  });
  it.each(['NIFTY500_MOMENTUM', 'MA_TREND,NIFTY500_MOMENTUM'])('with STRATEGY=%s no setting of the other strategy has any effect', STRATEGY => {
    const other = { STRATEGY, STOP_LOSS_PERCENT: '5', SLIPPAGE_PERCENT: '1', STT_BUY_PERCENT: '0', BROKERAGE_PER_ORDER: '30', MARKET_OPEN: '09:00', MARKET_CLOSE: '23:30', MAX_QUOTE_AGE_SECONDS: '7' };
    expect(config(other)).toEqual(cfg);
    expect(config({ ...other, MOMENTUM_STOP_LOSS_PERCENT: '12' }).stopLossPct).toBeCloseTo(0.12);
  });
});

describe('momentum ranking', () => {
  const small = config({ MOMENTUM_SHORT_PERIOD: '5', MOMENTUM_LONG_PERIOD: '10', MOMENTUM_VOLATILITY_PERIOD: '20', MOMENTUM_MIN_VOLATILITY_OBSERVATIONS: '10', MOMENTUM_LIQUIDITY_PERIOD: '10', MOMENTUM_LIQUIDITY_MIN_OBSERVATIONS: '5', MOMENTUM_LIQUIDITY_FILTER_PERCENT: '25' });
  const sessions = Array.from({ length: 30 }, (_, i) => `2026-01-${String(i + 1).padStart(2, '0')}`);
  const stock = (symbol: string, drift: number, turnover: number, swing = 0.01): StockSeries => ({ symbol, closes: sessions.map((_, i) => 100 * Math.exp(drift * i + (i % 2 ? swing : -swing))), turnover: sessions.map(() => turnover) });

  it('computes returns, annualised volatility, Z-scores and the 50/50 score as specified', () => {
    const stocks = [stock('A', 0.01, 500), stock('B', 0.002, 400), stock('C', -0.004, 300), stock('D', 0.005, 600)], r = rankStocks(sessions, stocks, config({ ...envOf(small), MOMENTUM_LIQUIDITY_FILTER_PERCENT: '0' }));
    const a = r.ranked.find(x => x.symbol === 'A')!, closes = stocks[0].closes as number[], t = 29;
    expect(a.returnShort).toBeCloseTo(closes[t] / closes[t - 5] - 1, 12);
    expect(a.returnLong).toBeCloseTo(closes[t] / closes[t - 10] - 1, 12);
    const logs = Array.from({ length: 20 }, (_, i) => Math.log(closes[t - i] / closes[t - i - 1])), m = logs.reduce((x, y) => x + y) / 20, sd = Math.sqrt(logs.reduce((x, y) => x + (y - m) ** 2, 0) / 19);
    expect(a.volatility).toBeCloseTo(sd * Math.sqrt(252), 12);
    const ratios = r.ranked.map(x => x.ratioShort), mean = ratios.reduce((x, y) => x + y) / 4, dev = Math.sqrt(ratios.reduce((x, y) => x + (y - mean) ** 2, 0) / 3);
    expect(a.zShort).toBeCloseTo((a.ratioShort - mean) / dev, 12);
    for (const x of r.ranked) expect(x.score).toBeCloseTo(0.5 * x.zShort + 0.5 * x.zLong, 12);
    expect(r.ranked.map(x => x.symbol)).toEqual(['A', 'D', 'B', 'C']);
    expect(r.ranked.map(x => x.rank)).toEqual([1, 2, 3, 4]);
  });
  it('drops the least traded stocks before the Z-scores, so they influence nothing', () => {
    const base = [stock('A', 0.01, 500), stock('B', 0.002, 400), stock('D', 0.005, 600)];
    const r = rankStocks(sessions, [...base, stock('WILD', 0.2, 1)], small);
    expect(r.excluded).toEqual([expect.objectContaining({ symbol: 'WILD', reason: expect.stringContaining('Illiquid') })]);
    expect(r.ranked).toEqual(rankStocks(sessions, base, config({ ...envOf(small), MOMENTUM_LIQUIDITY_FILTER_PERCENT: '0' })).ranked);
  });
  it('excludes short history, missing signal candle and flat prices, with the reason', () => {
    const young = stock('YOUNG', 0.01, 500); young.closes.fill(undefined, 0, 24);
    const halted = stock('HALTED', 0.01, 500); halted.closes[29] = undefined;
    const flat: StockSeries = { symbol: 'FLAT', closes: sessions.map(() => 100), turnover: sessions.map(() => 900) };
    const r = rankStocks(sessions, [young, halted, flat, stock('A', 0.01, 500)], small);
    expect(Object.fromEntries(r.excluded.map(e => [e.symbol, e.reason]))).toMatchObject({ YOUNG: expect.stringContaining('Insufficient history'), HALTED: 'No candle on the signal date', FLAT: 'Zero volatility' });
  });
  function envOf(c: typeof small) { return { MOMENTUM_SHORT_PERIOD: String(c.shortPeriod), MOMENTUM_LONG_PERIOD: String(c.longPeriod), MOMENTUM_VOLATILITY_PERIOD: String(c.volatilityPeriod), MOMENTUM_MIN_VOLATILITY_OBSERVATIONS: String(c.minVolatilityObservations), MOMENTUM_LIQUIDITY_PERIOD: String(c.liquidityPeriod), MOMENTUM_LIQUIDITY_MIN_OBSERVATIONS: String(c.liquidityMinObservations) }; }
});

describe('rebalance calendar', () => {
  it('moves the last session of a month in front of weekends and holidays', () => {
    expect(lastSessionOfMonth('2026-12')).toBe('2026-12-31');
    expect(lastSessionOfMonth('2026-12', ['2026-12-31'])).toBe('2026-12-30');
    expect(lastSessionOfMonth('2024-06')).toBe('2024-06-28');
    expect(nextTradingDay('2026-12-31', ['2027-01-01'])).toBe('2027-01-04');
  });
  it('finds the previous and next scheduled dates across the year end', () => {
    expect(lastRebalanceDate('2027-01-15', [6, 12])).toBe('2026-12-31');
    expect(lastRebalanceDate('2026-12-30', [6, 12])).toBe('2026-06-30');
    expect(nextRebalanceDate('2026-12-31', [6, 12])).toBe('2027-06-30');
    expect(nextRebalanceDate('2026-12-18', [6, 12])).toBe('2026-12-31');
  });
});

describe('virtual portfolio', () => {
  it('charges a buy and a sell with every component of a delivery trade', () => {
    const b = estimateCharges('BUY', 1000, 10, cfg.charges), s = estimateCharges('SELL', 1000, 10, cfg.charges);
    expect(b).toMatchObject({ brokerage: 20, stt: 10, exchange: 0.3, sebi: 0.01, stamp: 1.5, dp: 0, gst: 3.66 }); expect(b.total).toBeCloseTo(35.46, 1);
    expect(s).toMatchObject({ brokerage: 20, stt: 10, stamp: 0, dp: 20, gst: 7.26 });
  });
  it('deploys equally in whole shares, worse than the market price, and never below zero cash', () => {
    const l = newLedger(100000), names = Array.from({ length: 10 }, (_, i) => `S${i}`), p = Object.fromEntries(names.map((n, i) => [n, 300 + 137 * i]));
    const d = rebalance(l, 'P', pick(...names), () => '', prices(p), '2026-12-18', cfg);
    expect(d.filter(x => x.status === 'FILLED')).toHaveLength(10);
    for (const x of d) { expect(Number.isInteger(x.quantity)).toBe(true); expect(x.price).toBeCloseTo(x.referencePrice! * 1.0005, 8); expect(x.reason).toContain('New in the top 10'); expect(x.quantity * x.referencePrice!).toBeLessThanOrEqual(10000); }
    expect(l.cash).toBeGreaterThanOrEqual(0); expectBalanced(l);
  });
  it('rebalances: sells leavers first, trims, keeps, tops up and buys newcomers', () => {
    const l = newLedger(100000), c = config({ MOMENTUM_MAX_STOCKS: '4' });
    rebalance(l, 'P1', pick('A', 'B', 'C', 'D'), () => '', prices({ A: 100, B: 100, C: 100, D: 100 }), '2026-06-30', c);
    const d = rebalance(l, 'P2', pick('B', 'C', 'E', 'A'), s => `rank 57 (${s})`, prices({ A: 200, B: 100, C: 50, D: 100, E: 40 }), '2026-12-31', c);
    const sides = d.map(x => x.side), lastSell = sides.lastIndexOf('SELL'), firstBuy = sides.indexOf('BUY');
    expect(lastSell).toBeLessThan(firstBuy);
    expect(d.find(x => x.symbol === 'D')).toMatchObject({ side: 'SELL', quantity: 247, reason: expect.stringContaining('Out of the top 4: rank 57') });
    expect(d.find(x => x.symbol === 'A')).toMatchObject({ side: 'SELL', reason: expect.stringContaining('Trim to equal weight') });
    expect(d.find(x => x.symbol === 'C')).toMatchObject({ side: 'BUY', reason: expect.stringContaining('Top up') });
    expect(d.find(x => x.symbol === 'E')).toMatchObject({ side: 'BUY', status: 'FILLED' });
    expect(l.trades).toHaveLength(1); expect(l.holdings.map(h => h.symbol).sort()).toEqual(['A', 'B', 'C', 'E']);
    const target = equityOf(l) / 4; for (const h of l.holdings) expect(Math.abs(h.quantity * h.lastPrice - target)).toBeLessThan(600);
    expectBalanced(l);
  });
  it('gives a reason for every skipped order', () => {
    const l = newLedger(1000), c = config({ MOMENTUM_MAX_STOCKS: '3' });
    const d = rebalance(l, 'P', pick('DEAR', 'GONE', 'LOCKED'), () => '', prices({ DEAR: 5000, LOCKED: { price: 10, blocked: 'BUY' } }), '2026-12-18', c);
    expect(d.map(x => [x.symbol, x.status])).toEqual([['DEAR', 'SKIPPED'], ['GONE', 'SKIPPED'], ['LOCKED', 'SKIPPED']]);
    expect(d[0].reason).toContain('costs more than'); expect(d[1].reason).toContain('no usable market price'); expect(d[2].reason).toContain('no sellers');
    expect(l.cash).toBe(1000);
  });
  it('keeps a sale without a price or buyer pending and fills it later', () => {
    const l = newLedger(10000), c = config({ MOMENTUM_MAX_STOCKS: '1' });
    rebalance(l, 'P1', pick('A'), () => '', prices({ A: 100 }), '2026-06-30', c);
    rebalance(l, 'P2', pick('B'), () => 'rank 80', prices({ A: { price: 90, blocked: 'SELL' }, B: 100 }), '2026-12-31', c);
    expect(l.holdings.find(h => h.symbol === 'A')!.exitPending).toMatchObject({ kind: 'REBALANCE_EXIT' });
    expect(executePendingExits(l, 'X', prices({}), '2027-01-01', c)).toEqual([]);
    expect(executePendingExits(l, 'X', prices({ A: 80 }), '2027-01-04', c)).toEqual([expect.objectContaining({ symbol: 'A', status: 'FILLED', reason: expect.stringContaining('rank 80') })]);
    expect(l.trades[0].exit).toBe('REBALANCE_EXIT'); expectBalanced(l);
  });
  it('retries a skipped purchase without duplicating it in the same session', () => {
    const l = newLedger(10000), c = config({ MOMENTUM_MAX_STOCKS: '1' });
    const skipped = rebalance(l, 'P', pick('A'), () => '', prices({}), '2026-12-18', c)[0];
    const pending = [{ ...pick('A')[0], planId: 'P', targetValue: skipped.targetValue!, since: skipped.date, reason: skipped.reason }];
    const first = executePendingPurchases(l, pending, prices({ A: 100 }), '2026-12-21', c);
    expect(first.decisions).toEqual([expect.objectContaining({ symbol: 'A', status: 'FILLED', reason: expect.stringContaining('Retry') })]);
    expect(executePendingPurchases(l, first.remaining, prices({ A: 100 }), '2026-12-21', c).decisions).toEqual([]);
    expectBalanced(l);
  });
  it('writes off an untradeable holding without creating sale proceeds', () => {
    const l = newLedger(10000); buy(l, 'A', 50, 100, '2026-01-01', cfg); const cash = l.cash;
    writeOff(l, 'A', '2026-12-31', 'Stopped trading');
    expect(l.cash).toBe(cash); expect(l.holdings).toEqual([]);
    expect(l.trades[0]).toMatchObject({ symbol: 'A', exit: 'DELISTED', averageSell: 0, netPnl: expect.any(Number) });
    expect(l.trades[0].netPnl).toBeLessThan(-5000); expectBalanced(l);
  });
  it('refuses leverage, fractions and short sales', () => {
    const l = newLedger(1000);
    expect(() => buy(l, 'A', 11, 100, 'd', cfg)).toThrow(/no leverage/); expect(() => buy(l, 'A', 1.5, 100, 'd', cfg)).toThrow(); expect(() => sell(l, 'A', 1, 100, 'd', cfg, 'STOP_LOSS', '')).toThrow(/not held/);
    buy(l, 'A', 5, 100, 'd', cfg); expect(() => sell(l, 'A', 6, 100, 'd', cfg, 'STOP_LOSS', '')).toThrow(/no short selling/);
    expect(affordable(100, 100, 1000, cfg)).toBe(9);
  });
  it('holds its accounting identity through 2,000 random operations', () => {
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const l = newLedger(100000), names = 'ABCDEFGHIJKLMNOP'.split(''), p: Record<string, number> = Object.fromEntries(names.map(n => [n, 50 + rnd() * 900])), c = config({ MOMENTUM_MAX_STOCKS: '5', MOMENTUM_STOP_LOSS_ENABLED: 'true', MOMENTUM_TRAILING_STOP_ENABLED: 'true', MOMENTUM_TAKE_PROFIT_ENABLED: 'true' });
    for (let i = 0; i < 2000; i++) {
      for (const n of names) p[n] = Math.max(5, p[n] * (1 + (rnd() - 0.49) * 0.08));
      const quote = (s: string) => (rnd() < 0.1 ? undefined : { price: p[s] });
      if (i % 40 === 0) rebalance(l, `P${i}`, pick(...[...names].sort(() => rnd() - 0.5).slice(0, 5)), () => '', quote, `d${i}`, c); else executePendingExits(l, `X${i}`, quote, `d${i}`, c);
      if (l.holdings.length && rnd() < 0.02) { const h = l.holdings[0], ratio = [2, 5, 1.5, 11 / 10][Math.floor(rnd() * 4)]; p[h.symbol] /= ratio; applyCorporateAction(l, h.symbol, { shareRatio: ratio, cash: rnd() < 0.5 ? 1 : 0, priceFactor: 1 / ratio }, p[h.symbol]); }
      markToMarket(l, s => p[s], `d${i}`); applyProtections(l, `d${i}`, c);
      expectBalanced(l); expect(l.cash).toBeGreaterThanOrEqual(0); for (const h of l.holdings) expect(Number.isInteger(h.quantity) && h.quantity > 0).toBe(true);
    }
    expect(l.trades.length).toBeGreaterThan(50);
    expect(l.trades.reduce((a, t) => a + t.netPnl, 0) + l.holdings.reduce((a, h) => a + h.realizedNet, 0)).toBeCloseTo(l.realizedNet, 3);
  });
  it('a split changes the share count, not the value', () => {
    const l = newLedger(10000); buy(l, 'A', 7, 1000, 'd', cfg); const before = equityOf(l);
    expect(applyCorporateAction(l, 'A', { shareRatio: 1.5, cash: 0, priceFactor: 1 / 1.5 }, 1000 / 1.5)).toMatchObject({ before: 7, after: 10 });
    expect(equityOf(l)).toBeCloseTo(before, 6); expectBalanced(l);
  });
});

describe('optional protections', () => {
  const held = (env: Record<string, string>, path: number[]) => { const c = config(env), l = newLedger(10000); buy(l, 'A', 90, 100, 'd0', c); path.forEach((p, i) => { markToMarket(l, () => p, `d${i}`); applyProtections(l, `d${i}`, c); }); return l.holdings[0].exitPending?.kind; };
  it('do nothing by default, whatever happens', () => { expect(held({}, [150, 60, 20, 400])).toBeUndefined(); });
  it('trigger on their own rule only', () => {
    expect(held({ MOMENTUM_STOP_LOSS_ENABLED: 'true' }, [86])).toBeUndefined(); expect(held({ MOMENTUM_STOP_LOSS_ENABLED: 'true' }, [84])).toBe('STOP_LOSS');
    expect(held({ MOMENTUM_TRAILING_STOP_ENABLED: 'true' }, [200, 161])).toBeUndefined(); expect(held({ MOMENTUM_TRAILING_STOP_ENABLED: 'true' }, [200, 159])).toBe('TRAILING_STOP');
    expect(held({ MOMENTUM_TAKE_PROFIT_ENABLED: 'true' }, [149])).toBeUndefined(); expect(held({ MOMENTUM_TAKE_PROFIT_ENABLED: 'true' }, [151])).toBe('TAKE_PROFIT');
    expect(held({ MOMENTUM_PORTFOLIO_PROTECTION_ENABLED: 'true' }, [88])).toBeUndefined(); expect(held({ MOMENTUM_PORTFOLIO_PROTECTION_ENABLED: 'true' }, [120, 98])).toBe('PORTFOLIO_PROTECTION');
  });
});

describe('corporate action parsing', () => {
  it.each([
    ['Bonus 1:1', 'BONUS', 2], ['Face Value Split (Sub-Division) - From Rs 10/- Per Share To Rs 2/- Per Share', 'SPLIT', 5], ['Fv Splt Frm Rs 10 To Rs 2', 'SPLIT', 5], ['Bonus 1:2', 'BONUS', 1.5],
  ])('%s', (subject, kind, ratio) => { const [x] = parseAction(subject as string, 10, 100, 50); expect(x.kind).toBe(kind); expect(x.shareRatio).toBeCloseTo(ratio as number, 6); });
  it('adjusts only prices before the event', () => {
    const f = adjustmentFactors({ events: [{ at: 3, priceFactor: 0.5 }] } as any, 4, 5);
    expect([...f]).toEqual([0.5, 0.5, 0.5, 1, 1]);
  });

  // The three real cases of 2026, and a dividend followed by a split.
  const bar = (date: string, open: number, close: number) => ({ date, open, close }), note = (ex: string, subject: string, face = 10) => ({ symbol: 'X', isin: 'I', ex, subject, face });
  it('a demerger lowers earlier closes and is worth the fall at the open', () => {
    const list = [bar('2026-09-04', 720, 728.25), bar('2026-09-07', 260, 270)], [e] = cashEvents([note('2026-09-07', 'Demerger')], list, '2026-09-30');
    expect(e).toMatchObject({ kind: 'DEMERGER', date: '2026-09-07' }); expect(e.cash).toBeCloseTo(468.25); expect(adjustCloses(list, [e]).map(b => b.close)).toEqual([expect.closeTo(260, 6), 270]);
  });
  it('a rights issue is valued at the theoretical price', () => { const [e] = cashEvents([note('2026-10-01', 'Rights 2:21 @ Premium Rs 748/-', 2)], [bar('2026-09-30', 800, 827.5), bar('2026-10-01', 815, 810)], '2026-10-30'); expect(e.priceFactor).toBeCloseTo(0.9919, 3); });
  it('a dividend is converted to the share basis after a later split', () => {
    const news = [note('2026-03-02', 'Interim Dividend - Rs 10 Per Share'), note('2026-05-04', 'Face Value Split (Sub-Division) - From Rs 10/- Per Share To Rs 2/- Per Share')], restated = [bar('2026-02-27', 100, 100), bar('2026-03-02', 99, 99), bar('2026-05-04', 98, 98)];
    expect(cashEvents(news, restated, '2026-05-10')[0].cash).toBeCloseTo(2); expect(cashEvents(news, restated, '2026-04-01')[0].cash).toBeCloseTo(10); expect(cashEvents(news, restated, '2026-05-10')[0].priceFactor).toBe(1);
  });
  it('reads the feed: shares only, no duplicates, no undated rows', () => {
    const row = { symbol: 'X', isin: 'I', series: 'EQ', exDate: '07-Sep-2026', subject: 'Demerger', faceVal: '2' };
    expect(readAnnouncements([row, row, { ...row, series: 'GB' }, { ...row, exDate: '-' }])).toEqual([{ symbol: 'X', isin: 'I', ex: '2026-09-07', subject: 'Demerger', face: 2 }]);
  });
});
