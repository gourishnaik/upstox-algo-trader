import { Controller, Get } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { MomentumEngine } from './engine.service';
import { MomentumStore } from './momentum.store';

/** Read-only dashboard data. There is deliberately no endpoint that trades or changes the portfolio. */
@Controller('api/momentum')
export class MomentumController {
  constructor(private readonly store: MomentumStore, private readonly engine: MomentumEngine) {}

  @Get('status') status() {
    if (!this.store.active) return { active: false, message: 'Set STRATEGY=NIFTY500_MOMENTUM (or MA_TREND,NIFTY500_MOMENTUM for both) and restart to switch this strategy on.' };
    if (!this.store.ready) return { active: false, message: this.store.error };
    return this.engine.status();
  }
  /** Written by `npm run momentum:backtest`. */
  @Get('backtest') backtest() {
    const file = join(this.store.dataDir, 'momentum', 'reports', 'backtest.json');
    return existsSync(file) ? { available: true, ...JSON.parse(readFileSync(file, 'utf8')) } : { available: false };
  }
}
