import { Injectable } from '@nestjs/common';
import { StoreService } from './store.service';

/**
 * A long-term ETF holding is expected to fall 30% or more in bad years, so there are no
 * drawdown or daily-loss halts that would stop buying (or force selling) in a dip.
 * New buys are blocked only by the operator's Stop button or a missing broker session.
 * Equity and drawdown are tracked for the dashboard.
 */
@Injectable()
export class RiskService {
  constructor(private store:StoreService){}
  equity(prices:Record<string,number>=this.store.get().lastPrices||{}){
    const s=this.store.get();
    return s.portfolio.cash+s.positions.filter(p=>p.status==='OPEN').reduce((v,p)=>v+(prices[p.instrumentKey]||p.entryPrice)*p.quantity,0);
  }
  gate(brokerConnected=true){
    const p=this.store.get().portfolio,equity=this.equity(),drawdown=p.peakEquity>0?Math.max(0,(p.peakEquity-equity)/p.peakEquity):0;
    const reasons:string[]=[];
    if(p.disabled)reasons.push(p.disableReason||'Manually disabled');
    if(!brokerConnected)reasons.push('Broker disconnected');
    return {allowed:reasons.length===0,reasons,equity,drawdown};
  }
  /** Saves the latest prices and rolls equity, peak and previous-day equity forward. */
  track(prices:Record<string,number>,date:string){
    this.store.update(s=>{
      s.lastPrices={...(s.lastPrices||{}),...prices};
      const p=s.portfolio;
      if(p.equityDate!==date){p.previousDayEquity=p.lastEquity??p.previousDayEquity;p.equityDate=date;}
    });
    const equity=this.equity();
    this.store.update(s=>{s.portfolio.lastEquity=equity;s.portfolio.peakEquity=Math.max(s.portfolio.peakEquity,equity);});
    return equity;
  }
}
