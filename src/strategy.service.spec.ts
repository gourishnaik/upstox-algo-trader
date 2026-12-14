import { StrategyService } from './strategy.service';

describe('dynamic trailing stop',()=>{
  const position:any={id:'p1',symbol:'INFY',instrumentKey:'key',quantity:1,entryPrice:100,entryDate:'2026-01-01',highestPrice:100,stopLoss:98.5,target:103,sector:'Technology',status:'OPEN'};
  const state:any={positions:[position],portfolio:{cash:9000,peakEquity:10000,previousDayEquity:10000,consecutiveLosses:0,disabled:false,newTradesToday:0,cooldowns:{}},signals:[],orders:[],logs:[]};
  const store:any={get:()=>state,update:(fn:any)=>{fn(state);return state;}};
  const strategy=new StrategyService(store,{} as any,{} as any,{} as any);
  const exit=jest.spyOn(strategy,'exit').mockResolvedValue(undefined);
  it('raises the stop through configured tiers and never lowers it',async()=>{await strategy.monitor({key:102.6});expect(position.highestPrice).toBe(102.6);expect(position.stopLoss).toBeCloseTo(101.5);await strategy.monitor({key:101.8});expect(position.stopLoss).toBeCloseTo(101.5);expect(exit).not.toHaveBeenCalled();});
  it('triggers a market exit reference when price falls through the raised stop',async()=>{await strategy.monitor({key:101.4});expect(exit).toHaveBeenCalledWith(position,101.4,'TRAILING_STOP');});
});
