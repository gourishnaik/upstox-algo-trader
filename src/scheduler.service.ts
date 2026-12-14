import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { MarketDataService } from './market-data.service';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';
import { SECTORS } from './domain';
import { STRATEGY } from './config';

@Injectable()
export class SchedulerService implements OnModuleInit,OnModuleDestroy {
  private timer?:NodeJS.Timeout;private busy=false;private completed=new Set<string>();
  constructor(private store:StoreService,private upstox:UpstoxService,private marketData:MarketDataService,private strategy:StrategyService,private risk:RiskService){}
  onModuleInit(){if(process.env.AUTO_START!=='true'){this.store.log('Automation scheduler is OFF','WARN');return;}this.timer=setInterval(()=>void this.tick(),15000);void this.bootstrap();this.store.log('Automation scheduler started');}
  onModuleDestroy(){if(this.timer)clearInterval(this.timer);}
  private async bootstrap(){try{if(!Object.keys(this.marketData.instruments()).length)await this.marketData.refreshInstruments();await this.marketData.refreshMarketHolidays();await this.reconcile();}catch(error){this.store.log(`Automation bootstrap: ${(error as Error).message}`,'ERROR');}}
  private async tick(){if(this.busy||!this.upstox.token())return;this.busy=true;try{const now=new Date(),date=this.istDate(now),time=this.istTime(now);if(!this.isTradingDay(date))return;
    if(time>='08:40'&&time<'09:15')await this.once(`${date}:references`,async()=>{await this.marketData.refreshInstruments();await this.marketData.refreshMarketHolidays();});
    if(time>='09:15'&&time<'09:30')await this.once(`${date}:opening-reconcile`,()=>this.reconcile());
    if(time>='09:30'&&time<'10:00')await this.once(`${date}:entries`,async()=>{await this.reconcile();const positions=this.store.get().positions.filter(x=>x.status==='OPEN'),signals=this.store.get().signals.filter(x=>x.status==='PENDING'),keys=[...new Set([...positions.map(x=>x.instrumentKey),...signals.map(x=>x.instrumentKey)])],prices=await this.upstox.prices(keys);this.risk.enforce(prices,date);await this.strategy.executePendingExits(prices);await this.strategy.executePending(prices);});
    if(time>='09:15'&&time<='15:30')await this.intraday(date);
    if(time>='15:31'&&time<'16:00')await this.once(`${date}:closing-reconcile`,()=>this.reconcile());
    if(time>='16:00'){await this.once(`${date}:daily-exits`,()=>this.strategy.evaluateDailyExits());await this.once(`${date}:daily-scan`,()=>this.strategy.scan());}
  }catch(error){this.store.log(`Scheduler: ${(error as Error).message}`,'ERROR');}finally{this.busy=false;}}
  private async intraday(date:string){const positions=this.store.get().positions.filter(x=>x.status==='OPEN');if(!positions.length)return;const prices=await this.upstox.prices([...new Set(positions.map(x=>x.instrumentKey))]);this.risk.enforce(prices,date);await this.strategy.monitor(prices);}
  private async reconcile(){const [brokerOrders,brokerPositions,holdings]:any=await Promise.all([this.upstox.orders(),this.upstox.positions().catch(()=>[]),this.upstox.holdings().catch(()=>[])]),brokerQty=new Map<string,number>();for(const row of [...brokerPositions,...holdings]){const key=row.instrument_token||row.instrument_key;if(!key)continue;brokerQty.set(key,Math.max(brokerQty.get(key)||0,Number(row.quantity||0)));}this.store.update(s=>{for(const order of s.orders.filter(x=>x.brokerOrderId)){const broker=brokerOrders.find((x:any)=>x.order_id===order.brokerOrderId);if(!broker)continue;order.status=String(broker.status||order.status).toUpperCase();const filled=Number(broker.filled_quantity),average=Number(broker.average_price);if(Number.isFinite(filled))order.filledQuantity=filled;if(Number.isFinite(average)&&average>0)order.executedPrice=average;}for(const broker of brokerOrders.filter((x:any)=>String(x.tag||'').startsWith('CLTF-')&&!String(x.tag||'').startsWith('CLTF-X-')&&String(x.transaction_type).toUpperCase()==='BUY'&&Number(x.filled_quantity)>0)){if(s.orders.some(x=>x.brokerOrderId===broker.order_id))continue;const symbol=String(broker.trading_symbol||broker.tradingsymbol||'').replace(/-EQ$/,''),price=Number(broker.average_price),quantity=Number(broker.filled_quantity),key=broker.instrument_token;s.orders.unshift({id:crypto.randomUUID(),brokerOrderId:broker.order_id,instrumentKey:key,symbol,side:'BUY',quantity,price,executedPrice:price,filledQuantity:quantity,status:String(broker.status).toUpperCase(),mode:this.upstox.mode(),tag:broker.tag,createdAt:new Date().toISOString(),reason:'RECOVERED_ENTRY'});if(!s.positions.some(x=>x.status==='OPEN'&&x.instrumentKey===key)){s.positions.push({id:crypto.randomUUID(),symbol,instrumentKey:key,quantity,entryPrice:price,entryDate:new Date().toISOString(),stopLoss:price*(1-STRATEGY.stopPct),target:price*(1+STRATEGY.targetPct),sector:SECTORS[symbol]||'UNCLASSIFIED',status:'OPEN'});s.portfolio.cash=Math.max(0,s.portfolio.cash-price*quantity);}}for(const position of s.positions.filter(x=>x.status==='OPEN')){const brokerQuantity=brokerQty.get(position.instrumentKey);if(brokerQuantity===undefined||brokerQuantity>=position.quantity)continue;position.quantity=brokerQuantity;if(brokerQuantity===0){position.status='CLOSED';position.exitDate=new Date().toISOString();position.exitReason='BROKER_RECONCILIATION';}}});return {orders:brokerOrders.length,positions:brokerQty.size};}
  private async once(key:string,job:()=>Promise<unknown>){if(this.completed.has(key))return;await job();this.completed.add(key);}
  private isTradingDay(date:string){const day=new Date(`${date}T12:00:00+05:30`).getUTCDay();return day!==0&&day!==6&&!(this.store.get().marketHolidays||[]).includes(date);}
  private istDate(date:Date){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);}
  private istTime(date:Date){return new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}).format(date);}
}
