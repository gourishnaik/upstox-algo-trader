import { RiskService } from './risk.service';

describe('risk tracking',()=>{
  const makeStore=()=>{const state:any={portfolio:{cash:1000,peakEquity:10000,previousDayEquity:10000,lastEquity:10000,equityDate:'2026-12-14',disabled:false},positions:[{instrumentKey:'k',quantity:100,entryPrice:90,status:'OPEN'}]};return {state,get:()=>state,update:(fn:any)=>{fn(state);return state;}};};
  it('values the position at the latest price and reports drawdown without halting',()=>{
    const store=makeStore(),risk=new RiskService(store as any);
    expect(risk.track({k:60},'2026-12-15')).toBe(7000);
    const gate=risk.gate(true);
    expect(gate.drawdown).toBeCloseTo(0.3);
    expect(gate.allowed).toBe(true);
    expect(store.state.portfolio.previousDayEquity).toBe(10000);
  });
  it('raises the peak when equity makes a new high',()=>{
    const store=makeStore(),risk=new RiskService(store as any);
    risk.track({k:100},'2026-12-15');
    expect(store.state.portfolio.peakEquity).toBe(11000);
  });
  it('blocks buys only on a manual stop or a missing broker session',()=>{
    const store=makeStore(),risk=new RiskService(store as any);
    expect(risk.gate(false).reasons).toEqual(['Broker disconnected']);
    store.state.portfolio.disabled=true;store.state.portfolio.disableReason='Stopped';
    expect(risk.gate(true).reasons).toEqual(['Stopped']);
  });
});
