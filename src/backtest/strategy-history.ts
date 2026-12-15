/**
 * Daily history for backtesting the configured strategy, built the same way the engine builds
 * its signals: the proxy series (scaled to the traded contract) or broker candles, plus the
 * trend-filter index and, on MCX, the current contract's lot size.
 */
import { StrategyConfig } from '../config';
import { Candle } from '../domain';
import { downloadDailyCandles, downloadYahooDaily, proxyCandles, proxyScale, resolveInstrumentKey, resolveMcxContract } from './history';

export interface StrategyHistory {
  etf: Candle[];
  index: Candle[];
  lotSize: number;
  /** Plain-language description of where the candles come from. */
  source: string;
}

export async function loadStrategyHistory(cfg: StrategyConfig, today: string, historyFrom = '2005-01-01'): Promise<StrategyHistory> {
  const contract = cfg.exchange === 'MCX' ? await resolveMcxContract(cfg.symbol, cfg.rollDaysBeforeExpiry, today) : undefined;
  const lotSize = contract?.lotSize ?? 1;
  const completed = (c: Candle[]) => c.filter(x => x.timestamp.slice(0, 10) < today);

  if (cfg.signalSource === 'PROXY') {
    const [asset, fx] = await Promise.all([downloadYahooDaily(cfg.proxySymbol, '25y'), downloadYahooDaily(cfg.proxyFxSymbol, '25y')]);
    const raw = proxyCandles(asset, fx, cfg.proxyUnitDivisor);
    let scale = 1;
    if (contract) {
      const broker = await downloadDailyCandles(contract.instrumentKey, `${Number(today.slice(0, 4)) - 1}-01-01`, today).catch(() => [] as Candle[]);
      if (broker.length) scale = proxyScale(raw, broker);
    }
    const etf = completed(proxyCandles(asset, fx, cfg.proxyUnitDivisor, scale));
    return { etf, index: etf, lotSize, source: `${cfg.proxySymbol} x ${cfg.proxyFxSymbol} / ${cfg.proxyUnitDivisor}, scaled x${scale.toFixed(4)} to ${contract?.tradingSymbol ?? cfg.symbol}` };
  }

  const key = contract ? contract.instrumentKey : await resolveInstrumentKey(cfg.symbol);
  const [etf, index] = await Promise.all([
    downloadDailyCandles(key, historyFrom, today).then(completed),
    cfg.indexSelf ? Promise.resolve(undefined) : downloadDailyCandles(cfg.indexInstrumentKey, historyFrom, today).then(completed),
  ]);
  return { etf, index: index ?? etf, lotSize, source: `Upstox daily candles of ${contract?.tradingSymbol ?? cfg.symbol}${cfg.indexSelf ? '' : ` and ${cfg.indexInstrumentKey}`}` };
}
