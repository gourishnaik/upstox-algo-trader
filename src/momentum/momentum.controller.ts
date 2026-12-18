import { BadRequestException, Body, Controller, Get, Post } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { AlertService } from '../alert.service';
import { BackupService } from '../backup.service';
import { MomentumEngine } from './engine.service';
import { MomentumStore } from './momentum.store';

/** Dashboard data and the emergency halt. There is deliberately no endpoint that trades or changes the portfolio. */
@Controller('api/momentum')
export class MomentumController {
  constructor(private readonly store: MomentumStore, private readonly engine: MomentumEngine, private readonly alerts: AlertService, private readonly backups: BackupService) {}

  @Get('status') status() {
    if (!this.store.active) return { active: false, message: 'Set STRATEGY=NIFTY500_MOMENTUM (or MA_TREND,NIFTY500_MOMENTUM for both) and restart to switch this strategy on.' };
    if (!this.store.ready) return { active: false, message: this.store.error };
    return { ...this.engine.status(), login: !!process.env.DASHBOARD_PASSWORD?.trim(), alerts: this.alerts.status(), backup: this.backups.status() };
  }
  /** Stops all virtual orders until `resume`. It survives a restart. */
  @Post('controls/halt') halt(@Body() body: { reason?: string }) { this.require(); this.engine.halt(String(body?.reason || 'Stopped from the dashboard').slice(0, 200)); return this.status(); }
  @Post('controls/resume') resume() { this.require(); this.engine.resume(); return this.status(); }
  private require() { if (!this.store.active || !this.store.ready) throw new BadRequestException('The momentum strategy is not running'); }
  /** Written by `npm run momentum:backtest`. */
  @Get('backtest') backtest() {
    const file = join(this.store.dataDir, 'momentum', 'reports', 'backtest.json');
    return existsSync(file) ? { available: true, ...JSON.parse(readFileSync(file, 'utf8')) } : { available: false };
  }
}
