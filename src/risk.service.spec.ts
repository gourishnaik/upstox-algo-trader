import { RiskService } from './risk.service';

describe('risk sizing',()=>{it('obeys per-stock and risk caps',()=>{const store:any={get:()=>({portfolio:{cash:100000,peakEquity:100000,previousDayEquity:100000,consecutiveLosses:0,disabled:false,newTradesToday:0,cooldowns:{}},positions:[]})};const risk=new RiskService(store);expect(risk.quantity(500)).toBe(19);});});
