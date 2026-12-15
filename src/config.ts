const numberSetting = (name:string, fallback:number) => {
  const raw=process.env[name]?.trim(), value=Number(raw);
  return raw&&Number.isFinite(value)&&value>=0?value:fallback;
};

/**
 * Momentum ETF accumulation.
 *
 * Buys and holds an ETF that tracks the NSE Nifty200 Momentum 30 index. The index provider
 * picks the 30 Nifty 200 stocks with the strongest volatility-adjusted 6- and 12-month returns
 * and rebalances every June and December; the ETF does that rebalancing internally, so this
 * engine only invests idle strategy cash and never sells.
 */
export const STRATEGY = {
  /** NSE trading symbol of the ETF to accumulate. Any Nifty200 Momentum 30 ETF works. */
  get etfSymbol(){return (process.env.ETF_SYMBOL||'MOM30IETF').trim().toUpperCase();},
  /** Share of available cash left unspent so a market order and its charges always fit. */
  get cashBufferPct(){return numberSetting('ETF_CASH_BUFFER_PERCENT',1)/100;},
  /** Estimated charges per order, used for sizing and as the paper-mode charge. */
  get estimatedCostRate(){return numberSetting('TRANSACTION_CHARGE_FALLBACK_PERCENT',0.4)/100;},
  /** IST window for the once-a-day buy. Skips the volatile open, when ETF spreads are widest. */
  get buyWindowStart(){return process.env.ETF_BUY_WINDOW_START||'10:00';},
  get buyWindowEnd(){return process.env.ETF_BUY_WINDOW_END||'11:00';},
} as const;

export const ORDER_TAG_PREFIX='ETF-';
