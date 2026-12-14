import { Injectable } from '@nestjs/common';
import { Candle, OrderRecord, Side, TradingMode } from './domain';
import { StoreService } from './store.service';

@Injectable()
export class UpstoxService {
  private readonly base='https://api.upstox.com';
  private readonly orderBase='https://api-hft.upstox.com';
  constructor(private store:StoreService) {}
  token(){
    const s=this.store.get();
    if(s.accessToken&&!(s.tokenIssuedAt&&Date.now()<UpstoxService.expiresAt(s.tokenIssuedAt)))this.expireSession('Upstox session expired (daily 03:30 IST reset); reconnect');
    return this.store.get().accessToken||'';
  }
  /** Upstox access tokens are valid until the next 03:30 IST (22:00 UTC) after issue. */
  static expiresAt(issuedAt:string){const issued=new Date(issuedAt),expiry=Date.UTC(issued.getUTCFullYear(),issued.getUTCMonth(),issued.getUTCDate(),22,0,0);return expiry>issued.getTime()?expiry:expiry+86400000;}
  private expireSession(message:string){this.store.update(s=>{delete s.accessToken;delete s.tokenIssuedAt;});this.store.log(message,'WARN');}
  mode():TradingMode { return (process.env.TRADING_MODE==='LIVE'?'LIVE':'PAPER'); }
  authUrl(state:string){ const p=new URLSearchParams({response_type:'code',client_id:process.env.UPSTOX_API_KEY||'',redirect_uri:process.env.UPSTOX_REDIRECT_URI||'',state}); return `${this.base}/v2/login/authorization/dialog?${p}`; }
  async exchangeCode(code:string){
    const body=new URLSearchParams({code,client_id:process.env.UPSTOX_API_KEY||'',client_secret:process.env.UPSTOX_API_SECRET||'',redirect_uri:process.env.UPSTOX_REDIRECT_URI||'',grant_type:'authorization_code'});
    const r=await fetch(`${this.base}/v2/login/authorization/token`,{method:'POST',headers:{Accept:'application/json','Content-Type':'application/x-www-form-urlencoded'},body});
    const data:any=await r.json(); if(!r.ok) throw new Error(data?.errors?.[0]?.message||'Token exchange failed');
    this.store.update(s=>{s.accessToken=data.access_token; s.tokenIssuedAt=new Date().toISOString(); delete s.oauthState;}); return data;
  }
  private async api(path:string, init:RequestInit={}, base=this.base){
    const token=this.token(); if(!token) throw new Error('Upstox is not authenticated');
    let last:Error|undefined;const attempts=String(init.method||'GET').toUpperCase()==='GET'?3:1;
    for(let attempt=0;attempt<attempts;attempt++)try{
      const r=await fetch(`${base}${path}`,{...init,headers:{Accept:'application/json',Authorization:`Bearer ${token}`,'Content-Type':'application/json',...(init.headers||{})}});
      if(r.status===401){this.expireSession('Upstox rejected the access token; reconnect');throw new Error('Upstox is not authenticated');}
      const data:any=await r.json();
      if(r.ok&&data.status!=='error')return data.data;
      const error=new Error(data?.errors?.[0]?.message||`Upstox HTTP ${r.status}`);
      if(r.status<500&&r.status!==429)throw error;last=error;
    }catch(error){last=error as Error;if(attempt===attempts-1)break;await new Promise(resolve=>setTimeout(resolve,300*2**attempt));}
    throw last||new Error('Upstox API request failed');
  }
  profile(){return this.api('/v2/user/profile');}
  funds(){return this.api('/v3/user/get-funds-and-margin');}
  async availableCash(){
    if(this.mode()==='PAPER') return this.store.get().portfolio.cash;
    const data=await this.funds();
    const cash=Number(data?.available_to_trade?.cash_available_to_trade?.total);
    if(!Number.isFinite(cash)||cash<0)throw new Error('Upstox available cash is unavailable');
    const configuredLimit=Number(process.env.LIVE_CAPITAL_LIMIT||10000);
    const limit=Number.isFinite(configuredLimit)&&configuredLimit>0?configuredLimit:10000;
    return Math.min(cash,this.store.get().portfolio.cash,limit);
  }
  holdings(){return this.api('/v2/portfolio/long-term-holdings');}
  positions(){return this.api('/v2/portfolio/short-term-positions');}
  mutualFundHoldings(){return this.api('/v2/mf/holdings');}
  orders(){return this.api('/v2/order/retrieve-all');}
  orderDetails(orderId:string){return this.api(`/v2/order/details?order_id=${encodeURIComponent(orderId)}`);}
  async candles(key:string,from:string,to:string):Promise<Candle[]>{
    const data=await this.api(`/v3/historical-candle/${encodeURIComponent(key)}/days/1/${to}/${from}`);
    return (data.candles||[]).map((x:any[])=>({timestamp:x[0],open:x[1],high:x[2],low:x[3],close:x[4],volume:x[5]})).sort((a:Candle,b:Candle)=>a.timestamp.localeCompare(b.timestamp));
  }
  async quotes(keys:string[]):Promise<Record<string,any>>{if(!keys.length)return {};return this.api(`/v3/market-quote/ltp?instrument_key=${keys.map(encodeURIComponent).join(',')}`);}
  async prices(keys:string[]){const raw=await this.quotes(keys),prices:Record<string,number>={};for(const [key,value] of Object.entries(raw||{})){const item:any=value;const instrument=item.instrument_token||item.instrument_key||key;const price=Number(item.last_price??item.ltp);if(Number.isFinite(price)&&price>0)prices[instrument]=price;}return prices;}
  marketTimings(date:string){return this.api(`/v2/market/timings/${date}`);}
  marketHolidays(){return this.api('/v2/market/holidays');}
  async brokerage(instrumentKey:string,quantity:number,side:Side,price:number){const q=new URLSearchParams({instrument_token:instrumentKey,quantity:String(quantity),product:'D',transaction_type:side,price:String(price)}),data=await this.api(`/v2/charges/brokerage?${q}`),charges=data?.charges||{},dp=side==='SELL'&&process.env.INCLUDE_DP_CHARGE!=='false'?Number(charges.dp_plan?.min_expense||0):0;return Number(charges.total||0)+dp;}
  async placeOrder(input:{instrumentKey:string;symbol:string;side:Side;quantity:number;price:number;reason:string;tag:string}):Promise<OrderRecord>{
    const mode=this.mode();
    if(mode==='LIVE' && process.env.LIVE_TRADING_CONFIRMATION!=='I_UNDERSTAND_LIVE_ORDERS') throw new Error('Live trading safety lock is active');
    let brokerOrderId:string|undefined, status='COMPLETE', executedPrice=input.price, filledQuantity=input.quantity;
    if(mode==='LIVE'){
      const local=this.store.get().orders.find(x=>x.tag===input.tag&&!['REJECTED','CANCELLED'].includes(x.status));
      if(local)return local;
      const brokerOrders:any[]=await this.orders().catch(()=>[]);
      const existing=brokerOrders.find(x=>x.tag===input.tag);
      let data:any=existing?{order_id:existing.order_id}:undefined;
      if(!data)try{data=await this.api('/v3/order/place',{method:'POST',body:JSON.stringify({quantity:input.quantity,product:'D',validity:'DAY',price:0,tag:input.tag,instrument_token:input.instrumentKey,order_type:'MARKET',transaction_type:input.side,disclosed_quantity:0,trigger_price:0,is_amo:false,slice:false,market_protection:-1})},this.orderBase);}catch(error){const recovered:any[] = await this.orders().catch(()=>[]),match=recovered.find(x=>x.tag===input.tag);if(!match)throw error;data={order_id:match.order_id};}
      brokerOrderId=data.order_ids?.[0]||data.order_id;
      if(!brokerOrderId)throw new Error('Upstox accepted the order but returned no order id');
      const fill=await this.waitForFill(brokerOrderId);
      status=String(fill.status||'').toUpperCase();
      executedPrice=Number(fill.average_price);
      filledQuantity=Number(fill.filled_quantity);
      if(!Number.isFinite(filledQuantity)||filledQuantity<0)filledQuantity=0;
      if(filledQuantity>0&&(!Number.isFinite(executedPrice)||executedPrice<=0))throw new Error(`Upstox order ${brokerOrderId} has a fill without an average price`);
    }
    const fallbackRate=Number(process.env.TRANSACTION_CHARGE_FALLBACK_PERCENT||0.4)/100;
    const charges=mode==='LIVE'?await this.brokerage(input.instrumentKey,filledQuantity,input.side,executedPrice).catch(()=>executedPrice*filledQuantity*fallbackRate):executedPrice*filledQuantity*fallbackRate;
    const slippage=input.price>0?(input.side==='BUY'?executedPrice-input.price:input.price-executedPrice)*filledQuantity:0;
    const order:OrderRecord={id:crypto.randomUUID(),brokerOrderId,...input,executedPrice,filledQuantity,charges,slippage,status,mode,createdAt:new Date().toISOString()};
    this.store.update(s=>s.orders.unshift(order));
    if(filledQuantity<=0)throw new Error(`Upstox order ${brokerOrderId} did not fill (${status})`);
    return order;
  }
  private async waitForFill(orderId:string){
    let details:any={status:'submitted',filled_quantity:0};
    for(let attempt=0;attempt<20;attempt++){
      details=await this.orderDetails(orderId);
      const status=String(details?.status||'').toLowerCase();
      if(['complete','rejected','cancelled'].includes(status))return details;
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    return details;
  }
}
