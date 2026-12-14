export type TradingMode = 'PAPER' | 'LIVE';
export type Side = 'BUY' | 'SELL';

export interface Candle { timestamp: string; open: number; high: number; low: number; close: number; volume: number; }
export interface Indicators { ema20: number; ema50: number; ema200: number; previousEma20: number; previousEma50: number; rsi14: number; volumeSma20: number; atr14: number; return20: number; }
export interface Signal { id: string; symbol: string; instrumentKey: string; signalDate: string; signalClose: number; rank: number; status: 'PENDING'|'EXECUTED'|'SKIPPED'|'EXPIRED'; reason?: string; indicators: Indicators; }
export interface Position { id: string; symbol: string; instrumentKey: string; quantity: number; entryPrice: number; entryDate: string; stopLoss: number; target: number; sector: string; status: 'OPEN'|'CLOSED'; exitPrice?: number; exitDate?: string; exitReason?: string; }
export interface OrderRecord { id: string; brokerOrderId?: string; instrumentKey: string; symbol: string; side: Side; quantity: number; price: number; status: string; mode: TradingMode; tag: string; createdAt: string; reason: string; }
export interface PortfolioState { cash: number; peakEquity: number; previousDayEquity: number; consecutiveLosses: number; disabled: boolean; disableReason?: string; newTradesDate?: string; newTradesToday: number; cooldowns: Record<string,string>; }
export interface AppState { accessToken?: string; oauthState?: string; signals: Signal[]; positions: Position[]; orders: OrderRecord[]; portfolio: PortfolioState; logs: {time:string;level:string;message:string}[]; }

export const NIFTY_50 = [
  'ADANIENT','ADANIPORTS','APOLLOHOSP','ASIANPAINT','AXISBANK','BAJAJ-AUTO','BAJFINANCE','BAJAJFINSV','BEL','BHARTIARTL',
  'CIPLA','COALINDIA','DRREDDY','EICHERMOT','ETERNAL','GRASIM','HCLTECH','HDFCBANK','HDFCLIFE','HEROMOTOCO',
  'HINDALCO','HINDUNILVR','ICICIBANK','INDUSINDBK','INFY','ITC','JIOFIN','JSWSTEEL','KOTAKBANK','LT',
  'M&M','MARUTI','NESTLEIND','NTPC','ONGC','POWERGRID','RELIANCE','SBILIFE','SBIN','SHRIRAMFIN',
  'SUNPHARMA','TATACONSUM','TATAMOTORS','TATASTEEL','TCS','TECHM','TITAN','TRENT','ULTRACEMCO','WIPRO'
];
