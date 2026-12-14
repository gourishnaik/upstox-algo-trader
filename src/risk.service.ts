import { Injectable } from '@nestjs/common';
import { STRATEGY } from './config';
import { StoreService } from './store.service';

@Injectable()
export class RiskService {
  constructor(private store:StoreService){}
  equity(prices:Record<string,number>={}){const s=this.store.get();return s.portfolio.cash+s.positions.filter(p=>p.status==='OPEN').reduce((v,p)=>v+(prices[p.instrumentKey]||p.entryPrice)*p.quantity,0);}
  gate(dataHealthy=true,brokerConnected=true){
    const s=this.store.get(), p=s.portfolio, equity=this.equity(), drawdown=(p.peakEquity-equity)/p.peakEquity, dailyLoss=(p.previousDayEquity-equity)/p.previousDayEquity;
    const reasons:string[]=[]; if(p.disabled)reasons.push(p.disableReason||'Manually disabled'); if(drawdown>=STRATEGY.maxDrawdown)reasons.push('Maximum drawdown reached'); if(dailyLoss>=STRATEGY.dailyLossLimit)reasons.push('Daily loss limit reached'); if(p.consecutiveLosses>=STRATEGY.maxConsecutiveLosses)reasons.push('Consecutive-loss limit reached'); if(s.positions.filter(x=>x.status==='OPEN').length>=STRATEGY.maxPositions)reasons.push('Maximum positions reached'); if(p.newTradesToday>=STRATEGY.maxNewTradesPerDay)reasons.push('Daily trade limit reached'); if(!dataHealthy)reasons.push('Market data unhealthy'); if(!brokerConnected)reasons.push('Broker disconnected');
    return {allowed:reasons.length===0,reasons,equity,drawdown,dailyLoss};
  }
  quantity(entryPrice:number){
    const s=this.store.get(), equity=this.equity(), invested=equity-s.portfolio.cash, remaining=Math.max(0,equity*STRATEGY.maxExposurePct-invested), tradeBudget=Math.max(0,Math.min(equity*STRATEGY.maxStockPct,s.portfolio.cash,remaining));
    const riskPerShare=entryPrice*STRATEGY.stopPct+entryPrice*STRATEGY.estimatedCostRate;
    return Math.max(0,Math.min(Math.floor(tradeBudget/(entryPrice*(1+STRATEGY.estimatedCostRate))),Math.floor(equity*STRATEGY.maxRiskPct/riskPerShare)));
  }
}
