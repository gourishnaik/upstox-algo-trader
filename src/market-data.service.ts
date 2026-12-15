import { Injectable } from '@nestjs/common';
import { gunzipSync } from 'zlib';
import { STRATEGY } from './config';
import { StoreService } from './store.service';
import { UpstoxService } from './upstox.service';

@Injectable()
export class MarketDataService {
  constructor(private store:StoreService,private upstox:UpstoxService){}
  /** Looks up the configured ETF's instrument key in the official Upstox NSE instrument master. */
  async refreshInstruments(){
    const url=process.env.UPSTOX_INSTRUMENTS_URL||'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz';
    const response=await fetch(url);
    if(!response.ok)throw new Error(`Instrument master HTTP ${response.status}`);
    const raw=Buffer.from(await response.arrayBuffer());
    const rows:any[]=JSON.parse((raw[0]===0x1f&&raw[1]===0x8b?gunzipSync(raw):raw).toString('utf8'));
    const symbol=STRATEGY.etfSymbol;
    const row=rows.find(x=>x.segment==='NSE_EQ'&&String(x.trading_symbol||'').replace(/-EQ$/,'')===symbol);
    if(!row?.instrument_key)throw new Error(`ETF ${symbol} is not in the Upstox NSE instrument master`);
    const instruments={[symbol]:String(row.instrument_key)};
    this.store.update(s=>{s.instruments=instruments;});
    this.store.log(`Strategy ETF: ${symbol} (${row.short_name||row.name||row.instrument_key})`);
    return instruments;
  }
  instruments(){return this.store.get().instruments||{};}
  etfKey(){return this.instruments()[STRATEGY.etfSymbol]||'';}
  async refreshMarketHolidays(){const rows:any[]=await this.upstox.marketHolidays();const holidays=rows.filter(x=>x.holiday_type==='TRADING_HOLIDAY'&&(!x.closed_exchanges||x.closed_exchanges.includes('NSE'))).map(x=>String(x.date));this.store.update(s=>{s.marketHolidays=holidays;});return holidays;}
}
