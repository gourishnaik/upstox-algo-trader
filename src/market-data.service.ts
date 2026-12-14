import { Injectable } from '@nestjs/common';
import { gunzipSync } from 'zlib';
import { NIFTY_50 } from './domain';
import { StoreService } from './store.service';
import { UpstoxService } from './upstox.service';

@Injectable()
export class MarketDataService {
  constructor(private store:StoreService,private upstox:UpstoxService){}
  async refreshInstruments(){
    const url=process.env.UPSTOX_INSTRUMENTS_URL||'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz';
    const response=await fetch(url);
    if(!response.ok)throw new Error(`Instrument master HTTP ${response.status}`);
    const raw=Buffer.from(await response.arrayBuffer());
    const rows:any[]=JSON.parse((raw[0]===0x1f&&raw[1]===0x8b?gunzipSync(raw):raw).toString('utf8'));
    const wanted=new Set(NIFTY_50), instruments:Record<string,string>={};
    for(const row of rows){const symbol=String(row.trading_symbol||'').replace(/-EQ$/,'');if(wanted.has(symbol)&&row.segment==='NSE_EQ'&&row.instrument_type==='EQ')instruments[symbol]=row.instrument_key;}
    if(Object.keys(instruments).length!==NIFTY_50.length)throw new Error(`Instrument master mapped ${Object.keys(instruments).length}/${NIFTY_50.length} Nifty symbols`);
    this.store.update(s=>{s.instruments=instruments;});
    return instruments;
  }
  instruments(){return this.store.get().instruments||{};}
  async refreshMarketHolidays(){const rows:any[]=await this.upstox.marketHolidays();const holidays=rows.filter(x=>x.holiday_type==='TRADING_HOLIDAY'&&(!x.closed_exchanges||x.closed_exchanges.includes('NSE'))).map(x=>String(x.date));this.store.update(s=>{s.marketHolidays=holidays;});return holidays;}
}
