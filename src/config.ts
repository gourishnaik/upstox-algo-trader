/**
 * Conservative moving-average trend-following strategy: configuration.
 *
 * Every trading parameter comes from an environment variable. The values below are only
 * defaults; `loadConfig()` reads the environment on every call, so a restarted process (or a
 * backtest run with different variables) picks up new values without code changes.
 */
export type TradingMode = 'PAPER' | 'LIVE';
export const LIVE_CONFIRMATION_PHRASE = 'I_UNDERSTAND_LIVE_ORDERS';
/** Prefix of every broker order tag this strategy places; used to recognise its own orders. */
export const ORDER_TAG_PREFIX = 'MAT-';
export const STRATEGY_ID = 'MA_TREND';

export interface ChargesConfig {
  brokeragePerOrder: number;
  brokerageMaxPct: number;
  sttBuyPct: number;
  sttSellPct: number;
  exchangeTxnPct: number;
  sebiFeePct: number;
  stampDutyBuyPct: number;
  gstPct: number;
  dpChargePerSell: number;
}

export interface StrategyConfig {
  mode: TradingMode;
  liveConfirmed: boolean;
  symbol: string;
  /** NSE: ETF in the cash segment. MCX: nearest futures contract of `symbol`, rolled before expiry. */
  exchange: 'NSE' | 'MCX';
  /** MCX: roll to the next contract this many calendar days before expiry. */
  rollDaysBeforeExpiry: number;
  indexInstrumentKey: string;
  /** NIFTY_INSTRUMENT_KEY=SELF: no separate index; the traded instrument is its own trend filter. */
  indexSelf: boolean;
  /** BROKER: daily candles of the traded instrument. PROXY: PROXY_SYMBOL x PROXY_FX_SYMBOL / PROXY_UNIT_DIVISOR from Yahoo, scaled to the broker price. */
  signalSource: 'BROKER' | 'PROXY';
  proxySymbol: string;
  proxyFxSymbol: string;
  proxyUnitDivisor: number;
  /** CROSSOVER: buy only after the EMA cross day. TREND: buy on any session the full trend condition holds. */
  entryMode: 'CROSSOVER' | 'TREND';
  emaFast: number;
  emaSlow: number;
  emaTrend: number;
  historicalCandles: number;
  /** Fractions, e.g. 0.02 for 2 %. */
  stopLossPct: number;
  profitTargetEnabled: boolean;
  profitTargetPct: number;
  trailingEnabled: boolean;
  trailingActivationPct: number;
  trailingDistancePct: number;
  /** Once the high reaches entry x (1 + this), the stop is raised to the entry price. 0 = off. */
  breakevenActivationPct: number;
  /** Buy only when ADX(adxPeriod) of the signal candle is at least this. 0 = off. */
  adxMin: number;
  adxPeriod: number;
  /** Wilder ATR period for the ATR stops. */
  atrPeriod: number;
  /** Initial stop = this many ATRs below the fill (ATR as a fraction of the signal close). 0 = use stopLossPct. */
  atrStopMultiplier: number;
  /** Trailing stop = this many ATRs below the high, ATR from the latest completed candle. 0 = use trailingDistancePct. */
  atrTrailingMultiplier: number;
  /** No buy when today's open differs from the previous close by more than this. 0 = off. */
  maxEntryGapPct: number;
  /** No buy when the best bid/ask spread exceeds this fraction of the mid price. 0 = off. Live/paper only. */
  maxBidAskSpreadPct: number;
  maxHoldingDays: number;
  reentryCooldownDays: number;
  maxAllocationPct: number;
  maxRiskPerTradePct: number;
  riskIncludesCosts: boolean;
  cashBufferPct: number;
  maxDailyLossPct: number;
  maxMonthlyDrawdownPct: number;
  /** Also sell the open position when the daily loss limit is reached (otherwise it only blocks buys). */
  exitOnDailyLossLimit: boolean;
  /** Also sell the open position when the monthly drawdown limit is reached. */
  exitOnMonthlyDrawdownLimit: boolean;
  emergencyStop: boolean;
  /** Live: keep a GTT stop-loss at the broker as a backstop for outages. */
  brokerStopEnabled: boolean;
  /** How far below the engine's stop the broker stop triggers, so the engine normally acts first. */
  brokerStopBufferPct: number;
  /** The broker stop is raised only when the trailing stop has risen at least this much. */
  brokerStopMinStepPct: number;
  /** Trigger prices are rounded down to this price step. */
  brokerStopTick: number;
  /** Alert when no usable price has been seen for this long while holding a position. */
  dataOutageAlertSeconds: number;
  buyWindowStart: string;
  buyWindowEnd: string;
  indicatorExitTime: string;
  marketOpen: string;
  marketClose: string;
  monitorIntervalSeconds: number;
  maxQuoteAgeSeconds: number;
  orderFillTimeoutSeconds: number;
  maxExitAttemptsPerDay: number;
  slippagePct: number;
  /** Max gap between the ETF's and Nifty's move from the previous close before a price counts as a bad tick. */
  maxTrackingDeviationPct: number;
  /** Consecutive suspect quotes after which the price is accepted as real. */
  priceSanityConfirmations: number;
  charges: ChargesConfig;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

class Reader {
  readonly errors: string[] = [];
  constructor(private env: Env) {}
  raw(name: string) { const value = this.env[name]?.trim(); return value ? value : undefined; }
  number(name: string, fallback: number, { min = 0, max = Number.POSITIVE_INFINITY, integer = false } = {}) {
    const raw = this.raw(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      this.errors.push(`${name}=${raw} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}`);
      return fallback;
    }
    return value;
  }
  /** Reads a percentage such as `2` and returns the fraction 0.02. */
  percent(name: string, fallback: number, opts: { min?: number; max?: number } = {}) {
    return this.number(name, fallback, { min: opts.min ?? 0, max: opts.max ?? 100 }) / 100;
  }
  bool(name: string, fallback: boolean) {
    const raw = this.raw(name)?.toLowerCase();
    if (raw === undefined) return fallback;
    if (['true', '1', 'yes', 'on'].includes(raw)) return true;
    if (['false', '0', 'no', 'off'].includes(raw)) return false;
    this.errors.push(`${name}=${raw} must be true or false`);
    return fallback;
  }
  time(name: string, fallback: string) {
    const raw = this.raw(name) ?? fallback;
    const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) { this.errors.push(`${name}=${raw} must be HH:MM (IST)`); return fallback; }
    return `${match[1].padStart(2, '0')}:${match[2]}`;
  }
  string(name: string, fallback: string) { return this.raw(name) ?? fallback; }
}

export function loadConfig(env: Env = process.env): StrategyConfig {
  const r = new Reader(env);
  const entryRaw = r.string('ENTRY_MODE', 'CROSSOVER').toUpperCase();
  if (!['CROSSOVER', 'TREND'].includes(entryRaw)) r.errors.push(`ENTRY_MODE=${entryRaw} must be CROSSOVER or TREND`);
  const mode: TradingMode = r.string('TRADING_MODE', 'PAPER').toUpperCase() === 'LIVE' ? 'LIVE' : 'PAPER';
  const cfg: StrategyConfig = {
    mode,
    liveConfirmed: r.raw('LIVE_TRADING_CONFIRMATION') === LIVE_CONFIRMATION_PHRASE,
    symbol: r.string('ETF_SYMBOL', 'NIFTYBEES').toUpperCase(),
    exchange: r.string('EXCHANGE', 'NSE').toUpperCase() === 'MCX' ? 'MCX' : 'NSE',
    rollDaysBeforeExpiry: r.number('ROLL_DAYS_BEFORE_EXPIRY', 3, { min: 0, max: 30, integer: true }),
    indexInstrumentKey: r.string('NIFTY_INSTRUMENT_KEY', 'NSE_INDEX|Nifty 50'),
    indexSelf: r.string('NIFTY_INSTRUMENT_KEY', '').toUpperCase() === 'SELF',
    signalSource: r.string('SIGNAL_SOURCE', 'BROKER').toUpperCase() === 'PROXY' ? 'PROXY' : 'BROKER',
    proxySymbol: r.string('PROXY_SYMBOL', 'GC=F'),
    proxyFxSymbol: r.string('PROXY_FX_SYMBOL', 'USDINR=X'),
    proxyUnitDivisor: r.number('PROXY_UNIT_DIVISOR', 31.1034768, { min: 0.000001 }),
    entryMode: r.string('ENTRY_MODE', 'CROSSOVER').toUpperCase() === 'TREND' ? 'TREND' : 'CROSSOVER',
    emaFast: r.number('EMA_FAST', 20, { min: 2, max: 500, integer: true }),
    emaSlow: r.number('EMA_SLOW', 50, { min: 3, max: 500, integer: true }),
    emaTrend: r.number('EMA_TREND', 200, { min: 5, max: 1000, integer: true }),
    historicalCandles: r.number('HISTORICAL_CANDLES', 400, { min: 50, max: 5000, integer: true }),
    stopLossPct: r.percent('STOP_LOSS_PERCENT', 2, { min: 0.1, max: 50 }),
    profitTargetEnabled: r.bool('PROFIT_TARGET_ENABLED', true),
    profitTargetPct: r.percent('PROFIT_TARGET_PERCENT', 4, { min: 0.1, max: 500 }),
    trailingEnabled: r.bool('TRAILING_SL_ENABLED', true),
    trailingActivationPct: r.percent('TRAILING_ACTIVATION_PERCENT', 2, { min: 0, max: 500 }),
    trailingDistancePct: r.percent('TRAILING_SL_PERCENT', 1.5, { min: 0.1, max: 50 }),
    breakevenActivationPct: r.percent('BREAKEVEN_ACTIVATION_PERCENT', 0, { min: 0, max: 500 }),
    adxMin: r.number('ADX_MIN', 0, { min: 0, max: 100 }),
    adxPeriod: r.number('ADX_PERIOD', 14, { min: 2, max: 100, integer: true }),
    atrPeriod: r.number('ATR_PERIOD', 14, { min: 2, max: 100, integer: true }),
    atrStopMultiplier: r.number('ATR_STOP_MULTIPLIER', 0, { min: 0, max: 50 }),
    atrTrailingMultiplier: r.number('ATR_TRAILING_MULTIPLIER', 0, { min: 0, max: 50 }),
    maxEntryGapPct: r.percent('MAX_ENTRY_GAP_PERCENT', 0, { min: 0, max: 50 }),
    maxBidAskSpreadPct: r.percent('MAX_BID_ASK_SPREAD_PERCENT', 0, { min: 0, max: 20 }),
    maxHoldingDays: r.number('MAX_HOLDING_DAYS', 30, { min: 1, max: 3650, integer: true }),
    reentryCooldownDays: r.number('REENTRY_COOLDOWN_DAYS', 3, { min: 0, max: 365, integer: true }),
    maxAllocationPct: r.percent('MAX_POSITION_ALLOCATION_PERCENT', 25, { min: 0.1, max: 100 }),
    maxRiskPerTradePct: r.percent('MAX_RISK_PER_TRADE_PERCENT', 0.5, { min: 0.01, max: 10 }),
    riskIncludesCosts: r.bool('RISK_INCLUDES_COSTS', false),
    cashBufferPct: r.percent('CASH_BUFFER_PERCENT', 1, { max: 50 }),
    maxDailyLossPct: r.percent('MAX_DAILY_LOSS_PERCENT', 1, { min: 0.01 }),
    maxMonthlyDrawdownPct: r.percent('MAX_MONTHLY_DRAWDOWN_PERCENT', 3, { min: 0.01 }),
    exitOnDailyLossLimit: r.bool('EXIT_ON_DAILY_LOSS_LIMIT', false),
    exitOnMonthlyDrawdownLimit: r.bool('EXIT_ON_MONTHLY_DRAWDOWN_LIMIT', false),
    emergencyStop: r.bool('EMERGENCY_STOP', false),
    brokerStopEnabled: r.bool('BROKER_STOP_ENABLED', true),
    brokerStopBufferPct: r.percent('BROKER_STOP_BUFFER_PERCENT', 0.5, { max: 20 }),
    brokerStopMinStepPct: r.percent('BROKER_STOP_MIN_STEP_PERCENT', 0.5, { max: 20 }),
    brokerStopTick: r.number('BROKER_STOP_TICK', 0.05, { min: 0.01, max: 10 }),
    dataOutageAlertSeconds: r.number('DATA_OUTAGE_ALERT_SECONDS', 60, { min: 10, max: 3600, integer: true }),
    buyWindowStart: r.time('BUY_WINDOW_START', '09:30'),
    buyWindowEnd: r.time('BUY_WINDOW_END', '11:00'),
    indicatorExitTime: r.time('INDICATOR_EXIT_TIME', '09:20'),
    marketOpen: r.time('MARKET_OPEN', '09:15'),
    marketClose: r.time('MARKET_CLOSE', '15:30'),
    monitorIntervalSeconds: r.number('MONITOR_INTERVAL_SECONDS', 10, { min: 2, max: 300, integer: true }),
    maxQuoteAgeSeconds: r.number('MAX_QUOTE_AGE_SECONDS', 120, { min: 5, max: 3600 }),
    orderFillTimeoutSeconds: r.number('ORDER_FILL_TIMEOUT_SECONDS', 15, { min: 2, max: 300 }),
    maxExitAttemptsPerDay: r.number('MAX_EXIT_ATTEMPTS_PER_DAY', 5, { min: 1, max: 100, integer: true }),
    slippagePct: r.percent('SLIPPAGE_PERCENT', 0.05, { max: 5 }),
    maxTrackingDeviationPct: r.percent('MAX_TRACKING_DEVIATION_PERCENT', 2, { min: 0.1, max: 100 }),
    priceSanityConfirmations: r.number('PRICE_SANITY_CONFIRMATIONS', 3, { min: 1, max: 100, integer: true }),
    charges: {
      brokeragePerOrder: r.number('BROKERAGE_PER_ORDER', 20),
      brokerageMaxPct: r.percent('BROKERAGE_MAX_PERCENT', 2.5),
      sttBuyPct: r.percent('STT_BUY_PERCENT', 0),
      sttSellPct: r.percent('STT_SELL_PERCENT', 0.001),
      exchangeTxnPct: r.percent('EXCHANGE_TXN_PERCENT', 0.00297),
      sebiFeePct: r.percent('SEBI_FEE_PERCENT', 0.0001),
      stampDutyBuyPct: r.percent('STAMP_DUTY_BUY_PERCENT', 0.015),
      gstPct: r.percent('GST_PERCENT', 18),
      dpChargePerSell: r.number('DP_CHARGE_PER_SELL', 20),
    },
  };
  if (!(cfg.emaFast < cfg.emaSlow && cfg.emaSlow < cfg.emaTrend)) r.errors.push(`EMA periods must satisfy EMA_FAST < EMA_SLOW < EMA_TREND (got ${cfg.emaFast}/${cfg.emaSlow}/${cfg.emaTrend})`);
  if (cfg.historicalCandles < cfg.emaTrend * 1.5) r.errors.push(`HISTORICAL_CANDLES=${cfg.historicalCandles} is too short to warm up EMA_TREND=${cfg.emaTrend}; use at least ${Math.ceil(cfg.emaTrend * 1.5)}`);
  if (cfg.buyWindowStart >= cfg.buyWindowEnd) r.errors.push(`BUY_WINDOW_START must be before BUY_WINDOW_END`);
  if (cfg.buyWindowStart < cfg.marketOpen || cfg.buyWindowEnd > cfg.marketClose) r.errors.push(`The buy window must lie inside market hours ${cfg.marketOpen}-${cfg.marketClose}`);
  if (!['NSE', 'MCX'].includes(r.string('EXCHANGE', 'NSE').toUpperCase())) r.errors.push('EXCHANGE must be NSE or MCX');
  if (cfg.exchange === 'MCX' && cfg.mode === 'LIVE') r.errors.push('EXCHANGE=MCX supports paper trading only: live MCX futures orders (lots, margin, rollover) are not implemented');
  if (r.errors.length) throw new ConfigError(`Invalid strategy configuration:\n - ${r.errors.join('\n - ')}`);
  return cfg;
}

/** Strategy capital from the environment: LIVE_CAPITAL_LIMIT in live mode, PAPER_INITIAL_BALANCE otherwise. */
export function configuredCapital(env: Env = process.env) {
  const live = (env.TRADING_MODE || '').trim().toUpperCase() === 'LIVE';
  const name = live ? 'LIVE_CAPITAL_LIMIT' : 'PAPER_INITIAL_BALANCE';
  const value = Number(env[name]);
  if (!Number.isFinite(value) || value <= 0) throw new ConfigError(`${name} must be a positive number of rupees`);
  return value;
}

/** One-line summary of the active parameters, logged at start-up so every run is traceable. */
export function describeConfig(c: StrategyConfig) {
  const pct = (x: number) => `${+(x * 100).toFixed(4)}%`;
  return [
    `mode=${c.mode}${c.mode === 'LIVE' ? (c.liveConfirmed ? ' (confirmed)' : ' (LOCKED: confirmation missing)') : ''}`,
    `symbol=${c.symbol} (${c.exchange === 'MCX' ? `MCX futures, roll ${c.rollDaysBeforeExpiry}d before expiry` : 'NSE'}) index=${c.indexSelf ? 'self' : c.indexInstrumentKey}`,
    `signals=${c.signalSource === 'PROXY' ? `proxy ${c.proxySymbol} x ${c.proxyFxSymbol} / ${c.proxyUnitDivisor}` : 'broker candles'}`,
    `entry=${c.entryMode} EMA ${c.emaFast}/${c.emaSlow}/${c.emaTrend}`,
    `SL=${pct(c.stopLossPct)} target=${c.profitTargetEnabled ? pct(c.profitTargetPct) : 'off'}`,
    `breakeven=${c.breakevenActivationPct > 0 ? `at +${pct(c.breakevenActivationPct)}` : 'off'} maxGap=${c.maxEntryGapPct > 0 ? pct(c.maxEntryGapPct) : 'off'} maxSpread=${c.maxBidAskSpreadPct > 0 ? pct(c.maxBidAskSpreadPct) : 'off'}`,
    `trailing=${c.trailingEnabled ? `on at +${pct(c.trailingActivationPct)}, ${c.atrTrailingMultiplier > 0 ? `${c.atrTrailingMultiplier} x ATR${c.atrPeriod}` : pct(c.trailingDistancePct)} below high` : 'off'}`,
    ...(c.adxMin > 0 ? [`adx>=${c.adxMin} (ADX${c.adxPeriod})`] : []),
    ...(c.atrStopMultiplier > 0 ? [`initialSL=${c.atrStopMultiplier} x ATR${c.atrPeriod}`] : []),
    `maxHold=${c.maxHoldingDays}d cooldown=${c.reentryCooldownDays}d`,
    `alloc<=${pct(c.maxAllocationPct)} risk<=${pct(c.maxRiskPerTradePct)}`,
    `dailyLoss<=${pct(c.maxDailyLossPct)}${c.exitOnDailyLossLimit ? ' (exits)' : ''} monthlyDD<=${pct(c.maxMonthlyDrawdownPct)}${c.exitOnMonthlyDrawdownLimit ? ' (exits)' : ''}`,
    `brokerStop=${c.mode !== 'LIVE' ? 'n/a (paper)' : c.brokerStopEnabled ? `GTT ${pct(c.brokerStopBufferPct)} below engine stop` : 'OFF'}`,
    `buyWindow=${c.buyWindowStart}-${c.buyWindowEnd} IST`,
    `slippage=${pct(c.slippagePct)}`,
  ].join(' | ');
}
