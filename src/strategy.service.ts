import { Injectable } from '@nestjs/common';
import { ORDER_TAG_PREFIX, STRATEGY } from './config';
import { OrderRecord } from './domain';
import { MarketDataService } from './market-data.service';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { UpstoxService } from './upstox.service';

const inr=(value:number)=>`₹${value.toLocaleString('en-IN',{maximumFractionDigits:2})}`;

@Injectable()
export class StrategyService {
  constructor(private store:StoreService,private upstox:UpstoxService,private risk:RiskService,private marketData:MarketDataService){}

  /** Whole ETF units that idle cash can buy after the safety buffer and estimated charges. */
  quantity(price:number,cash:number){
    if(!(price>0)||!(cash>0))return 0;
    return Math.max(0,Math.floor(cash*(1-STRATEGY.cashBufferPct)/(price*(1+STRATEGY.estimatedCostRate))));
  }

  /**
   * Invests idle strategy cash in the ETF. At most one attempt per trading day: the attempt is
   * saved before the order goes out, so a rejected or failed order is not retried until tomorrow.
   */
  async invest(date:string){
    const gate=this.risk.gate(!!this.upstox.token());
    if(!gate.allowed){this.store.log(`ETF buy skipped: ${gate.reasons.join(' · ')}`,'WARN');return {bought:0,reasons:gate.reasons};}
    if(this.store.get().portfolio.lastBuyDate===date)return {bought:0,reasons:['Already attempted today']};
    const symbol=STRATEGY.etfSymbol,key=this.marketData.etfKey();
    if(!key)throw new Error(`No instrument key for ${symbol}; instrument refresh has not run`);
    const price=(await this.upstox.prices([key]))[key];
    if(!price)throw new Error(`No live price for ${symbol}`);
    const cash=await this.upstox.availableCash(),quantity=this.quantity(price,cash);
    this.store.update(s=>{s.portfolio.lastBuyDate=date;});
    if(quantity<1){this.store.log(`Nothing to invest: idle cash ${inr(cash)} buys no ${symbol} unit at ${inr(price)}`);return {bought:0,reasons:['Not enough idle cash']};}
    const order=await this.upstox.placeOrder({instrumentKey:key,symbol,side:'BUY',quantity,price,reason:'ETF_ACCUMULATE',tag:`${ORDER_TAG_PREFIX}B-${date.replaceAll('-','')}`});
    this.recordBuy(order,date);
    this.store.log(`Bought ${order.filledQuantity} ${symbol} at ${inr(order.executedPrice!)}`);
    return {bought:order.filledQuantity!};
  }

  /** Adds a filled buy to the single ETF position at a quantity-weighted average price. */
  recordBuy(order:OrderRecord,date:string){
    const filled=order.filledQuantity||0,fillPrice=order.executedPrice||order.price;
    if(filled<=0)return;
    this.store.update(s=>{
      const position=s.positions.find(x=>x.status==='OPEN'&&x.instrumentKey===order.instrumentKey);
      if(position){
        position.entryPrice=(position.entryPrice*position.quantity+fillPrice*filled)/(position.quantity+filled);
        position.quantity+=filled;
        position.entryCharges=(position.entryCharges||0)+(order.charges||0);
        position.totalSlippage=(position.totalSlippage||0)+(order.slippage||0);
        position.lastBuyDate=date;
      }else{
        s.positions.push({id:crypto.randomUUID(),symbol:order.symbol,instrumentKey:order.instrumentKey,quantity:filled,entryPrice:fillPrice,entryDate:new Date().toISOString(),lastBuyDate:date,entryCharges:order.charges||0,totalSlippage:order.slippage||0,status:'OPEN'});
      }
      s.portfolio.cash=Math.max(0,s.portfolio.cash-fillPrice*filled-(order.charges||0));
    });
  }
}
