import { loadConfig } from '../config';
import { Candle } from '../domain';
import { candles } from '../core/test-helpers';
import { runBacktest } from './backtest';
import { computeMetrics } from './metrics';

const cfg = loadConfig({ EMA_FAST: '2', EMA_SLOW: '4', EMA_TREND: '6', HISTORICAL_CANDLES: '50', SLIPPAGE_PERCENT: '0', REENTRY_COOLDOWN_DAYS: '0' });
// Flat, dip, then a rally: produces a cross up at the rally.
const base = [10, 10, 10, 10, 10, 10, 9.6, 9.4, 9.5, 9.8]; // EMA2 crosses above EMA4 on the last bar

function scenario(after: Partial<Candle>[]) {
  const etf = candles(base);
  const index = candles(base.map(c => c * 1000));
  let d = new Date(`${etf[etf.length - 1].timestamp.slice(0, 10)}T00:00:00Z`);
  for (const bar of after) {
    do d = new Date(d.getTime() + 86400000); while ([0, 6].includes(d.getUTCDay()));
    const ts = `${d.toISOString().slice(0, 10)}T00:00:00+05:30`;
    const c = { open: 10.5, high: 10.5, low: 10.5, close: 10.5, volume: 1, ...bar, timestamp: ts };
    etf.push(c as Candle);
    index.push({ ...c, open: c.open * 1000, high: c.high * 1000, low: c.low * 1000, close: c.close * 1000 } as Candle);
  }
  return { etf, index };
}

describe('backtest fills', () => {
  it('enters at the next open and exits at the stop on an intraday fall', () => {
    const { etf, index } = scenario([{ open: 10.6, high: 10.7, low: 10.3, close: 10.4 }, { open: 10.4, high: 10.45, low: 10.2, close: 10.25 }]);
    const r = runBacktest(etf, index, cfg, { initialCapital: 100000 });
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.entryPrice).toBeCloseTo(10.6);
    expect(t.exitReason).toBe('STOP_LOSS');
    expect(t.exitPrice).toBeCloseTo(10.6 * 0.98);
    expect(t.gapExit).toBe(false);
  });

  it('fills a gap through the stop at the open, not at the stop', () => {
    const { etf, index } = scenario([{ open: 10.6, high: 10.65, low: 10.5, close: 10.6 }, { open: 10.0, high: 10.1, low: 9.9, close: 10.0 }]);
    const t = runBacktest(etf, index, cfg, { initialCapital: 100000 }).trades[0];
    expect(t.exitReason).toBe('STOP_LOSS');
    expect(t.gapExit).toBe(true);
    expect(t.exitPrice).toBeCloseTo(10.0);
  });

  it('books the profit target and the trailing stop', () => {
    const target = scenario([{ open: 10.6, high: 11.1, low: 10.55, close: 11.0 }]);
    expect(runBacktest(target.etf, target.index, cfg, { initialCapital: 100000 }).trades[0]).toMatchObject({ exitReason: 'PROFIT_TARGET' });
    // +2.5% high activates trailing, then the fall hits 1.5% below that high.
    const trail = scenario([{ open: 10.6, high: 10.865, low: 10.6, close: 10.85 }, { open: 10.85, high: 10.86, low: 10.6, close: 10.62 }]);
    const t = runBacktest(trail.etf, trail.index, cfg, { initialCapital: 100000 }).trades[0];
    expect(t.exitReason).toBe('TRAILING_STOP');
    expect(t.exitPrice).toBeCloseTo(10.865 * 0.985);
    expect(t.netPnl).toBeGreaterThan(-t.charges);
  });

  it('deducts charges and compounds equity', () => {
    const { etf, index } = scenario([{ open: 10.6, high: 11.1, low: 10.55, close: 11.0 }, { close: 11 }]);
    const r = runBacktest(etf, index, cfg, { initialCapital: 100000 });
    const t = r.trades[0];
    expect(t.charges).toBeGreaterThan(40);
    expect(r.metrics.finalEquity).toBeCloseTo(100000 + t.netPnl, 6);
  });

  it('has no look-ahead: later candles never change earlier trades', () => {
    const early = scenario([{ open: 10.6, high: 11.1, low: 10.55, close: 11.0 }]);
    const late = scenario([{ open: 10.6, high: 11.1, low: 10.55, close: 11.0 }, { open: 5, high: 20, low: 1, close: 3 }, { open: 50, high: 60, low: 40, close: 55 }]);
    const a = runBacktest(early.etf, early.index, cfg, { initialCapital: 100000 }).trades[0];
    const b = runBacktest(late.etf, late.index, cfg, { initialCapital: 100000 }).trades[0];
    expect(b).toEqual(a);
  });
});

describe('metrics', () => {
  it('computes win rate, profit factor, drawdown and consecutive losses', () => {
    const equity = [{ date: '2024-01-01', equity: 100, inPosition: true }, { date: '2024-06-30', equity: 120, inPosition: false }, { date: '2024-12-31', equity: 90, inPosition: false }, { date: '2025-12-31', equity: 110, inPosition: true }];
    const trades = [10, -5, -5, 20, -2].map(netPnl => ({ netPnl, charges: 1, sessionsHeld: 2, exitReason: 'X', returnPct: 0 }));
    const m = computeMetrics(100, equity, trades, [], 0);
    expect(m.winRatePct).toBeCloseTo(40);
    expect(m.profitFactor).toBeCloseTo(30 / 12);
    expect(m.maxConsecutiveLosses).toBe(2);
    expect(m.maxDrawdownPct).toBeCloseTo(25);
    expect(m.netProfit).toBe(10);
    expect(m.cagrPct).toBeGreaterThan(4.8);
    expect(m.cagrPct).toBeLessThan(5);
  });
});
