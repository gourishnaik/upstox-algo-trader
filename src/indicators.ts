import { Candle, Indicators } from './domain';

export function ema(values:number[], period:number): number[] {
  if (values.length < period) return [];
  const k=2/(period+1), out=Array(period-1).fill(NaN);
  let value=values.slice(0,period).reduce((a,b)=>a+b,0)/period; out.push(value);
  for(let i=period;i<values.length;i++){ value=values[i]*k+value*(1-k); out.push(value); }
  return out;
}
export function rsi(values:number[], period=14): number {
  if(values.length<=period) return NaN; let gains=0, losses=0;
  for(let i=1;i<=period;i++){const d=values[i]-values[i-1]; gains+=Math.max(0,d); losses+=Math.max(0,-d);}
  let ag=gains/period, al=losses/period;
  for(let i=period+1;i<values.length;i++){const d=values[i]-values[i-1]; ag=(ag*(period-1)+Math.max(0,d))/period; al=(al*(period-1)+Math.max(0,-d))/period;}
  return al===0?100:100-(100/(1+ag/al));
}
export function atr(c:Candle[], period=14): number {
  if(c.length<=period) return NaN; const tr:number[]=[];
  for(let i=1;i<c.length;i++) tr.push(Math.max(c[i].high-c[i].low,Math.abs(c[i].high-c[i-1].close),Math.abs(c[i].low-c[i-1].close)));
  let a=tr.slice(0,period).reduce((x,y)=>x+y,0)/period; for(let i=period;i<tr.length;i++) a=(a*(period-1)+tr[i])/period; return a;
}
export function calculateIndicators(c:Candle[]): Indicators {
  const closes=c.map(x=>x.close), volumes=c.map(x=>x.volume), e20=ema(closes,20),e50=ema(closes,50),e200=ema(closes,200), n=c.length-1;
  return {ema20:e20[n],ema50:e50[n],ema200:e200[n],previousEma20:e20[n-1],previousEma50:e50[n-1],rsi14:rsi(closes),volumeSma20:volumes.slice(-20).reduce((a,b)=>a+b,0)/20,atr14:atr(c),return20:closes[n]/closes[n-20]-1};
}
