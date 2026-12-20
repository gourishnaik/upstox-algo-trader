/**
 * Nifty 500 Momentum Rotation: configuration. The strategy is PAPER ONLY; there is no setting
 * that makes it send an order.
 *
 * STRATEGY selects what runs: MA_TREND (default, the existing strategy), NIFTY500_MOMENTUM, or
 * both, comma separated.
 *
 * Every setting is read from MOMENTUM_<NAME> and from nowhere else, so no value meant for the MA
 * trend strategy (STOP_LOSS_PERCENT, SLIPPAGE_PERCENT, MCX charges...) can reach this one. A name
 * without the prefix that only this strategy could mean is refused instead of silently ignored.
 * TRADING_MODE, LIVE_TRADING_ENABLED, AUTO_START and EMERGENCY_STOP apply to the whole app.
 */
import { ChargesConfig, ConfigError } from '../config';

export const MA_TREND = 'MA_TREND';
export const NIFTY500_MOMENTUM = 'NIFTY500_MOMENTUM';
type Env = Record<string, string | undefined>;

export interface MomentumConfig {
  initialCapital: number;
  maxStocks: number;
  shortPeriod: number;
  longPeriod: number;
  volatilityPeriod: number;
  minVolatilityObservations: number;
  /** Fraction of the stocks with the lowest average daily turnover that is excluded. */
  liquidityFilterPct: number;
  liquidityPeriod: number;
  liquidityMinObservations: number;
  /** Calendar months (1-12) after whose last session the portfolio is rebalanced. */
  rebalanceMonths: number[];
  stopLossEnabled: boolean;
  stopLossPct: number;
  trailingStopEnabled: boolean;
  trailingStopPct: number;
  takeProfitEnabled: boolean;
  takeProfitPct: number;
  portfolioProtectionEnabled: boolean;
  maxPortfolioDrawdownPct: number;
  slippagePct: number;
  charges: ChargesConfig;
  marketOpen: string;
  marketClose: string;
  tickSeconds: number;
  /** How long to wait for a missing quote before the order is skipped for the day. */
  quoteWaitMinutes: number;
  maxQuoteAgeSeconds: number;
  /** Reject execution when the live bid/ask spread is wider than this fraction. */
  maxBidAskSpreadPct: number;
  /** Share of the universe that must have usable candles before a ranking is accepted. */
  minCoveragePct: number;
  /** Candle requests per minute, kept below the Upstox limit. */
  requestsPerMinute: number;
  universeUrls: string[];
  /** Refresh the ranking after every session for the dashboard. It never trades. */
  dailyRanking: boolean;
}

export function activeStrategies(env: Env = process.env): string[] {
  const raw = (env.STRATEGY || '').trim();
  if (!raw) return [MA_TREND];
  const names = [...new Set(raw.split(',').map(x => x.trim().toUpperCase()).filter(Boolean))];
  const unknown = names.filter(x => ![MA_TREND, NIFTY500_MOMENTUM].includes(x));
  if (unknown.length || !names.length) throw new ConfigError(`STRATEGY=${raw} must list ${MA_TREND} and/or ${NIFTY500_MOMENTUM}`);
  return names;
}
export const strategyActive = (name: string, env: Env = process.env) => activeStrategies(env).includes(name);

/** Names this strategy used to read without the prefix. The MA trend strategy has none of them. */
const UNPREFIXED = ['INITIAL_CAPITAL', 'MAX_STOCKS', 'LEVERAGE', 'VOLATILITY_PERIOD', 'MIN_VOLATILITY_OBSERVATIONS', 'LIQUIDITY_FILTER_PERCENT', 'LIQUIDITY_PERIOD', 'LIQUIDITY_MIN_OBSERVATIONS', 'REBALANCE_MONTHS', 'STOP_LOSS_ENABLED', 'TRAILING_STOP_ENABLED', 'TRAILING_STOP_PERCENT', 'TAKE_PROFIT_ENABLED', 'TAKE_PROFIT_PERCENT', 'PORTFOLIO_PROTECTION_ENABLED', 'MAX_PORTFOLIO_DRAWDOWN_PERCENT'];

const isTrue = (raw?: string) => ['true', '1', 'yes', 'on'].includes((raw || '').trim().toLowerCase());

export function loadMomentumConfig(env: Env = process.env): MomentumConfig {
  const errors: string[] = [];
  const key = (name: string) => `MOMENTUM_${name}`, raw = (name: string) => env[key(name)]?.trim() || undefined;
  for (const name of UNPREFIXED) if (env[name]?.trim() && !raw(name)) errors.push(`${name} is now called ${key(name)}: rename it in .env`);
  const number = (name: string, fallback: number, min: number, max: number, integer = false) => {
    const text = raw(name);
    if (text === undefined) return fallback;
    const value = Number(text);
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) { errors.push(`${key(name)}=${text} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}`); return fallback; }
    return value;
  };
  const integer = (name: string, fallback: number, min: number, max: number) => number(name, fallback, min, max, true);
  const percent = (name: string, fallback: number, min: number, max: number) => number(name, fallback, min, max) / 100;
  const bool = (name: string, fallback: boolean) => {
    const text = raw(name)?.toLowerCase();
    if (text === undefined) return fallback;
    if (['true', '1', 'yes', 'on'].includes(text)) return true;
    if (['false', '0', 'no', 'off'].includes(text)) return false;
    errors.push(`${key(name)}=${text} must be true or false`);
    return fallback;
  };
  const time = (name: string, fallback: string) => {
    const text = raw(name) ?? fallback;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) { errors.push(`MOMENTUM_${name}=${text} must be HH:MM (IST)`); return fallback; }
    return text;
  };

  // Paper only. Refuse to start in any configuration that asks for real orders.
  if ((env.TRADING_MODE || 'PAPER').trim().toUpperCase() !== 'PAPER') errors.push(`${NIFTY500_MOMENTUM} is paper only: set TRADING_MODE=PAPER (got ${env.TRADING_MODE})`);
  if (isTrue(env.LIVE_TRADING_ENABLED)) errors.push(`${NIFTY500_MOMENTUM} is paper only: set LIVE_TRADING_ENABLED=false`);
  if (number('LEVERAGE', 1, 0, 100) !== 1) errors.push('MOMENTUM_LEVERAGE must be 1: the strategy uses cash only');

  const monthsText = raw('REBALANCE_MONTHS') ?? '6,12';
  const rebalanceMonths = [...new Set(monthsText.split(',').map(x => Number(x.trim())))].sort((a, b) => a - b);
  if (!rebalanceMonths.length || rebalanceMonths.some(m => !Number.isInteger(m) || m < 1 || m > 12)) errors.push(`MOMENTUM_REBALANCE_MONTHS=${monthsText} must list months 1-12`);

  const cfg: MomentumConfig = {
    initialCapital: number('INITIAL_CAPITAL', 100000, 1000, 1e10),
    maxStocks: integer('MAX_STOCKS', 10, 1, 100),
    shortPeriod: integer('SHORT_PERIOD', 126, 5, 1000),
    longPeriod: integer('LONG_PERIOD', 252, 10, 1000),
    volatilityPeriod: integer('VOLATILITY_PERIOD', 252, 20, 1000),
    minVolatilityObservations: integer('MIN_VOLATILITY_OBSERVATIONS', 240, 10, 1000),
    liquidityFilterPct: percent('LIQUIDITY_FILTER_PERCENT', 10, 0, 90),
    liquidityPeriod: integer('LIQUIDITY_PERIOD', 126, 5, 1000),
    liquidityMinObservations: integer('LIQUIDITY_MIN_OBSERVATIONS', 110, 1, 1000),
    rebalanceMonths,
    stopLossEnabled: bool('STOP_LOSS_ENABLED', false),
    stopLossPct: percent('STOP_LOSS_PERCENT', 15, 0.1, 99),
    trailingStopEnabled: bool('TRAILING_STOP_ENABLED', false),
    trailingStopPct: percent('TRAILING_STOP_PERCENT', 20, 0.1, 99),
    takeProfitEnabled: bool('TAKE_PROFIT_ENABLED', false),
    takeProfitPct: percent('TAKE_PROFIT_PERCENT', 50, 0.1, 10000),
    portfolioProtectionEnabled: bool('PORTFOLIO_PROTECTION_ENABLED', false),
    maxPortfolioDrawdownPct: percent('MAX_PORTFOLIO_DRAWDOWN_PERCENT', 15, 0.1, 99),
    slippagePct: percent('SLIPPAGE_PERCENT', 0.05, 0, 5),
    charges: {
      brokeragePerOrder: number('BROKERAGE_PER_ORDER', 20, 0, 10000),
      brokerageMaxPct: percent('BROKERAGE_MAX_PERCENT', 2.5, 0, 100),
      sttBuyPct: percent('STT_BUY_PERCENT', 0.1, 0, 10),
      sttSellPct: percent('STT_SELL_PERCENT', 0.1, 0, 10),
      exchangeTxnPct: percent('EXCHANGE_TXN_PERCENT', 0.00297, 0, 10),
      sebiFeePct: percent('SEBI_FEE_PERCENT', 0.0001, 0, 10),
      stampDutyBuyPct: percent('STAMP_DUTY_BUY_PERCENT', 0.015, 0, 10),
      gstPct: percent('GST_PERCENT', 18, 0, 100),
      dpChargePerSell: number('DP_CHARGE_PER_SELL', 20, 0, 10000),
    },
    marketOpen: time('MARKET_OPEN', '09:15'),
    marketClose: time('MARKET_CLOSE', '15:30'),
    tickSeconds: integer('TICK_SECONDS', 15, 5, 300),
    quoteWaitMinutes: integer('QUOTE_WAIT_MINUTES', 30, 0, 375),
    maxQuoteAgeSeconds: number('QUOTE_MAX_AGE_SECONDS', 900, 5, 21600),
    maxBidAskSpreadPct: percent('MAX_BID_ASK_SPREAD_PERCENT', 0.5, 0.01, 10),
    minCoveragePct: percent('MIN_COVERAGE_PERCENT', 95, 1, 100),
    requestsPerMinute: integer('REQUESTS_PER_MINUTE', 400, 10, 500),
    universeUrls: (raw('UNIVERSE_URLS') ?? 'https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv,https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv').split(',').map(x => x.trim()).filter(Boolean),
    dailyRanking: bool('DAILY_RANKING', true),
  };
  if (cfg.minVolatilityObservations > cfg.volatilityPeriod) errors.push('MOMENTUM_MIN_VOLATILITY_OBSERVATIONS cannot exceed VOLATILITY_PERIOD');
  if (cfg.liquidityMinObservations > cfg.liquidityPeriod) errors.push('MOMENTUM_LIQUIDITY_MIN_OBSERVATIONS cannot exceed LIQUIDITY_PERIOD');
  if (errors.length) throw new ConfigError(`Invalid ${NIFTY500_MOMENTUM} configuration:\n - ${errors.join('\n - ')}`);
  return cfg;
}

export function describeMomentumConfig(c: MomentumConfig) {
  const pct = (x: number) => `${+(x * 100).toFixed(4)}%`, flag = (on: boolean, text: string) => (on ? text : 'off');
  return [
    'PAPER ONLY', `capital=${c.initialCapital}`, `top ${c.maxStocks}`, `momentum ${c.shortPeriod}/${c.longPeriod} sessions over ${c.volatilityPeriod}-session volatility`,
    `liquidity: drop lowest ${pct(c.liquidityFilterPct)}`, `rebalance after the last session of months ${c.rebalanceMonths.join(',')}`,
    `stop=${flag(c.stopLossEnabled, pct(c.stopLossPct))}`, `trailing=${flag(c.trailingStopEnabled, pct(c.trailingStopPct))}`, `target=${flag(c.takeProfitEnabled, pct(c.takeProfitPct))}`,
    `portfolio protection=${flag(c.portfolioProtectionEnabled, pct(c.maxPortfolioDrawdownPct))}`, `slippage=${pct(c.slippagePct)}`,
  ].join(' | ');
}
