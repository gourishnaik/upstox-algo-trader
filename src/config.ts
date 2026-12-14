export const STRATEGY = {
  maxPositions: 5, maxStockPct: 0.10, maxExposurePct: 0.50, maxSectorPct: 0.20,
  targetPct: 0.03, stopPct: 0.015, maxHoldingTradingDays: 30, maxRiskPct: 0.002,
  dailyLossLimit: 0.01, maxDrawdown: 0.05, maxConsecutiveLosses: 5,
  maxNewTradesPerDay: 2, reentryCooldownDays: 5, maxEntryGap: 0.01,
  estimatedCostRate: 0.004, minCandles: 400,
} as const;
