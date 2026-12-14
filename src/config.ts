const numberSetting = (name:string, fallback:number) => {
  const value=Number(process.env[name]);
  return Number.isFinite(value)&&value>0?value:fallback;
};

export const STRATEGY = {
  get maxPositions(){return Math.floor(numberSetting('MAX_OPEN_POSITIONS',5));},
  maxExposurePct: 1,
  get targetPct(){return numberSetting('PROFIT_TARGET_PERCENT',3)/100;},
  get stopPct(){return numberSetting('STOP_LOSS_PERCENT',1.5)/100;},
  get maxHoldingTradingDays(){return Math.floor(numberSetting('MAX_HOLDING_DAYS',30));},
  get maxRiskPct(){return numberSetting('MAX_RISK_PER_TRADE_PERCENT',0.5)/100;},
  get dailyLossLimit(){return numberSetting('MAX_DAILY_LOSS_PERCENT',1)/100;},
  get maxDrawdown(){return numberSetting('MAX_DRAWDOWN_PERCENT',5)/100;},
  get maxConsecutiveLosses(){return Math.floor(numberSetting('MAX_CONSECUTIVE_LOSSES',5));},
  get maxNewTradesPerDay(){return Math.floor(numberSetting('MAX_NEW_TRADES_PER_DAY',2));},
  get maxStocksPerSector(){return Math.floor(numberSetting('MAX_STOCKS_PER_SECTOR',2));},
  get reentryCooldownDays(){return Math.floor(numberSetting('COOLDOWN_DAYS',5));},
  get maxEntryGap(){return numberSetting('MAX_ENTRY_GAP_PERCENT',1)/100;},
  estimatedCostRate: 0.004,
  get minCandles(){return Math.floor(numberSetting('HISTORICAL_CANDLES',400));},
  get emaFast(){return Math.floor(numberSetting('EMA_FAST',20));},
  get emaSlow(){return Math.floor(numberSetting('EMA_SLOW',50));},
  get emaTrend(){return Math.floor(numberSetting('EMA_TREND',200));},
  get rsiPeriod(){return Math.floor(numberSetting('RSI_PERIOD',14));},
  get rsiMin(){return numberSetting('RSI_MIN',50);},
  get rsiMax(){return numberSetting('RSI_MAX',65);},
  get atrPeriod(){return Math.floor(numberSetting('ATR_PERIOD',14));},
  get maxAtrPct(){return numberSetting('MAX_ATR_PERCENT',3)/100;},
  get volumePeriod(){return Math.floor(numberSetting('VOLUME_PERIOD',20));},
  get volumeMultiplier(){return numberSetting('VOLUME_MULTIPLIER',1.2);},
  get returnLookback(){return Math.floor(numberSetting('RETURN_LOOKBACK_DAYS',20));},
} as const;

export const trailingStopLevels=()=>[
  {trigger:numberSetting('TSL_TRIGGER_1_PERCENT',1)/100,stop:Number(process.env.TSL_STOP_1_PERCENT??-0.5)/100},
  {trigger:numberSetting('TSL_TRIGGER_2_PERCENT',1.5)/100,stop:Number(process.env.TSL_STOP_2_PERCENT??0)/100},
  {trigger:numberSetting('TSL_TRIGGER_3_PERCENT',2)/100,stop:Number(process.env.TSL_STOP_3_PERCENT??1)/100},
  {trigger:numberSetting('TSL_TRIGGER_4_PERCENT',2.5)/100,stop:Number(process.env.TSL_STOP_4_PERCENT??1.5)/100},
].filter(x=>Number.isFinite(x.trigger)&&Number.isFinite(x.stop)).sort((a,b)=>a.trigger-b.trigger);
