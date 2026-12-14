import { Body, Controller, Get, Post, Query, Redirect } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';
import { STRATEGY } from './config';

@Controller('api')
export class AppController {
  constructor(private store:StoreService,private upstox:UpstoxService,private strategy:StrategyService,private risk:RiskService){}
  @Get('status') status(){const gate=this.risk.gate(true,!!this.upstox.token());const s=this.store.get();return {mode:this.upstox.mode(),authenticated:!!this.upstox.token(),limits:{maxOpenPositions:STRATEGY.maxPositions,maxNewTradesPerDay:STRATEGY.maxNewTradesPerDay,stopLossPercent:STRATEGY.stopPct*100,profitTargetPercent:STRATEGY.targetPct*100},gate,portfolio:s.portfolio,signals:s.signals,positions:s.positions,orders:s.orders,logs:s.logs.slice(0,100)};}
  @Get('auth/login') @Redirect() login(){const state=randomBytes(24).toString('hex');this.store.update(s=>s.oauthState=state);return {url:this.upstox.authUrl(state)};}
  @Get('auth/callback') @Redirect('/') async callback(@Query('code')code:string,@Query('state')state:string){if(!code||state!==this.store.get().oauthState)throw new Error('Invalid OAuth callback state');await this.upstox.exchangeCode(code);this.store.log('Upstox authentication completed');return {url:'/'};}
  @Post('scan') scan(@Body()b:{instruments:Record<string,string>}){return this.strategy.scan(b.instruments||{});}
  @Post('execute') execute(@Body()b:{prices:Record<string,number>}){return this.strategy.executePending(b.prices||{});}
  @Post('monitor') monitor(@Body()b:{prices:Record<string,number>}){return this.strategy.monitor(b.prices||{});}
  @Post('controls/pause') pause(@Body()b:{reason?:string}){return this.store.update(s=>{s.portfolio.disabled=true;s.portfolio.disableReason=b.reason||'Paused from dashboard';});}
  @Post('controls/resume') resume(){return this.store.update(s=>{s.portfolio.disabled=false;delete s.portfolio.disableReason;delete s.portfolio.riskHaltReason;delete s.portfolio.riskHaltDate;});}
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
