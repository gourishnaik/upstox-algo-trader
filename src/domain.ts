import { TradingMode } from './config';

export type { TradingMode } from './config';
export type Side = 'BUY' | 'SELL';

export interface Candle { timestamp: string; open: number; high: number; low: number; close: number; volume: number; }

export type ExitReason = 'STOP_LOSS' | 'BREAKEVEN_STOP' | 'TRAILING_STOP' | 'PROFIT_TARGET' | 'EMA_CROSS_DOWN' | 'MAX_HOLDING_PERIOD' | 'DAILY_LOSS_LIMIT' | 'MONTHLY_DRAWDOWN_LIMIT' | 'BROKER_STOP' | 'MANUAL_EXIT' | 'EMERGENCY_EXIT' | 'BROKER_RECONCILIATION' | 'END_OF_DATA' | 'CONTRACT_ROLL' | 'STRATEGY_OFF';

/**
 * Stop-loss order resting at the broker (Upstox GTT), live mode only. It is a backstop for
 * when the engine cannot watch prices: its trigger sits BROKER_STOP_BUFFER_PERCENT below the
 * engine's own stop, so in normal operation the engine exits first.
 */
export interface BrokerStop {
  gttId?: string;
  triggerPrice: number;
  quantity: number;
  status: 'ACTIVE' | 'CANCELLED' | 'TRIGGERED' | 'FAILED';
  placedAt?: string;
  updatedAt: string;
  lastError?: string;
  /** No new place/modify attempt before this time after a failure. */
  retryAfter?: string;
}

/** Protective levels of an open position. Persisted so a restart resumes with the same stop. */
export interface PositionLevels {
  /** Fixed: STOP_LOSS_PERCENT below the actual average fill price. */
  initialStop: number;
  /** Fixed: PROFIT_TARGET_PERCENT above the actual average fill price; absent when PROFIT_TARGET_ENABLED=false. */
  target?: number;
  /** Highest market price observed since entry (starts at the fill price). */
  highestPrice: number;
  trailingActive: boolean;
  /** The stop in force: max(initialStop, trailing stop). Only ever moves up. */
  effectiveStop: number;
}

export interface Position extends PositionLevels {
  id: string;
  strategy: string;
  symbol: string;
  instrumentKey: string;
  /** MCX: expiry (IST date) of the contract held, so an unrolled position is never carried into expiry. */
  contractExpiry?: string;
  status: 'OPEN' | 'CLOSED';
  quantity: number;
  /** Quantity originally bought; differs from `quantity` after a partial exit. */
  entryQuantity: number;
  entryPrice: number;
  /** IST trading date of the entry, YYYY-MM-DD. */
  entryDate: string;
  entryTime: string;
  signalDate: string;
  entryCharges: number;
  plannedRisk: number;
  /** ATR fraction of the signal the position was bought on (ATR initial stop; trailing fallback). */
  entryAtrPct?: number;
  exitPrice?: number;
  exitDate?: string;
  exitTime?: string;
  exitReason?: ExitReason;
  exitCharges?: number;
  /** Live mode: the protective GTT stop at the broker. */
  brokerStop?: BrokerStop;
  /** Net of all charges. */
  realizedPnl?: number;
  /** Quantity already sold by partial exits, and their proceeds net of charges. */
  soldQuantity?: number;
  soldProceeds?: number;
  lastPrice?: number;
  lastPriceAt?: string;
}

export type OrderStatus = 'PENDING_SUBMIT' | 'OPEN' | 'COMPLETE' | 'PARTIAL' | 'REJECTED' | 'CANCELLED' | 'FAILED' | 'UNKNOWN';

export interface OrderRecord {
  id: string;
  brokerOrderId?: string;
  positionId?: string;
  instrumentKey: string;
  symbol: string;
  side: Side;
  quantity: number;
  /** Reference price when the order was sent (LTP). */
  price: number;
  executedPrice?: number;
  filledQuantity?: number;
  /** Filled quantity already applied to cash and positions. Prevents double booking. */
  bookedQuantity?: number;
  charges?: number;
  slippage?: number;
  status: OrderStatus;
  statusMessage?: string;
  mode: TradingMode;
  tag: string;
  createdAt: string;
  updatedAt?: string;
  reason: string;
}

/** Indicator snapshot of one completed daily candle. */
export interface DailySignal {
  date: string;
  close: number;
  emaFast: number;
  emaSlow: number;
  emaTrend: number;
  indexClose: number;
  indexEmaTrend: number;
  crossUp: boolean;
  crossDown: boolean;
  /** ATR(ATR_PERIOD) as a fraction of the close, and ADX(ADX_PERIOD); NaN before warm-up. */
  atrPct?: number;
  adx?: number;
  /** EMA fast above slow, close above EMA trend, index above its EMA trend. */
  trendValid: boolean;
  entrySignal: boolean;
}

export interface PortfolioState {
  /** Strategy cash, after realised P&L and all charges. */
  cash: number;
  configuredCapital: number;
  realizedPnl: number;
  totalCharges: number;
  peakEquity: number;
  lastEquity?: number;
  /** Equity at the start of the current IST day, for the daily loss limit. */
  dayStartEquity: number;
  equityDate?: string;
  /** Highest equity in the current calendar month, for the monthly drawdown limit. */
  monthPeakEquity: number;
  equityMonth?: string;
  emergencyStop: boolean;
  emergencyReason?: string;
  emergencyAt?: string;
  /** IST date of the last completed exit, for the re-entry cooldown. */
  lastExitDate?: string;
  /** Signal date of the last entry attempt: a signal is used at most once. */
  lastEntrySignalDate?: string;
  consecutiveLosses: number;
}

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'TRADE';
export interface LogEntry { time: string; level: LogLevel; category: string; message: string; mode?: TradingMode; data?: unknown; }

/** Positions, orders and cash of one trading mode. Paper and live books never mix. */
export interface Book {
  positions: Position[];
  orders: OrderRecord[];
  portfolio: PortfolioState;
  /** `${positionId}:${date}` -> exit orders submitted that day. Caps retries of a failing exit. */
  exitAttempts: Record<string, number>;
  /** `${signalDate}` -> entry orders submitted for that signal. */
  entryAttempts: Record<string, number>;
}

export interface QuoteSnapshot {
  price: number;
  prevClose?: number;
  /** Today's opening price, when the broker reports it. */
  open?: number;
  /** Best bid and ask from market depth, when available. */
  bid?: number;
  ask?: number;
  tradeTime?: string;
  fetchedAt: string;
}

/** The futures contract currently traded (MCX). Rolled before expiry. */
export interface ContractInfo { symbol: string; instrumentKey: string; tradingSymbol: string; expiry: string; lotSize: number; }

export interface AppState {
  schemaVersion: 2;
  accessToken?: string;
  tokenIssuedAt?: string;
  oauthState?: string;
  instruments?: Record<string, string>;
  /** MCX mode: the contract in use. */
  contract?: ContractInfo;
  /** Proxy signal source: MCX price / proxy price ratio applied to the proxy history. */
  proxyScale?: number;
  marketHolidays?: string[];
  holidaysUpdatedAt?: string;
  signal?: DailySignal;
  signalUpdatedAt?: string;
  quotes?: Record<string, QuoteSnapshot>;
  books: Partial<Record<TradingMode, Book>>;
  /** Data from the earlier ETF-accumulation version, kept for reference only. */
  legacy?: unknown;
  logs: LogEntry[];
}
