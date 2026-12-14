import { Body, Controller, Get, Post, Query, Redirect } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';

@Controller('api')
export class AppController {
  constructor(private store:StoreService,private upstox:UpstoxService,private strategy:StrategyService,private risk:RiskService){}
  @Get('status') status(){const gate=this.risk.gate(true,!!this.upstox.token());const s=this.store.get();return {mode:this.upstox.mode(),authenticated:!!this.upstox.token(),gate,portfolio:s.portfolio,signals:s.signals,positions:s.positions,orders:s.orders,logs:s.logs.slice(0,100)};}
  @Get('auth/login') @Redirect() login(){const state=randomBytes(24).toString('hex');this.store.update(s=>s.oauthState=state);return {url:this.upstox.authUrl(state)};}
  @Get('auth/callback') @Redirect('/') async callback(@Query('code')code:string,@Query('state')state:string){if(!code||state!==this.store.get().oauthState)throw new Error('Invalid OAuth callback state');await this.upstox.exchangeCode(code);this.store.log('Upstox authentication completed');return {url:'/'};}
  @Post('scan') scan(@Body()b:{instruments:Record<string,string>;earnings?:string[]}){return this.strategy.scan(b.instruments||{},b.earnings||[]);}
  @Post('execute') execute(@Body()b:{prices:Record<string,number>}){return this.strategy.executePending(b.prices||{});}
  @Post('monitor') monitor(@Body()b:{prices:Record<string,number>}){return this.strategy.monitor(b.prices||{});}
  @Post('controls/pause') pause(@Body()b:{reason?:string}){return this.store.update(s=>{s.portfolio.disabled=true;s.portfolio.disableReason=b.reason||'Paused from dashboard';});}
  @Post('controls/resume') resume(){return this.store.update(s=>{s.portfolio.disabled=false;delete s.portfolio.disableReason;});}
  @Get('broker/reconcile') async reconcile(){return Promise.all([this.upstox.holdings(),this.upstox.orders(),this.upstox.funds()]).then(([holdings,orders,funds])=>({holdings,orders,funds}));}
}
