export type TradingMode = 'PAPER' | 'LIVE';
export type Side = 'BUY' | 'SELL';

export interface Candle { timestamp: string; open: number; high: number; low: number; close: number; volume: number; }
export interface Indicators { ema20: number; ema50: number; ema200: number; previousEma20: number; previousEma50: number; rsi14: number; volumeSma20: number; atr14: number; return20: number; }
export interface Signal { id: string; symbol: string; instrumentKey: string; signalDate: string; signalClose: number; rank: number; status: 'PENDING'|'EXECUTED'|'SKIPPED'|'EXPIRED'; reason?: string; indicators: Indicators; }
export interface Position { id: string; symbol: string; instrumentKey: string; quantity: number; originalQuantity?: number; entryPrice: number; entryReferencePrice?: number; entryDate: string; entryCharges?: number; exitCharges?: number; totalSlippage?: number; grossPnl?: number; netPnl?: number; highestPrice?: number; stopLoss: number; target: number; sector: string; status: 'OPEN'|'CLOSED'; pendingExitReason?: string; pendingExitDate?: string; exitPrice?: number; exitDate?: string; exitReason?: string; }
export interface OrderRecord { id: string; brokerOrderId?: string; instrumentKey: string; symbol: string; side: Side; quantity: number; price: number; executedPrice?: number; filledQuantity?: number; charges?: number; slippage?: number; status: string; mode: TradingMode; tag: string; createdAt: string; reason: string; }
export interface PortfolioState { cash: number; peakEquity: number; previousDayEquity: number; lastEquity?: number; configuredCapital?: number; consecutiveLosses: number; disabled: boolean; disableReason?: string; riskHaltReason?: string; riskHaltDate?: string; equityDate?: string; newTradesDate?: string; newTradesToday: number; cooldowns: Record<string,string>; }
export interface AppState { accessToken?: string; tokenIssuedAt?: string; oauthState?: string; signals: Signal[]; positions: Position[]; orders: OrderRecord[]; portfolio: PortfolioState; instruments?: Record<string,string>; marketHolidays?: string[]; logs: {time:string;level:string;message:string}[]; }

export const NIFTY_50 = [
  'ADANIENT','ADANIPORTS','APOLLOHOSP','ASIANPAINT','AXISBANK','BAJAJ-AUTO','BAJFINANCE','BAJAJFINSV','BEL','BHARTIARTL',
  'CIPLA','COALINDIA','DRREDDY','EICHERMOT','ETERNAL','GRASIM','HCLTECH','HDFCBANK','HDFCLIFE','HEROMOTOCO',
  'HINDALCO','HINDUNILVR','ICICIBANK','INDUSINDBK','INFY','ITC','JIOFIN','JSWSTEEL','KOTAKBANK','LT',
  'M&M','MARUTI','NESTLEIND','NTPC','ONGC','POWERGRID','RELIANCE','SBILIFE','SBIN','SHRIRAMFIN',
  'SUNPHARMA','TATACONSUM','TMPV','TATASTEEL','TCS','TECHM','TITAN','TRENT','ULTRACEMCO','WIPRO'
];

export const SECTORS:Record<string,string>={
  ADANIENT:'Diversified',ADANIPORTS:'Infrastructure',APOLLOHOSP:'Healthcare',ASIANPAINT:'Consumer',AXISBANK:'Financials','BAJAJ-AUTO':'Automobile',BAJFINANCE:'Financials',BAJAJFINSV:'Financials',BEL:'Industrials',BHARTIARTL:'Telecom',
  CIPLA:'Healthcare',COALINDIA:'Energy',DRREDDY:'Healthcare',EICHERMOT:'Automobile',ETERNAL:'Consumer',GRASIM:'Materials',HCLTECH:'Technology',HDFCBANK:'Financials',HDFCLIFE:'Financials',HEROMOTOCO:'Automobile',
  HINDALCO:'Metals',HINDUNILVR:'Consumer',ICICIBANK:'Financials',INDUSINDBK:'Financials',INFY:'Technology',ITC:'Consumer',JIOFIN:'Financials',JSWSTEEL:'Metals',KOTAKBANK:'Financials',LT:'Industrials',
  'M&M':'Automobile',MARUTI:'Automobile',NESTLEIND:'Consumer',NTPC:'Utilities',ONGC:'Energy',POWERGRID:'Utilities',RELIANCE:'Energy',SBILIFE:'Financials',SBIN:'Financials',SHRIRAMFIN:'Financials',
  SUNPHARMA:'Healthcare',TATACONSUM:'Consumer',TMPV:'Automobile',TATASTEEL:'Metals',TCS:'Technology',TECHM:'Technology',TITAN:'Consumer',TRENT:'Consumer',ULTRACEMCO:'Materials',WIPRO:'Technology'
};
