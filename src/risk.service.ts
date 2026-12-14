import { Injectable } from '@nestjs/common';
import { STRATEGY } from './config';
import { StoreService } from './store.service';

@Injectable()
export class RiskService {
  constructor(private store:StoreService){}
  equity(prices:Record<string,number>={}){const s=this.store.get();return s.portfolio.cash+s.positions.filter(p=>p.status==='OPEN').reduce((v,p)=>v+(prices[p.instrumentKey]||p.entryPrice)*p.quantity,0);}
  gate(dataHealthy=true,brokerConnected=true){
    const s=this.store.get(), p=s.portfolio, equity=this.equity(), drawdown=(p.peakEquity-equity)/p.peakEquity, dailyLoss=(p.previousDayEquity-equity)/p.previousDayEquity;
    const reasons:string[]=[]; if(p.disabled)reasons.push(p.disableReason||'Manually disabled');if(p.riskHaltReason)reasons.push(p.riskHaltReason); if(drawdown>=STRATEGY.maxDrawdown)reasons.push('Maximum drawdown reached'); if(dailyLoss>=STRATEGY.dailyLossLimit)reasons.push('Daily loss limit reached'); if(p.consecutiveLosses>=STRATEGY.maxConsecutiveLosses)reasons.push('Consecutive-loss limit reached'); if(s.positions.filter(x=>x.status==='OPEN').length>=STRATEGY.maxPositions)reasons.push('Maximum positions reached'); if(p.newTradesToday>=STRATEGY.maxNewTradesPerDay)reasons.push('Daily trade limit reached'); if(!dataHealthy)reasons.push('Market data unhealthy'); if(!brokerConnected)reasons.push('Broker disconnected');
    return {allowed:reasons.length===0,reasons,equity,drawdown,dailyLoss};
  }
  quantity(entryPrice:number,availableCash=this.store.get().portfolio.cash){
    const equity=this.equity(), tradeBudget=Math.max(0,availableCash/5);
    const riskPerShare=entryPrice*STRATEGY.stopPct+entryPrice*STRATEGY.estimatedCostRate;
    return Math.max(0,Math.min(Math.floor(tradeBudget/(entryPrice*(1+STRATEGY.estimatedCostRate))),Math.floor(equity*STRATEGY.maxRiskPct/riskPerShare)));
  }
  enforce(prices:Record<string,number>,date:string){
    const equity=this.equity(prices),p=this.store.get().portfolio;
    this.store.update(()=>{
      if(p.equityDate!==date){p.previousDayEquity=p.lastEquity??p.previousDayEquity;p.equityDate=date;p.newTradesDate=date;p.newTradesToday=0;if(p.riskHaltDate&&p.riskHaltDate!==date&&p.riskHaltReason==='Daily loss limit reached'){delete p.riskHaltReason;delete p.riskHaltDate;}}
      p.lastEquity=equity;
      p.peakEquity=Math.max(p.peakEquity,equity);
      const dailyLoss=p.previousDayEquity>0?(p.previousDayEquity-equity)/p.previousDayEquity:0;
      const drawdown=p.peakEquity>0?(p.peakEquity-equity)/p.peakEquity:0;
      if(drawdown>=STRATEGY.maxDrawdown){p.riskHaltReason='Maximum drawdown reached';p.riskHaltDate=date;}
      else if(dailyLoss>=STRATEGY.dailyLossLimit){p.riskHaltReason='Daily loss limit reached';p.riskHaltDate=date;}
      else if(p.consecutiveLosses>=STRATEGY.maxConsecutiveLosses){p.riskHaltReason='Consecutive-loss limit reached';p.riskHaltDate=date;}
    });
    return this.gate(true,true);
  }
}
