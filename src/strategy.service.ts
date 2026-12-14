import { Injectable } from '@nestjs/common';
import { STRATEGY } from './config';
import { calculateIndicators, ema } from './indicators';
import { Candle, NIFTY_50, Position, Signal } from './domain';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { UpstoxService } from './upstox.service';

@Injectable()
export class StrategyService {
  constructor(private store:StoreService,private upstox:UpstoxService,private risk:RiskService){}
  qualifies(c:Candle[],nifty:Candle[],alreadyHeld=false,earningsNearby=false){
    if(c.length<STRATEGY.minCandles||nifty.length<STRATEGY.minCandles)return {ok:false,reason:'Insufficient candles'};
    const i=calculateIndicators(c), last=c.at(-1)!,nc=nifty.map(x=>x.close),ne=ema(nc,200).at(-1)!;
    const checks:[boolean,string][]=[[nifty.at(-1)!.close>ne,'Nifty below EMA200'],[last.close>i.ema200,'Below EMA200'],[last.close>i.ema20,'Below EMA20'],[i.previousEma20<=i.previousEma50&&i.ema20>i.ema50,'No fresh bullish crossover'],[i.rsi14>=50&&i.rsi14<=65,'RSI outside 50-65'],[last.volume>=i.volumeSma20*1.2,'Volume below 1.2x average'],[i.atr14/last.close<=0.03,'ATR above 3%'],[!earningsNearby,'Earnings nearby'],[!alreadyHeld,'Already held']];
    const failed=checks.find(x=>!x[0]); return {ok:!failed,reason:failed?.[1],indicators:i};
  }
  async scan(instruments:Record<string,string>,earnings:string[]=[]){
    const to=new Date().toISOString().slice(0,10),from=new Date(Date.now()-1000*60*60*24*800).toISOString().slice(0,10), nifty=await this.upstox.candles(process.env.NIFTY_INSTRUMENT_KEY||'NSE_INDEX|Nifty 50',from,to), held=new Set(this.store.get().positions.filter(p=>p.status==='OPEN').map(p=>p.symbol)); const found:Signal[]=[];
    for(const symbol of NIFTY_50){const key=instruments[symbol];if(!key)continue;try{const candles=await this.upstox.candles(key,from,to),q=this.qualifies(candles,nifty,held.has(symbol),earnings.includes(symbol));if(q.ok&&q.indicators)found.push({id:crypto.randomUUID(),symbol,instrumentKey:key,signalDate:to,signalClose:candles.at(-1)!.close,rank:0,status:'PENDING',indicators:q.indicators});}catch(e){this.store.log(`Scan ${symbol}: ${(e as Error).message}`,'WARN');}}
    found.sort((a,b)=>b.indicators.return20-a.indicators.return20||a.symbol.localeCompare(b.symbol)).forEach((x,i)=>x.rank=i+1); this.store.update(s=>{s.signals=s.signals.filter(x=>x.signalDate!==to);s.signals.push(...found);}); this.store.log(`Scan completed: ${found.length} signal(s)`); return found;
  }
  async executePending(openPrices:Record<string,number>){
    const gate=this.risk.gate(true,!!this.upstox.token()); if(!gate.allowed)return {executed:0,reasons:gate.reasons}; let executed=0;
    for(const signal of this.store.get().signals.filter(x=>x.status==='PENDING').sort((a,b)=>a.rank-b.rank)){
      if(executed>=STRATEGY.maxNewTradesPerDay)break;const price=openPrices[signal.instrumentKey];if(!price){signal.status='SKIPPED';signal.reason='Opening price unavailable';continue;}if(Math.abs(price/signal.signalClose-1)>STRATEGY.maxEntryGap){signal.status='SKIPPED';signal.reason='Opening gap exceeds 1%';continue;}const qty=this.risk.quantity(price);if(qty<1){signal.status='SKIPPED';signal.reason='Risk-sized quantity is zero';continue;}
      await this.upstox.placeOrder({instrumentKey:signal.instrumentKey,symbol:signal.symbol,side:'BUY',quantity:qty,price,reason:'CLTF_ENTRY',tag:`CLTF-${signal.id.slice(0,8)}`}); const p:Position={id:crypto.randomUUID(),symbol:signal.symbol,instrumentKey:signal.instrumentKey,quantity:qty,entryPrice:price,entryDate:new Date().toISOString(),stopLoss:price*(1-STRATEGY.stopPct),target:price*(1+STRATEGY.targetPct),sector:'UNCLASSIFIED',status:'OPEN'};this.store.update(s=>{s.positions.push(p);s.portfolio.cash-=price*qty;s.portfolio.newTradesToday++;});signal.status='EXECUTED';executed++;
    } this.store.update(()=>{});return {executed};
  }
  async monitor(prices:Record<string,number>){let exited=0;for(const p of this.store.get().positions.filter(x=>x.status==='OPEN')){const price=prices[p.instrumentKey];const reason=price<=p.stopLoss?'STOP_LOSS':price>=p.target?'TARGET':undefined;if(reason){await this.exit(p,price,reason);exited++;}}return {exited};}
  async exit(p:Position,price:number,reason:string){await this.upstox.placeOrder({instrumentKey:p.instrumentKey,symbol:p.symbol,side:'SELL',quantity:p.quantity,price,reason,tag:`CLTF-X-${p.id.slice(0,7)}`});this.store.update(s=>{p.status='CLOSED';p.exitPrice=price;p.exitDate=new Date().toISOString();p.exitReason=reason;s.portfolio.cash+=price*p.quantity;s.portfolio.consecutiveLosses=price<p.entryPrice?s.portfolio.consecutiveLosses+1:0;if(reason==='STOP_LOSS')s.portfolio.cooldowns[p.symbol]=new Date(Date.now()+STRATEGY.reentryCooldownDays*86400000).toISOString();});}
}
