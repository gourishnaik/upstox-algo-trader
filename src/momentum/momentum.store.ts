import { Injectable } from '@nestjs/common';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { StoreService } from '../store.service';
import { Decision, Ledger, newLedger, PendingPurchase, Selected } from './core/portfolio';
import { Ranking } from './core/ranking';
import { loadMomentumConfig, NIFTY500_MOMENTUM, strategyActive } from './momentum.config';

/** A ranking turned into orders for the next session. Executed at most once. */
export interface Plan {
  id: string; kind: 'INITIAL' | 'REBALANCE';
  /** Scheduled signal date; `signalDate` is the session actually ranked, earlier only if the market was unexpectedly closed. */
  due: string; signalDate: string; createdAt: string; status: 'PENDING' | 'EXECUTED'; executedAt?: string; executionDate?: string;
  selected: Selected[];
  /** For each holding at the time of the ranking: its place, or why it is not ranked. */
  places: Record<string, string>;
}
export interface StoredRanking extends Ranking { createdAt: string; warnings: Record<string, string>; }
export interface EquityPoint { date: string; equity: number; cash: number; drawdownPct: number; }
/** Official prices as they were published, to notice when a split or bonus rewrites history. */
export interface PriceReference { date: string; open?: number; close?: number; }
export interface MomentumState {
  schemaVersion: 2; createdAt: string; ledger: Ledger;
  plan?: Plan; executed: string[];
  /** Scheduled date of the last executed plan; undefined until the initial deployment. */
  lastSignal?: string; lastTradeDate?: string;
  /** Session for which the virtual orders were ready, with a login, before the open. Only then do they fill at the opening price. */
  armed?: string;
  /** Set by the operator or after an accounting fault: no virtual order is executed until it is cleared. */
  halt?: { since: string; reason: string };
  /** First attempt to trade on `date`: decides how long to wait for quotes and whether the opening price applies. */
  attempt?: { date: string; at: string };
  /** Purchases skipped for a temporary quote, circuit or cash issue; retried on later sessions. */
  pendingBuys: PendingPurchase[];
  ranking?: StoredRanking; decisions: Decision[]; equity: EquityPoint[]; peakEquity: number;
  instruments: Record<string, string>; names: Record<string, string>; references: Record<string, PriceReference[]>;
  /** Holdings with an unexplained price jump, and for how many sessions it has been doubted. */
  gaps: Record<string, number>;
  corporateActions: { date: string; symbol: string; text: string }[];
  holidays: string[]; holidaysAt?: string;
}

export const emptyMomentumState = (capital: number, now = new Date()): MomentumState => ({
  schemaVersion: 2, createdAt: now.toISOString(), ledger: newLedger(capital), executed: [], decisions: [], pendingBuys: [], equity: [], peakEquity: capital,
  instruments: {}, names: {}, references: {}, gaps: {}, corporateActions: [], holidays: [],
});

/**
 * The momentum portfolio in data/momentum-state.json, apart from the MA trend book: its own cash,
 * holdings and history. Changes are made on a copy and become visible only once they are on disk,
 * so a crash or a full disk leaves the previous state intact in memory and on disk.
 */
@Injectable()
export class MomentumStore {
  readonly active = strategyActive(NIFTY500_MOMENTUM);
  readonly dataDir: string;
  /** Set when the state file cannot be read. The engine then stays off instead of starting afresh. */
  readonly error?: string;
  private state?: MomentumState;

  constructor(private readonly main: StoreService) {
    this.dataDir = main.dataDir;
    if (!this.active) return;
    const capital = loadMomentumConfig().initialCapital;
    try { this.state = this.load(capital); }
    catch (error) { this.error = `Cannot read ${this.path}: ${(error as Error).message}. Restore or remove the file; the strategy is off until then`; this.log('ERROR', this.error); return; }
    const started = this.state.ledger.initialCapital;
    if (started !== capital) this.log('WARN', `INITIAL_CAPITAL is ${capital}, but this portfolio was started with ${started}. The running portfolio is kept; remove ${this.path} to start again`);
  }

  private get path() { return join(this.dataDir, 'momentum-state.json'); }
  get ready() { return !!this.state; }
  get(): Readonly<MomentumState> { if (!this.state) throw new Error(this.error || `${NIFTY500_MOMENTUM} is not active`); return this.state; }

  /** Applies `change` to a copy, writes it, then makes it current. Nothing changes if either step fails. */
  transaction<T>(change: (state: MomentumState) => T): T {
    const next = structuredClone(this.get()) as MomentumState, result = change(next);
    this.persist(next); this.state = next;
    return result;
  }
  /** Another process may have written the file while this one was waiting for the lock. */
  reload() { if (this.state) this.state = this.load(this.state.ledger.initialCapital); }
  log(level: 'INFO' | 'TRADE' | 'WARN' | 'ERROR', message: string, category = 'momentum') { this.main.log(level, category, message); }

  private load(capital: number): MomentumState {
    if (!existsSync(this.path)) return emptyMomentumState(capital);
    const raw = JSON.parse(readFileSync(this.path, 'utf8'));
    // Version 1 ranked without demergers and rights: rank again, keep the portfolio exactly as it is.
    if (raw.schemaVersion === 1) { raw.schemaVersion = 2; delete raw.ranking; if (raw.plan?.status === 'PENDING') delete raw.plan; }
    if (raw.schemaVersion !== 2 || !raw.ledger || !Array.isArray(raw.ledger.holdings) || !Number.isFinite(raw.ledger.cash)) throw new Error('not a momentum state file');
    if (!Array.isArray(raw.pendingBuys)) raw.pendingBuys = [];
    return raw;
  }
  private persist(state: MomentumState) {
    mkdirSync(this.dataDir, { recursive: true });
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, JSON.stringify(state));
    if (existsSync(this.path)) copyFileSync(this.path, `${this.path}.bak`);
    renameSync(temp, this.path);
  }
}
