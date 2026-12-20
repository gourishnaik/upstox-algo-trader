/**
 * Backtest of the Nifty 500 momentum rotation on point-in-time constituents.
 *
 * It calls the same ranking, ledger, rebalance and protection code as the paper engine. Order of
 * events in a session: corporate actions, orders at the open (from the previous close's ranking),
 * valuation at the close, optional protections for the next session. No later data is read.
 */
import { MomentumConfig } from '../momentum.config';
import { applyCorporateAction, applyProtections, Decision, equityOf, executePendingExits, executePendingPurchases, Ledger, markToMarket, newLedger, PendingPurchase, rebalance, sell, writeOff } from '../core/portfolio';
import { Ranking, rankStocks, StockSeries } from '../core/ranking';
import { adjustmentFactors, Dataset, DatasetStock } from './dataset';
import { MembershipFile } from './membership';

export type Disputed = 'basis' | 'include' | 'exclude';
export interface BacktestRun {
  from: string; to: string; capital: number; equity: { date: string; equity: number; cash: number }[]; decisions: Decision[]; rankings: { date: string; selected: string[]; eligible: number; universe: number }[];
  ledger: Ledger; finalEquity: number; liquidationValue: number; delisted: string[];
}
/** A held stock that never trades again is conservatively written off after this many sessions. */
const DELISTED_AFTER = 10;

export class MomentumBacktest {
  private readonly byName = new Map<string, DatasetStock>();
  private readonly rankings = new Map<string, Ranking>();
  constructor(readonly data: Dataset, readonly membership: MembershipFile) { for (const s of data.stocks) for (const a of s.aliases) this.byName.set(a, s); }

  /** Constituents in force on `date`. */
  universe(date: string, disputed: Disputed = 'basis'): DatasetStock[] {
    const snapshot = this.membership.snapshots.filter(s => s.date <= date).at(-1);
    if (!snapshot) throw new Error(`No Nifty 500 constituents for ${date}`);
    const names = new Set(snapshot.symbols);
    if (disputed !== 'basis') for (const d of snapshot.disagreement) { if (disputed === 'include') names.add(d.slice(1)); else names.delete(d.slice(1)); }
    return [...new Set([...names].map(n => this.byName.get(n)).filter((s): s is DatasetStock => !!s))];
  }

  rank(t: number, cfg: MomentumConfig, disputed: Disputed = 'basis'): Ranking {
    const key = JSON.stringify([t, disputed, cfg.shortPeriod, cfg.longPeriod, cfg.volatilityPeriod, cfg.minVolatilityObservations, cfg.liquidityFilterPct, cfg.liquidityPeriod, cfg.liquidityMinObservations]);
    let ranking = this.rankings.get(key);
    if (!ranking) {
      const start = Math.max(0, t - Math.max(cfg.longPeriod, cfg.volatilityPeriod, cfg.liquidityPeriod) - 10), sessions = this.data.sessions.slice(start, t + 1);
      const series: StockSeries[] = this.universe(this.data.sessions[t], disputed).map(s => {
        const f = adjustmentFactors(s, t, t + 1);
        return { symbol: s.symbol, closes: s.close.slice(start, t + 1).map((c, i) => (c ? c * f[start + i] : undefined)), turnover: s.turnover.slice(start, t + 1).map(v => v ?? undefined) };
      });
      ranking = rankStocks(sessions, series, cfg); this.rankings.set(key, ranking);
    }
    return ranking;
  }

  run(cfg: MomentumConfig, options: { from: string; to: string; disputed?: Disputed; select?: (ranking: Ranking, cfg: MomentumConfig) => Ranking['ranked'] }): BacktestRun {
    const { sessions } = this.data, first = sessions.findIndex(s => s >= options.from);
    let end = sessions.length - 1; while (sessions[end] > options.to) end--;
    if (first < 1 || end < first) throw new Error(`No sessions between ${options.from} and ${options.to}`);
    const ledger = newLedger(cfg.initialCapital), equity: BacktestRun['equity'] = [], decisions: Decision[] = [], rankings: BacktestRun['rankings'] = [], delisted: string[] = [];
    let pendingBuys: PendingPurchase[] = [];
    for (let i = first; i <= end; i++) {
      const date = sessions[i];
      for (const h of [...ledger.holdings]) for (const e of this.byName.get(h.symbol)!.events) if (e.at === i) applyCorporateAction(ledger, h.symbol, e, this.byName.get(h.symbol)!.open[i]!);
      const signal = sessions[i - 1], month = Number(signal.slice(5, 7));
      const quote = (symbol: string) => { const price = this.byName.get(symbol)!.open[i]; return price ? { price } : undefined; };
      for (const h of [...ledger.holdings]) {
        const closes = this.byName.get(h.symbol)!.close; let last = i; while (last >= 0 && !closes[last]) last--;
        if (i - last >= DELISTED_AFTER && !closes.slice(i).some(x => x)) { writeOff(ledger, h.symbol, date, 'Stopped trading; no sale proceeds assumed'); delisted.push(`${h.symbol} (last traded ${sessions[last]})`); }
      }
      if (i === first || (cfg.rebalanceMonths.includes(month) && date.slice(0, 7) !== signal.slice(0, 7))) {
        const ranking = this.rank(i - 1, cfg, options.disputed), selected = options.select ? options.select(ranking, cfg) : ranking.ranked.slice(0, cfg.maxStocks), places = new Map(ranking.ranked.map(r => [r.symbol, r.rank]));
        const planId = `${signal}:${i === first ? 'INITIAL' : 'REBALANCE'}`, made = rebalance(ledger, planId, selected, s => (places.has(s) ? `rank ${places.get(s)}` : 'no longer ranked'), quote, date, cfg);
        decisions.push(...made);
        pendingBuys = made.filter(d => d.side !== 'SELL' && d.status !== 'FILLED' && d.targetValue && !/one share/.test(d.reason)).map(d => { const pick = selected.find(s => s.symbol === d.symbol)!; return { ...pick, planId, targetValue: d.targetValue!, since: date, reason: d.reason }; });
        rankings.push({ date: signal, selected: selected.map(s => s.symbol), eligible: ranking.ranked.length, universe: ranking.universe });
      } else {
        const protectedSymbols = new Set(ledger.holdings.filter(h => h.exitPending).map(h => h.symbol));
        if (ledger.holdings.some(h => h.exitPending?.kind === 'PORTFOLIO_PROTECTION')) pendingBuys = [];
        else pendingBuys = pendingBuys.filter(p => !protectedSymbols.has(p.symbol));
        decisions.push(...executePendingExits(ledger, `${signal}:EXIT`, quote, date, cfg));
        const retried = executePendingPurchases(ledger, pendingBuys, quote, date, cfg); decisions.push(...retried.decisions); pendingBuys = retried.remaining;
      }
      equity.push({ date, equity: markToMarket(ledger, s => this.byName.get(s)!.close[i] ?? undefined, date), cash: ledger.cash });
      applyProtections(ledger, date, cfg);
    }
    const finalEquity = equityOf(ledger), copy: Ledger = structuredClone(ledger);
    for (const h of [...copy.holdings]) sell(copy, h.symbol, h.quantity, h.lastPrice, sessions[end], cfg, 'REBALANCE_EXIT', 'Valuation');
    return { from: sessions[first], to: sessions[end], capital: cfg.initialCapital, equity, decisions, rankings, ledger, finalEquity, liquidationValue: copy.cash, delisted };
  }
}
