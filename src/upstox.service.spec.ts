import { UpstoxService } from './upstox.service';

describe('Upstox session expiry',()=>{
  it('expires at the next 03:30 IST after issue',()=>{
    expect(new Date(UpstoxService.expiresAt('2026-12-14T10:00:00+05:30')).toISOString()).toBe('2026-12-14T22:00:00.000Z');
    expect(new Date(UpstoxService.expiresAt('2026-12-15T02:00:00+05:30')).toISOString()).toBe('2026-12-14T22:00:00.000Z');
  });
  it('clears an expired or untimestamped saved token',()=>{
    const state:any={accessToken:'old',logs:[]};
    const store={get:()=>state,update:(fn:any)=>fn(state),log:jest.fn()};
    expect(new UpstoxService(store as any).token()).toBe('');
    expect(state.accessToken).toBeUndefined();
    state.accessToken='fresh';state.tokenIssuedAt=new Date().toISOString();
    expect(new UpstoxService(store as any).token()).toBe('fresh');
  });
});
