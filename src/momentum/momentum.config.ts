/**
 * Nifty 500 Momentum Rotation: configuration. The strategy is PAPER ONLY; there is no setting
 * that makes it send an order.
 *
 * STRATEGY selects what runs: MA_TREND (default, the existing strategy), NIFTY500_MOMENTUM, or
 * both, comma separated.
 *
 * Some names (STOP_LOSS_PERCENT, SLIPPAGE_PERCENT...) are also read by the MA trend strategy. For
 * every setting here MOMENTUM_<NAME> wins over <NAME>; and while both strategies run, the shared
 * name STOP_LOSS_PERCENT belongs to the MA trend strategy only. Charges are always read from
 * MOMENTUM_<NAME>, because the plain names may hold another market's rates (MCX futures).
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
  /** Orders handled within this many minutes of the open fill at the official opening price, later ones at the last price. */
  openFillMinutes: number;
  /** How long to wait for a missing quote before the order is skipped for the day. */
  quoteWaitMinutes: number;
  maxQuoteAgeSeconds: number;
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

const isTrue = (raw?: string) => ['true', '1', 'yes', 'on'].includes((raw || '').trim().toLowerCase());

export function loadMomentumConfig(env: Env = process.env): MomentumConfig {
  const errors: string[] = [], shared = activeStrategies(env).includes(MA_TREND);
  const raw = (name: string, fallBackToPlain = true) => env[`MOMENTUM_${name}`]?.trim() || (fallBackToPlain ? env[name]?.trim() : undefined) || undefined;
  const number = (name: string, fallback: number, min: number, max: number, opts: { integer?: boolean; plain?: boolean } = {}) => {
    const text = raw(name, opts.plain ?? true);
    if (text === undefined) return fallback;
    const value = Number(text);
    if (!Number.isFinite(value) || value < min || value > max || (opts.integer && !Number.isInteger(value))) { errors.push(`${name}=${text} must be ${opts.integer ? 'an integer' : 'a number'} between ${min} and ${max}`); return fallback; }
    return value;
  };
  const integer = (name: string, fallback: number, min: number, max: number) => number(name, fallback, min, max, { integer: true });
  const percent = (name: string, fallback: number, min: number, max: number, plain = true) => number(name, fallback, min, max, { plain }) / 100;
  const bool = (name: string, fallback: boolean) => {
    const text = raw(name)?.toLowerCase();
    if (text === undefined) return fallback;
    if (['true', '1', 'yes', 'on'].includes(text)) return true;
    if (['false', '0', 'no', 'off'].includes(text)) return false;
    errors.push(`${name}=${text} must be true or false`);
    return fallback;
  };
  const time = (name: string, fallback: string) => {
    const text = raw(name, false) ?? fallback;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) { errors.push(`MOMENTUM_${name}=${text} must be HH:MM (IST)`); return fallback; }
    return text;
  };

  // Paper only. Refuse to start in any configuration that asks for real orders.
  if ((env.TRADING_MODE || 'PAPER').trim().toUpperCase() !== 'PAPER') errors.push(`${NIFTY500_MOMENTUM} is paper only: set TRADING_MODE=PAPER (got ${env.TRADING_MODE})`);
  if (isTrue(env.LIVE_TRADING_ENABLED)) errors.push(`${NIFTY500_MOMENTUM} is paper only: set LIVE_TRADING_ENABLED=false`);
  if (number('LEVERAGE', 1, 0, 100) !== 1) errors.push('LEVERAGE must be 1: the strategy uses cash only');

  const monthsText = raw('REBALANCE_MONTHS') ?? '6,12';
  const rebalanceMonths = [...new Set(monthsText.split(',').map(x => Number(x.trim())))].sort((a, b) => a - b);
  if (!rebalanceMonths.length || rebalanceMonths.some(m => !Number.isInteger(m) || m < 1 || m > 12)) errors.push(`REBALANCE_MONTHS=${monthsText} must list months 1-12`);

  const cfg: MomentumConfig = {
    initialCapital: number('INITIAL_CAPITAL', 100000, 1000, 1e10),
    maxStocks: integer('MAX_STOCKS', 10, 1, 100),
    shortPeriod: integer('MOMENTUM_SHORT_PERIOD', 126, 5, 1000),
    longPeriod: integer('MOMENTUM_LONG_PERIOD', 252, 10, 1000),
    volatilityPeriod: integer('VOLATILITY_PERIOD', 252, 20, 1000),
    minVolatilityObservations: integer('MIN_VOLATILITY_OBSERVATIONS', 240, 10, 1000),
    liquidityFilterPct: percent('LIQUIDITY_FILTER_PERCENT', 10, 0, 90),
    liquidityPeriod: integer('LIQUIDITY_PERIOD', 126, 5, 1000),
    liquidityMinObservations: integer('LIQUIDITY_MIN_OBSERVATIONS', 110, 1, 1000),
    rebalanceMonths,
    stopLossEnabled: bool('STOP_LOSS_ENABLED', false),
    stopLossPct: percent('STOP_LOSS_PERCENT', 15, 0.1, 99, !shared),
    trailingStopEnabled: bool('TRAILING_STOP_ENABLED', false),
    trailingStopPct: percent('TRAILING_STOP_PERCENT', 20, 0.1, 99),
    takeProfitEnabled: bool('TAKE_PROFIT_ENABLED', false),
    takeProfitPct: percent('TAKE_PROFIT_PERCENT', 50, 0.1, 10000),
    portfolioProtectionEnabled: bool('PORTFOLIO_PROTECTION_ENABLED', false),
    maxPortfolioDrawdownPct: percent('MAX_PORTFOLIO_DRAWDOWN_PERCENT', 15, 0.1, 99),
    slippagePct: percent('SLIPPAGE_PERCENT', 0.05, 0, 5),
    charges: {
      brokeragePerOrder: number('BROKERAGE_PER_ORDER', 20, 0, 10000, { plain: false }),
      brokerageMaxPct: percent('BROKERAGE_MAX_PERCENT', 2.5, 0, 100, false),
      sttBuyPct: percent('STT_BUY_PERCENT', 0.1, 0, 10, false),
      sttSellPct: percent('STT_SELL_PERCENT', 0.1, 0, 10, false),
      exchangeTxnPct: percent('EXCHANGE_TXN_PERCENT', 0.00297, 0, 10, false),
      sebiFeePct: percent('SEBI_FEE_PERCENT', 0.0001, 0, 10, false),
      stampDutyBuyPct: percent('STAMP_DUTY_BUY_PERCENT', 0.015, 0, 10, false),
      gstPct: percent('GST_PERCENT', 18, 0, 100, false),
      dpChargePerSell: number('DP_CHARGE_PER_SELL', 20, 0, 10000, { plain: false }),
    },
    marketOpen: time('MARKET_OPEN', '09:15'),
    marketClose: time('MARKET_CLOSE', '15:30'),
    tickSeconds: integer('TICK_SECONDS', 15, 5, 300),
    openFillMinutes: integer('OPEN_FILL_MINUTES', 15, 0, 375),
    quoteWaitMinutes: integer('QUOTE_WAIT_MINUTES', 30, 0, 375),
    maxQuoteAgeSeconds: number('QUOTE_MAX_AGE_SECONDS', 900, 5, 21600),
    minCoveragePct: percent('MIN_COVERAGE_PERCENT', 95, 1, 100),
    requestsPerMinute: integer('REQUESTS_PER_MINUTE', 400, 10, 500),
    universeUrls: (raw('UNIVERSE_URLS') ?? 'https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv,https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv').split(',').map(x => x.trim()).filter(Boolean),
    dailyRanking: bool('DAILY_RANKING', true),
  };
  if (cfg.minVolatilityObservations > cfg.volatilityPeriod) errors.push('MIN_VOLATILITY_OBSERVATIONS cannot exceed VOLATILITY_PERIOD');
  if (cfg.liquidityMinObservations > cfg.liquidityPeriod) errors.push('LIQUIDITY_MIN_OBSERVATIONS cannot exceed LIQUIDITY_PERIOD');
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
