import { Injectable } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { AppState } from './domain';

@Injectable()
export class StoreService {
  private readonly path = join(process.cwd(), 'data', 'state.json');
  private state: AppState;
  constructor() {
    const capital = Number(process.env.INITIAL_CAPITAL || 100000);
    this.state = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {
      signals: [], positions: [], orders: [], logs: [],
      portfolio: { cash: capital, peakEquity: capital, previousDayEquity: capital, consecutiveLosses: 0, disabled: false, newTradesToday: 0, cooldowns: {} },
    };
  }
  get(): AppState { return this.state; }
  update(fn: (state: AppState) => void): AppState { fn(this.state); this.save(); return this.state; }
  log(message: string, level='INFO') { this.update(s => { s.logs.unshift({time:new Date().toISOString(),level,message}); s.logs=s.logs.slice(0,500); }); }
  private save() { mkdirSync(dirname(this.path), {recursive:true}); const temp=`${this.path}.tmp`; writeFileSync(temp, JSON.stringify(this.state,null,2)); renameSync(temp,this.path); }
}
