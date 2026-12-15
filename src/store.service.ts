import { Injectable } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { Subject } from 'rxjs';
import { AppState } from './domain';

@Injectable()
export class StoreService {
  private readonly path = join(process.cwd(), 'data', 'state.json');
  private state: AppState;
  /** Emits after every saved change; the dashboard stream listens to it. */
  readonly changes = new Subject<void>();
  constructor() {
    const setting = process.env.TRADING_MODE === 'LIVE' ? process.env.LIVE_CAPITAL_LIMIT : process.env.PAPER_INITIAL_BALANCE;
    const parsedCapital = Number(setting);
    const capital = Number.isFinite(parsedCapital) && parsedCapital > 0 ? parsedCapital : 10000;
    this.state = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {
      positions: [], orders: [], logs: [],
      portfolio: { cash: capital, peakEquity: capital, previousDayEquity: capital, configuredCapital: capital, disabled: false },
    };
    this.syncConfiguredCapital(capital);
  }
  get(): AppState { return this.state; }
  update(fn: (state: AppState) => void): AppState { fn(this.state); this.save(); return this.state; }
  log(message: string, level='INFO') { this.update(s => { s.logs.unshift({time:new Date().toISOString(),level,message}); s.logs=s.logs.slice(0,500); }); }
  private syncConfiguredCapital(capital:number) {
    const portfolio=this.state.portfolio;
    const previous=portfolio.configuredCapital;
    if(previous === undefined) {
      const hasOpenPositions=this.state.positions.some(position=>position.status==='OPEN');
      if(!hasOpenPositions && this.state.orders.length===0) {
        portfolio.cash=capital;
        portfolio.peakEquity=capital;
        portfolio.previousDayEquity=capital;
      }
      portfolio.configuredCapital=capital;
      this.save();
      return;
    }
    if(previous === capital)return;
    const difference=capital-previous;
    portfolio.cash=Math.max(0,portfolio.cash+difference);
    portfolio.peakEquity=Math.max(0,portfolio.peakEquity+difference);
    portfolio.previousDayEquity=Math.max(0,portfolio.previousDayEquity+difference);
    portfolio.configuredCapital=capital;
    this.save();
  }
  private save() { mkdirSync(dirname(this.path), {recursive:true}); const temp=`${this.path}.tmp`; writeFileSync(temp, JSON.stringify(this.state,null,2)); renameSync(temp,this.path); this.changes.next(); }
}
