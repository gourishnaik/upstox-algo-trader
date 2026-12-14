import { Injectable } from '@nestjs/common';
import { Candle, OrderRecord, Side, TradingMode } from './domain';
import { StoreService } from './store.service';

@Injectable()
export class UpstoxService {
  private readonly base='https://api.upstox.com';
  constructor(private store:StoreService) {}
  token(){ return this.store.get().accessToken || process.env.UPSTOX_ACCESS_TOKEN || ''; }
  mode():TradingMode { return (process.env.TRADING_MODE==='LIVE'?'LIVE':'PAPER'); }
  authUrl(state:string){ const p=new URLSearchParams({response_type:'code',client_id:process.env.UPSTOX_API_KEY||'',redirect_uri:process.env.UPSTOX_REDIRECT_URI||'',state}); return `${this.base}/v2/login/authorization/dialog?${p}`; }
  async exchangeCode(code:string){
    const body=new URLSearchParams({code,client_id:process.env.UPSTOX_API_KEY||'',client_secret:process.env.UPSTOX_API_SECRET||'',redirect_uri:process.env.UPSTOX_REDIRECT_URI||'',grant_type:'authorization_code'});
    const r=await fetch(`${this.base}/v2/login/authorization/token`,{method:'POST',headers:{Accept:'application/json','Content-Type':'application/x-www-form-urlencoded'},body});
    const data:any=await r.json(); if(!r.ok) throw new Error(data?.errors?.[0]?.message||'Token exchange failed');
    this.store.update(s=>{s.accessToken=data.access_token; delete s.oauthState;}); return data;
  }
  private async api(path:string, init:RequestInit={}){
    const token=this.token(); if(!token) throw new Error('Upstox is not authenticated');
    const r=await fetch(`${this.base}${path}`,{...init,headers:{Accept:'application/json',Authorization:`Bearer ${token}`,'Content-Type':'application/json',...(init.headers||{})}});
    const data:any=await r.json(); if(!r.ok||data.status==='error') throw new Error(data?.errors?.[0]?.message||`Upstox HTTP ${r.status}`); return data.data;
  }
  profile(){return this.api('/v2/user/profile');}
  funds(){return this.api('/v2/user/get-funds-and-margin');}
  holdings(){return this.api('/v2/portfolio/long-term-holdings');}
  orders(){return this.api('/v2/order/retrieve-all');}
  async candles(key:string,from:string,to:string):Promise<Candle[]>{
    const data=await this.api(`/v3/historical-candle/${encodeURIComponent(key)}/days/1/${to}/${from}`);
    return (data.candles||[]).map((x:any[])=>({timestamp:x[0],open:x[1],high:x[2],low:x[3],close:x[4],volume:x[5]})).sort((a:Candle,b:Candle)=>a.timestamp.localeCompare(b.timestamp));
  }
  async quotes(keys:string[]):Promise<Record<string,any>>{ return this.api(`/v3/market-quote/ltp?instrument_key=${keys.map(encodeURIComponent).join(',')}`); }
  async placeOrder(input:{instrumentKey:string;symbol:string;side:Side;quantity:number;price:number;reason:string;tag:string}):Promise<OrderRecord>{
    const mode=this.mode();
    if(mode==='LIVE' && process.env.LIVE_TRADING_CONFIRMATION!=='I_UNDERSTAND_LIVE_ORDERS') throw new Error('Live trading safety lock is active');
    let brokerOrderId:string|undefined, status='COMPLETE';
    if(mode==='LIVE'){
      const data=await this.api('/v3/order/place',{method:'POST',body:JSON.stringify({quantity:input.quantity,product:'D',validity:'DAY',price:input.price,tag:input.tag,instrument_token:input.instrumentKey,order_type:input.price>0?'LIMIT':'MARKET',transaction_type:input.side,disclosed_quantity:0,trigger_price:0,is_amo:false,slice:true})});
      brokerOrderId=data.order_ids?.[0]||data.order_id; status='SUBMITTED';
    }
    const order:OrderRecord={id:crypto.randomUUID(),brokerOrderId,...input,status,mode,createdAt:new Date().toISOString()};
    this.store.update(s=>s.orders.unshift(order)); return order;
  }
}
