import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { MarketDataService } from './market-data.service';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';
import { ORDER_TAG_PREFIX, STRATEGY } from './config';
import { OrderRecord } from './domain';

@Injectable()
export class SchedulerService implements OnModuleInit,OnModuleDestroy {
  private timer?:NodeJS.Timeout;private busy=false;private completed=new Set<string>();
  constructor(private store:StoreService,private upstox:UpstoxService,private marketData:MarketDataService,private strategy:StrategyService,private risk:RiskService){}
  onModuleInit(){if(process.env.AUTO_START!=='true'){this.store.log('Automation scheduler is OFF','WARN');return;}this.timer=setInterval(()=>void this.tick(),15000);void this.bootstrap();this.store.log(`Automation scheduler started: accumulating ${STRATEGY.etfSymbol}`);}
  onModuleDestroy(){if(this.timer)clearInterval(this.timer);}
  private async bootstrap(){try{if(!this.marketData.etfKey())await this.marketData.refreshInstruments();await this.marketData.refreshMarketHolidays();await this.reconcile();}catch(error){this.store.log(`Automation bootstrap: ${(error as Error).message}`,'ERROR');}}
  private async tick(){if(this.busy||!this.upstox.token())return;this.busy=true;try{const now=new Date(),date=this.istDate(now),time=this.istTime(now);if(!this.isTradingDay(date))return;
    if(time>='08:40'&&time<'09:15')await this.once(`${date}:references`,async()=>{await this.marketData.refreshInstruments();await this.marketData.refreshMarketHolidays();});
    if(time>='09:15'&&time<'09:30')await this.once(`${date}:opening-reconcile`,()=>this.reconcile());
    if(time>=STRATEGY.buyWindowStart&&time<STRATEGY.buyWindowEnd)await this.once(`${date}:invest`,async()=>{await this.reconcile();await this.strategy.invest(date);});
    if(time>='09:15'&&time<='15:30')await this.trackPrice(date);
    if(time>='15:31'&&time<'16:00')await this.once(`${date}:closing-reconcile`,()=>this.reconcile());
  }catch(error){this.store.log(`Scheduler: ${(error as Error).message}`,'ERROR');}finally{this.busy=false;}}
  private async trackPrice(date:string){const key=this.marketData.etfKey();if(!key)return;const prices=await this.upstox.prices([key]);if(prices[key])this.risk.track(prices,date);}
  /**
   * Syncs local order fills with Upstox, books fills that arrived after an order was recorded
   * (or orders placed before a crash), and shrinks the position if the broker holds fewer units.
   */
  private async reconcile(){
    const [brokerOrders,brokerPositions,holdings]:any=await Promise.all([this.upstox.orders(),this.upstox.positions().catch(()=>[]),this.upstox.holdings().catch(()=>[])]),brokerQty=new Map<string,number>();
    // Holdings bought yesterday sit in t1_quantity until settlement; count them so they are not mistaken for a sale.
    for(const row of brokerPositions){const key=row.instrument_token||row.instrument_key;if(key)brokerQty.set(key,Math.max(brokerQty.get(key)||0,Number(row.quantity||0)));}
    for(const row of holdings){const key=row.instrument_token||row.instrument_key;if(key)brokerQty.set(key,Math.max(brokerQty.get(key)||0,Number(row.quantity||0)+Number(row.t1_quantity||0)));}
    const lateFills:{order:OrderRecord;date:string}[]=[];
    this.store.update(s=>{
      for(const order of s.orders.filter(x=>x.brokerOrderId)){
        const broker=brokerOrders.find((x:any)=>x.order_id===order.brokerOrderId);if(!broker)continue;
        const before=order.filledQuantity||0,filled=Number(broker.filled_quantity),average=Number(broker.average_price);
        order.status=String(broker.status||order.status).toUpperCase();
        if(Number.isFinite(filled))order.filledQuantity=filled;
        if(Number.isFinite(average)&&average>0)order.executedPrice=average;
        if(order.side==='BUY'&&order.tag.startsWith(ORDER_TAG_PREFIX)&&(order.filledQuantity||0)>before)lateFills.push({order:{...order,filledQuantity:(order.filledQuantity||0)-before,charges:0,slippage:0},date:order.createdAt.slice(0,10)});
      }
      for(const broker of brokerOrders.filter((x:any)=>String(x.tag||'').startsWith(ORDER_TAG_PREFIX)&&String(x.transaction_type).toUpperCase()==='BUY'&&Number(x.filled_quantity)>0)){
        if(s.orders.some(x=>x.brokerOrderId===broker.order_id))continue;
        const symbol=String(broker.trading_symbol||broker.tradingsymbol||'').replace(/-EQ$/,''),price=Number(broker.average_price),quantity=Number(broker.filled_quantity);
        const order:OrderRecord={id:crypto.randomUUID(),brokerOrderId:broker.order_id,instrumentKey:broker.instrument_token,symbol,side:'BUY',quantity,price,executedPrice:price,filledQuantity:quantity,status:String(broker.status).toUpperCase(),mode:this.upstox.mode(),tag:broker.tag,createdAt:new Date().toISOString(),reason:'RECOVERED_BUY'};
        s.orders.unshift(order);lateFills.push({order,date:order.createdAt.slice(0,10)});
      }
    });
    for(const fill of lateFills){this.strategy.recordBuy(fill.order,fill.date);this.store.log(`Reconciled late fill: ${fill.order.filledQuantity} ${fill.order.symbol}`);}
    this.store.update(s=>{for(const position of s.positions.filter(x=>x.status==='OPEN')){const brokerQuantity=brokerQty.get(position.instrumentKey);if(brokerQuantity===undefined||brokerQuantity>=position.quantity)continue;position.quantity=brokerQuantity;if(brokerQuantity===0){position.status='CLOSED';position.exitDate=new Date().toISOString();position.exitReason='BROKER_RECONCILIATION';}}});
    return {orders:brokerOrders.length,positions:brokerQty.size};
  }
  private async once(key:string,job:()=>Promise<unknown>){if(this.completed.has(key))return;await job();this.completed.add(key);}
  private isTradingDay(date:string){const day=new Date(`${date}T12:00:00+05:30`).getUTCDay();return day!==0&&day!==6&&!(this.store.get().marketHolidays||[]).includes(date);}
  private istDate(date:Date){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);}
  private istTime(date:Date){return new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}).format(date);}
}
