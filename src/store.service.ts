import { Injectable } from '@nestjs/common';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { Subject } from 'rxjs';
import { configuredCapital, TradingMode } from './config';
import { MA_TREND, strategyActive } from './momentum/momentum.config';
import { AppState, Book, LogEntry, LogLevel, PortfolioState } from './domain';

const LEVEL_RANK: Record<LogLevel, number> = { DEBUG: 10, INFO: 20, TRADE: 25, WARN: 30, ERROR: 40 };
const MAX_STATE_LOGS = 1000;

export const emptyPortfolio = (capital: number): PortfolioState => ({
  cash: capital, configuredCapital: capital, realizedPnl: 0, totalCharges: 0, peakEquity: capital,
  dayStartEquity: capital, monthPeakEquity: capital, emergencyStop: false, consecutiveLosses: 0,
});
export const emptyBook = (capital: number): Book => ({ positions: [], orders: [], portfolio: emptyPortfolio(capital), exitAttempts: {}, entryAttempts: {} });

/**
 * Persistent state in data/state.json, written atomically (temp file + rename) after every
 * change, so a crash or restart resumes with the same positions, orders and stop levels.
 */
@Injectable()
export class StoreService {
  readonly dataDir = process.env.DATA_DIR || join(process.cwd(), 'data');
  private readonly path = join(this.dataDir, 'state.json');
  private state: AppState;
  /** Emits after every saved change; the dashboard stream listens to it. */
  readonly changes = new Subject<void>();
  /** Every log line, whatever LOG_LEVEL is, for the alerts. */
  readonly entries = new Subject<LogEntry>();

  constructor() {
    this.state = this.load();
    // The book belongs to the MA trend strategy: while that is off, its capital setting is not needed and changes nothing.
    if (strategyActive(MA_TREND)) this.syncCapital();
  }

  get(): AppState { return this.state; }
  mode(): TradingMode { return (process.env.TRADING_MODE || '').trim().toUpperCase() === 'LIVE' ? 'LIVE' : 'PAPER'; }

  /** The book of the active trading mode, created on first use. */
  book(mode: TradingMode = this.mode()): Book {
    let book = this.state.books[mode];
    if (!book) { book = emptyBook(strategyActive(MA_TREND) ? configuredCapital() : 0); this.state.books[mode] = book; this.save(); }
    return book;
  }

  update(fn: (state: AppState) => void): AppState { fn(this.state); this.save(); return this.state; }
  updateBook(fn: (book: Book) => void): Book { const book = this.book(); fn(book); this.save(); return book; }

  /**
   * Structured log. Every entry goes to stdout (docker logs) and to data/logs/YYYY-MM-DD.jsonl;
   * INFO and above are also kept in state for the dashboard. LOG_LEVEL sets the minimum level.
   */
  log(level: LogLevel, category: string, message: string, data?: unknown) {
    const minimum = LEVEL_RANK[(process.env.LOG_LEVEL || 'INFO').toUpperCase() as LogLevel] ?? LEVEL_RANK.INFO;
    const entry: LogEntry = { time: new Date().toISOString(), level, category, message, mode: this.mode(), ...(data === undefined ? {} : { data }) };
    // Alerts do not depend on how much is written to the log.
    if (LEVEL_RANK[level] < minimum) { this.entries.next(entry); return; }
    const line = `${entry.time} ${level.padEnd(5)} [${this.mode()}] [${category}] ${message}${data === undefined ? '' : ' ' + JSON.stringify(data)}`;
    (level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log)(line);
    try {
      const dir = join(this.dataDir, 'logs');
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, `${entry.time.slice(0, 10)}.jsonl`), JSON.stringify(entry) + '\n');
    } catch (error) { console.error(`Log file write failed: ${(error as Error).message}`); }
    if (level !== 'DEBUG') this.update(s => { s.logs.unshift(entry); if (s.logs.length > MAX_STATE_LOGS) s.logs.length = MAX_STATE_LOGS; });
    this.entries.next(entry);
  }

  private load(): AppState {
    if (!existsSync(this.path)) return { schemaVersion: 2, books: {}, logs: [] };
    const raw = JSON.parse(readFileSync(this.path, 'utf8'));
    if (raw.schemaVersion === 2) return raw as AppState;
    // Version 1 (ETF accumulation): keep the Upstox session and archive the rest.
    const backup = `${this.path}.v1-backup.json`;
    if (!existsSync(backup)) writeFileSync(backup, JSON.stringify(raw, null, 2));
    const migrated: AppState = {
      schemaVersion: 2, accessToken: raw.accessToken, tokenIssuedAt: raw.tokenIssuedAt, marketHolidays: raw.marketHolidays,
      books: {}, logs: [], legacy: { positions: raw.positions, orders: raw.orders, portfolio: raw.portfolio, migratedAt: new Date().toISOString() },
    };
    const openLegacy = (raw.positions || []).filter((p: any) => p.status === 'OPEN');
    this.state = migrated;
    this.persist();
    console.warn(`State migrated from version 1; backup at ${backup}.${openLegacy.length ? ` ${openLegacy.length} open legacy position(s) are NOT managed by this strategy.` : ''}`);
    return migrated;
  }

  /**
   * Applies a change of PAPER_INITIAL_BALANCE / LIVE_CAPITAL_LIMIT as a deposit or withdrawal:
   * the difference is added to cash and to the equity references, so it is not mistaken for P&L.
   */
  private syncCapital() {
    const capital = configuredCapital();
    const book = this.book();
    const p = book.portfolio, difference = capital - p.configuredCapital;
    if (difference === 0) return;
    p.cash = Math.max(0, p.cash + difference);
    p.peakEquity = Math.max(0, p.peakEquity + difference);
    p.dayStartEquity = Math.max(0, p.dayStartEquity + difference);
    p.monthPeakEquity = Math.max(0, p.monthPeakEquity + difference);
    p.configuredCapital = capital;
    this.save();
    this.log('INFO', 'capital', `Strategy capital changed by ${difference > 0 ? '+' : ''}${difference.toFixed(2)} to ${capital.toFixed(2)}; cash is now ${p.cash.toFixed(2)}`);
  }

  private persist() {
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, JSON.stringify(this.state, null, 2));
    renameSync(temp, this.path);
  }
  private save() { this.persist(); this.changes.next(); }
}
