import { Injectable, OnModuleInit } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { configuredCapital, describeConfig, loadConfig } from './config';
import { istDate } from './core/calendar';
import { BacktestResult, runBacktest } from './backtest/backtest';
import { loadStrategyHistory } from './backtest/strategy-history';
import { MA_TREND, strategyActive } from './momentum/momentum.config';
import { StoreService } from './store.service';

export interface StrategyBacktest {
  /** Config summary, capital and day the result belongs to. A change re-runs the backtest. */
  fingerprint: string;
  generatedAt: string;
  symbol: string;
  summary: string;
  capital: number;
  lotSize: number;
  source: string;
  result: BacktestResult;
}

/**
 * Backtests whatever strategy is configured right now, so the dashboard never shows a report
 * for other settings. Re-runs when the config, capital or trading day changes.
 */
@Injectable()
export class BacktestService implements OnModuleInit {
  private latest?: StrategyBacktest;
  private running?: Promise<StrategyBacktest | undefined>;
  private lastError?: string;

  constructor(private store: StoreService) {}

  private get file() { return join(this.store.dataDir, 'reports', 'strategy-backtest.json'); }

  fingerprint() {
    const cfg = loadConfig();
    return JSON.stringify({ summary: describeConfig(cfg), capital: configuredCapital(), day: istDate() });
  }

  onModuleInit() {
    if (!strategyActive(MA_TREND)) return;
    try { if (existsSync(this.file)) this.latest = JSON.parse(readFileSync(this.file, 'utf8')); } catch { /* re-run below */ }
    void this.ensure();
  }

  /** The result for the current strategy, or the run in progress. */
  status() {
    if (!strategyActive(MA_TREND)) return { current: undefined, running: false, error: 'The MA trend strategy is off' };
    const current = this.latest?.fingerprint === this.fingerprint() ? this.latest : undefined;
    if (!current) void this.ensure();
    return { current, running: !!this.running, error: current ? undefined : this.lastError };
  }

  ensure() {
    if (!strategyActive(MA_TREND)) return Promise.resolve(undefined);
    if (this.latest?.fingerprint === this.fingerprint()) return Promise.resolve(this.latest);
    if (!this.running) this.running = this.run().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async run() {
    const fingerprint = this.fingerprint(), cfg = loadConfig(), capital = configuredCapital(), today = istDate();
    try {
      const history = await loadStrategyHistory(cfg, today);
      const result = runBacktest(history.etf, history.index, cfg, { initialCapital: capital, lotSize: history.lotSize });
      const report: StrategyBacktest = { fingerprint, generatedAt: new Date().toISOString(), symbol: cfg.symbol, summary: describeConfig(cfg), capital, lotSize: history.lotSize, source: history.source, result };
      this.latest = report; this.lastError = undefined;
      mkdirSync(join(this.store.dataDir, 'reports'), { recursive: true });
      writeFileSync(this.file, JSON.stringify(report));
      const m = result.metrics;
      this.store.log('INFO', 'backtest', `Backtest of the current ${cfg.symbol} strategy: ${m.startDate}..${m.endDate}, CAGR ${m.cagrPct.toFixed(2)}%, max DD ${m.maxDrawdownPct.toFixed(2)}%, ${m.trades} trades (buy & hold ${m.benchmark.buyAndHoldCagrPct.toFixed(2)}%)`);
      return report;
    } catch (error) {
      this.lastError = (error as Error).message;
      this.store.log('WARN', 'backtest', `Backtest of the current strategy failed: ${this.lastError}`);
      return undefined;
    }
  }
}
