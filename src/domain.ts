export type TradingMode = 'PAPER' | 'LIVE';
export type Side = 'BUY' | 'SELL';

export interface Candle { timestamp: string; open: number; high: number; low: number; close: number; volume: number; }
export interface Position { id: string; symbol: string; instrumentKey: string; quantity: number; entryPrice: number; entryDate: string; lastBuyDate?: string; entryCharges?: number; totalSlippage?: number; status: 'OPEN'|'CLOSED'; exitDate?: string; exitReason?: string; }
export interface OrderRecord { id: string; brokerOrderId?: string; instrumentKey: string; symbol: string; side: Side; quantity: number; price: number; executedPrice?: number; filledQuantity?: number; charges?: number; slippage?: number; status: string; mode: TradingMode; tag: string; createdAt: string; reason: string; }
export interface PortfolioState { cash: number; peakEquity: number; previousDayEquity: number; lastEquity?: number; configuredCapital?: number; disabled: boolean; disableReason?: string; equityDate?: string; lastBuyDate?: string; }
export interface AppState { accessToken?: string; tokenIssuedAt?: string; oauthState?: string; positions: Position[]; orders: OrderRecord[]; portfolio: PortfolioState; instruments?: Record<string,string>; lastPrices?: Record<string,number>; marketHolidays?: string[]; logs: {time:string;level:string;message:string}[]; }
