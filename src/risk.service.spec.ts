import { RiskService } from './risk.service';

describe('risk controls',()=>{
  const makeStore=(cash=10000)=>{const state:any={portfolio:{cash,peakEquity:10000,previousDayEquity:10000,lastEquity:10000,equityDate:'2026-12-13',consecutiveLosses:0,disabled:false,newTradesToday:0,cooldowns:{}},positions:[]};return {state,get:()=>state,update:(fn:any)=>{fn(state);return state;}};};
  it('uses one fifth of available cash and applies costs',()=>{const risk=new RiskService(makeStore() as any);expect(risk.quantity(500)).toBe(3);});
  it('persists and enforces the daily loss halt',()=>{const store=makeStore(9800),risk=new RiskService(store as any);const gate=risk.enforce({},'2026-12-14');expect(gate.allowed).toBe(false);expect(store.state.portfolio.riskHaltReason).toBe('Daily loss limit reached');});
  it('persists and enforces maximum drawdown',()=>{const store=makeStore(9400),risk=new RiskService(store as any);risk.enforce({},'2026-12-14');expect(store.state.portfolio.riskHaltReason).toBe('Maximum drawdown reached');});
});
