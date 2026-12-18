import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { join } from 'path';
import { MomentumEngine } from './engine.service';
import { describeMomentumConfig, loadMomentumConfig } from './momentum.config';
import { MomentumStore } from './momentum.store';

const LOCK_FRESH_MS = 90000;

/**
 * Ticks the paper engine every MOMENTUM_TICK_SECONDS while AUTO_START=true. One engine per data
 * directory: a second process waits for the lock, because two writers would overwrite each other.
 */
@Injectable()
export class MomentumScheduler implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private beat?: NodeJS.Timeout;
  private owner = false;
  private warned = false;
  constructor(private readonly store: MomentumStore, private readonly engine: MomentumEngine) {}
  private get path() { return join(this.store.dataDir, 'momentum.lock'); }

  onModuleInit() {
    if (!this.store.active || !this.store.ready) return;
    const cfg = loadMomentumConfig();
    this.store.log('INFO', `Nifty 500 Momentum Rotation: ${describeMomentumConfig(cfg)}`);
    if (process.env.AUTO_START !== 'true') { this.store.log('WARN', 'AUTO_START is not true: the momentum engine is OFF'); return; }
    const run = () => { if (this.lock()) void this.engine.tick(); };
    this.timer = setInterval(run, cfg.tickSeconds * 1000);
    // A ranking can outlast the lock's lifetime, so the heartbeat does not depend on the tick.
    this.beat = setInterval(() => { if (this.owner) this.lock(); }, 30000);
    run();
  }
  onModuleDestroy() {
    clearInterval(this.timer); clearInterval(this.beat);
    try { if (this.owner && JSON.parse(readFileSync(this.path, 'utf8')).pid === process.pid) unlinkSync(this.path); } catch { /* it expires by itself */ }
  }

  private lock() {
    try {
      if (existsSync(this.path)) {
        let held: any = {};
        try { held = JSON.parse(readFileSync(this.path, 'utf8')); } catch { /* damaged lock: take it over */ }
        if (Date.now() - Date.parse(held.heartbeat) < LOCK_FRESH_MS && !(held.pid === process.pid && held.host === hostname())) {
          if (!this.warned) this.store.log('WARN', `Another process (pid ${held.pid} on ${held.host}) runs the momentum engine on this data directory; this one waits`);
          this.warned = true; this.owner = false;
          return false;
        }
      }
      mkdirSync(this.store.dataDir, { recursive: true });
      writeFileSync(this.path, JSON.stringify({ pid: process.pid, host: hostname(), heartbeat: new Date().toISOString() }));
      if (!this.owner) this.store.reload();
      this.warned = false; this.owner = true;
      return true;
    } catch (error) { this.store.log('ERROR', `Engine lock failed: ${(error as Error).message}`); this.owner = false; return false; }
  }
}
