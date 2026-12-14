import { atr, calculateIndicators, ema, rsi } from './indicators';
import { Candle } from './domain';

describe('indicators',()=>{
  const candles:Candle[]=Array.from({length:420},(_,i)=>({timestamp:`2025-${i}`,open:100+i*.1,high:102+i*.1,low:99+i*.1,close:101+i*.1,volume:1000+i}));
  it('calculates finite values after warmup',()=>{const x=calculateIndicators(candles);expect(x.ema200).toBeGreaterThan(0);expect(Number.isFinite(x.atr14)).toBe(true);expect(Number.isFinite(x.rsi14)).toBe(true);});
  it('returns empty EMA without enough data',()=>expect(ema([1,2],3)).toEqual([]));
  it('calculates RSI and ATR',()=>{expect(rsi(candles.map(x=>x.close))).toBe(100);expect(atr(candles)).toBeGreaterThan(0);});
});
