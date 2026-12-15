import { StrategyService } from './strategy.service';
import { RiskService } from './risk.service';

const makeStore=(overrides:any={})=>{
  const state:any={positions:[],orders:[],logs:[],portfolio:{cash:10000,peakEquity:10000,previousDayEquity:10000,disabled:false},instruments:{MOM30IETF:'NSE_EQ|ETF'},...overrides};
  return {state,get:()=>state,update:(fn:any)=>{fn(state);return state;},log:jest.fn((message:string)=>state.logs.unshift({message}))};
};
const makeStrategy=(store:any,{price=50,cash=10000,token='t',fill=(input:any)=>({...input,executedPrice:input.price,filledQuantity:input.quantity,charges:20,slippage:0,status:'COMPLETE'})}={})=>{
  const upstox:any={token:()=>token,prices:jest.fn(async()=>({'NSE_EQ|ETF':price})),availableCash:jest.fn(async()=>cash),placeOrder:jest.fn(async(input:any)=>fill(input))};
  const marketData:any={etfKey:()=>store.get().instruments.MOM30IETF};
  return {strategy:new StrategyService(store,upstox,new RiskService(store),marketData),upstox};
};

describe('momentum ETF accumulation',()=>{
  beforeEach(()=>{delete process.env.ETF_SYMBOL;delete process.env.ETF_CASH_BUFFER_PERCENT;delete process.env.TRANSACTION_CHARGE_FALLBACK_PERCENT;});

  it('sizes the buy after the cash buffer and estimated charges',()=>{
    const {strategy}=makeStrategy(makeStore());
    // 10000 * 0.99 / (50 * 1.004) = 197.2
    expect(strategy.quantity(50,10000)).toBe(197);
    expect(strategy.quantity(20000,10000)).toBe(0);
    expect(strategy.quantity(0,10000)).toBe(0);
  });

  it('invests idle cash once and books the position and cash',async()=>{
    const store=makeStore(),{strategy,upstox}=makeStrategy(store);
    await expect(strategy.invest('2026-12-15')).resolves.toEqual({bought:197});
    expect(upstox.placeOrder).toHaveBeenCalledWith(expect.objectContaining({side:'BUY',quantity:197,symbol:'MOM30IETF',tag:'ETF-B-20261215'}));
    expect(store.state.positions).toHaveLength(1);
    expect(store.state.positions[0]).toMatchObject({quantity:197,entryPrice:50,status:'OPEN'});
    expect(store.state.portfolio.cash).toBeCloseTo(10000-197*50-20);
    await expect(strategy.invest('2026-12-15')).resolves.toMatchObject({bought:0});
    expect(upstox.placeOrder).toHaveBeenCalledTimes(1);
  });

  it('averages later buys into the same position',()=>{
    const store=makeStore(),{strategy}=makeStrategy(store);
    strategy.recordBuy({instrumentKey:'NSE_EQ|ETF',symbol:'MOM30IETF',filledQuantity:10,executedPrice:50,charges:0} as any,'2026-12-15');
    strategy.recordBuy({instrumentKey:'NSE_EQ|ETF',symbol:'MOM30IETF',filledQuantity:30,executedPrice:60,charges:0} as any,'2026-12-16');
    expect(store.state.positions).toHaveLength(1);
    expect(store.state.positions[0].quantity).toBe(40);
    expect(store.state.positions[0].entryPrice).toBeCloseTo(57.5);
  });

  it('does not buy when stopped from the dashboard or disconnected',async()=>{
    const stopped=makeStore();stopped.state.portfolio.disabled=true;
    const a=makeStrategy(stopped);
    await expect(a.strategy.invest('2026-12-15')).resolves.toMatchObject({bought:0});
    expect(a.upstox.placeOrder).not.toHaveBeenCalled();
    const b=makeStrategy(makeStore(),{token:''});
    await expect(b.strategy.invest('2026-12-15')).resolves.toMatchObject({bought:0,reasons:['Broker disconnected']});
    expect(b.upstox.placeOrder).not.toHaveBeenCalled();
  });

  it('skips without ordering when idle cash cannot buy one unit',async()=>{
    const store=makeStore(),{strategy,upstox}=makeStrategy(store,{cash:30});
    await expect(strategy.invest('2026-12-15')).resolves.toMatchObject({bought:0});
    expect(upstox.placeOrder).not.toHaveBeenCalled();
  });

  it('does not retry the same day after a rejected order',async()=>{
    const store=makeStore(),{strategy,upstox}=makeStrategy(store);
    upstox.placeOrder.mockRejectedValueOnce(new Error('did not fill (REJECTED)'));
    await expect(strategy.invest('2026-12-15')).rejects.toThrow('REJECTED');
    await expect(strategy.invest('2026-12-15')).resolves.toMatchObject({bought:0});
    expect(upstox.placeOrder).toHaveBeenCalledTimes(1);
    expect(store.state.positions).toHaveLength(0);
  });
});
