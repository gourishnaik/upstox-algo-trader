import { Body, Controller, Get, MessageEvent, Post, Query, Redirect, Sse } from '@nestjs/common';
import { Observable, auditTime, catchError, from, interval, map, merge, of, share, startWith, switchMap, timer } from 'rxjs';
import { randomBytes } from 'crypto';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { UpstoxService } from './upstox.service';
import { MarketDataService } from './market-data.service';
import { STRATEGY } from './config';

@Controller('api')
export class AppController {
  /** Broker portfolio polled every 30 s while any dashboard is open, shared across open tabs. */
  private readonly portfolio$:Observable<MessageEvent>;
  constructor(private store:StoreService,private upstox:UpstoxService,private marketData:MarketDataService,private risk:RiskService){
    this.portfolio$=timer(0,30000).pipe(switchMap(()=>from(this.portfolio()).pipe(catchError(error=>of({holdings:[],mutualFunds:[],errors:[(error as Error).message],updatedAt:new Date().toISOString()})))),map(data=>({type:'portfolio',data})),share());
  }
  /**
   * Live dashboard stream (server-sent events). Status is pushed whenever engine state changes,
   * batched to at most two per second, and re-sent every 15 s so the session state stays current.
   */
  @Sse('events') events():Observable<MessageEvent>{
    const status$=merge(this.store.changes.pipe(auditTime(500)),interval(15000)).pipe(startWith(undefined),map(()=>({type:'status',data:this.status()})));
    return merge(status$,this.portfolio$);
  }
  @Get('status') status(){
    const authenticated=!!this.upstox.token(),gate=this.risk.gate(authenticated),s=this.store.get(),key=this.marketData.etfKey();
    return {mode:this.upstox.mode(),authenticated,
      strategy:{etfSymbol:STRATEGY.etfSymbol,instrumentKey:key,lastPrice:s.lastPrices?.[key],buyWindow:`${STRATEGY.buyWindowStart}–${STRATEGY.buyWindowEnd} IST`,cashBufferPercent:STRATEGY.cashBufferPct*100,lastBuyDate:s.portfolio.lastBuyDate},
      gate,portfolio:s.portfolio,positions:s.positions,orders:s.orders,logs:s.logs.slice(0,100)};
  }
  @Get('auth/login') @Redirect() login(){const state=randomBytes(24).toString('hex');this.store.update(s=>s.oauthState=state);return {url:this.upstox.authUrl(state)};}
  @Get('auth/callback') @Redirect('/') async callback(@Query('code')code:string,@Query('state')state:string){if(!code||state!==this.store.get().oauthState)throw new Error('Invalid OAuth callback state');await this.upstox.exchangeCode(code);this.store.update(s=>{s.portfolio.disabled=false;delete s.portfolio.disableReason;});this.store.log('Upstox authentication completed; entries resumed');return {url:'/'};}
  @Post('controls/pause') pause(@Body()b:{reason?:string}){return this.store.update(s=>{s.portfolio.disabled=true;s.portfolio.disableReason=b.reason||'Stopped from dashboard';});}
  @Get('broker/reconcile') async reconcile(){return Promise.all([this.upstox.holdings(),this.upstox.orders(),this.upstox.funds()]).then(([holdings,orders,funds])=>({holdings,orders,funds}));}
  @Get('broker/portfolio') async portfolio(){
    const [equityResult,mfResult]=await Promise.allSettled([this.upstox.holdings(),this.upstox.mutualFundHoldings()]);
    const errors:string[]=[];
    if(equityResult.status==='rejected')errors.push(`Equity holdings: ${equityResult.reason?.message||'unavailable'}`);
    if(mfResult.status==='rejected')errors.push(`Mutual funds: ${mfResult.reason?.message||'unavailable'}`);
    const equity=equityResult.status==='fulfilled'&&Array.isArray(equityResult.value)?equityResult.value:[];
    const mutualFunds=mfResult.status==='fulfilled'&&Array.isArray(mfResult.value)?mfResult.value:[];
    return {
      holdings:equity.map((x:any)=>({symbol:x.trading_symbol||x.tradingsymbol,company:x.company_name,quantity:Number(x.quantity||0),averagePrice:Number(x.average_price||0),lastPrice:Number(x.last_price||0),pnl:Number(x.pnl||0),dayChangePercent:Number(x.day_change_percentage||0),value:Number(x.quantity||0)*Number(x.last_price||0)})),
      mutualFunds:mutualFunds.map((x:any)=>({fund:x.fund,quantity:Number(x.quantity||0),averagePrice:Number(x.average_price||0),lastPrice:Number(x.last_price||0),lastPriceDate:x.last_price_date,pnl:Number(x.pnl||0),value:Number(x.quantity||0)*Number(x.last_price||0)})),
      errors,
      updatedAt:new Date().toISOString(),
    };
  }
}
