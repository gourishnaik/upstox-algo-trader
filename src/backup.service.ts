import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { istDate } from './core/calendar';
import { StoreService } from './store.service';

const FILES = ['momentum-state.json', 'state.json'], KEEP_DAYS = 90, EVERY_MS = 5 * 60000;

/**
 * Copies the portfolios to <BACKUP_DIR>/<date>/ within five minutes of a change: one folder per
 * day, 90 days kept. The Upstox session is left out of the copies.
 */
@Injectable()
export class BackupService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly seen = new Map<string, number>();
  private last?: string;
  private error?: string;
  constructor(private readonly store: StoreService) {}
  get dir() { return process.env.BACKUP_DIR?.trim() || join(this.store.dataDir, 'backups'); }
  status() { return { last: this.last, error: this.error }; }

  onModuleInit() { this.run(); this.timer = setInterval(() => this.run(), EVERY_MS); }
  onModuleDestroy() { clearInterval(this.timer); this.run(); }

  run(now = new Date()) {
    try {
      const folder = join(this.dir, istDate(now));
      for (const name of FILES) {
        const source = join(this.store.dataDir, name); if (!existsSync(source)) continue;
        const changed = statSync(source).mtimeMs; if (this.seen.get(name) === changed && existsSync(join(folder, name))) continue;
        // Parsing first keeps a damaged file from replacing a good copy.
        const state = JSON.parse(readFileSync(source, 'utf8')); delete state.accessToken; delete state.tokenIssuedAt; delete state.oauthState;
        mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, `${name}.tmp`), JSON.stringify(state)); renameSync(join(folder, `${name}.tmp`), join(folder, name));
        this.seen.set(name, changed); this.last = now.toISOString();
      }
      if (existsSync(this.dir)) for (const old of readdirSync(this.dir).filter(d => /^\d{4}-\d\d-\d\d$/.test(d)).sort().slice(0, -KEEP_DAYS)) rmSync(join(this.dir, old), { recursive: true });
      this.error = undefined;
    } catch (error) {
      const message = (error as Error).message;
      if (this.error !== message) { this.error = message; this.store.log('ERROR', 'backup', `Backup failed: ${message}`); }
    }
  }
}
