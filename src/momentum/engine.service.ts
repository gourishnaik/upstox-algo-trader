import { Injectable } from '@nestjs/common';
import { addDays, istDate, istTime, isTradingDay, previousTradingDay } from '../core/calendar';
import { Candle, QuoteSnapshot } from '../domain';
import { applyCorporateAction, applyProtections, Decision, equityOf, executePendingExits, markToMarket, Quote, rebalance, sell } from './core/portfolio';
import { alignSeries, rankStocks, StockSeries } from './core/ranking';
import { lastRebalanceDate, nextRebalanceDate, nextTradingDay } from './core/schedule';
import { MomentumMarketService } from './market.service';
import { describeMomentumConfig, loadMomentumConfig, MomentumConfig } from './momentum.config';
import { MomentumState, MomentumStore, StoredRanking } from './momentum.store';

const MINUTE = 60000;
/** Today's candle is looked for this long after the close. Upstox may publish it only overnight. */
const SETTLE_MINUTES = 20;
/** NSE price bands stop most one-day moves at 20%: a larger jump is doubted until it is explained. */
const DOUBTFUL_JUMP = 0.25;
/** Sessions a doubtful price is left out of the valuation before it is accepted. */
const DOUBT_SESSIONS = 3;
const KEPT_REFERENCES = 10;
/** A holding without a single trade for this many sessions is taken as delisted or merged away. */
const DELISTED_AFTER = 20;
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const dateOf = (c: Candle) => c.timestamp.slice(0, 10);

/** Not a fault: the data will appear later. */
class NotYet extends Error {}

/** Turns a price ratio such as 0.4998 into the exact share ratio (2) of the split or bonus behind it. */
export function shareRatioOf(priceFactor: number) {
  const exact = 1 / priceFactor;
  for (let q = 1; q <= 20; q++) { const p = Math.round(exact * q); if (p > 0 && Math.abs(p / q / exact - 1) < 0.004) return p / q; }
  return exact;
}

/**
 * The paper engine. One tick does, in this order:
 *   1. settle   value the portfolio at the closes of finished sessions, apply splits and bonuses,
 *               check the optional protections
 *   2. prepare  rank the constituents when an initial deployment or a rebalance is due
 *   3. trade    during the session: live valuation, and at the open the planned virtual orders
 * Every step can be repeated after a failure or a restart without doing anything twice.
 */
@Injectable()
export class MomentumEngine {
  private busy = false;
  private readonly live = new Map<string, { price: number; at: string }>();
  private readonly retryAt = new Map<string, number>();
  private readonly problems = new Map<string, { message: string; fault: boolean }>();
  private readonly doneToday = new Set<string>();
  private activity = 'Starting';
  constructor(private readonly store: MomentumStore, private readonly market: MomentumMarketService) {}

  /** `fixed` sets the time in tests; live, every step reads the clock because a ranking takes minutes. */
  async tick(fixed?: Date) {
    if (this.busy || !this.store.ready) return;
    this.busy = true;
    const clock = () => fixed ?? new Date();
    try {
      const cfg = loadMomentumConfig();
      await this.refreshHolidays(clock());
      const completed = this.completedSession(clock(), cfg);
      const settled = await this.attempt('valuation', clock(), 10, () => this.settle(completed, cfg));
      const inSession = () => { const t = istTime(clock()); return isTradingDay(istDate(clock()), this.store.get().holidays) && t >= cfg.marketOpen && t < cfg.marketClose; };
      // Without an up-to-date valuation a plan could be built on holdings that missed a split; the
      // ranking itself does not depend on it, so it is prepared anyway and the orders wait.
      await this.attempt('ranking', clock(), inSession() ? 2 : 10, () => this.prepare(completed, inSession(), cfg, clock()));
      if (inSession()) await this.attempt('session', clock(), 0, () => this.trade(clock(), settled, cfg));
      else if (!this.problems.size) this.activity = this.idleText();
    } catch (error) { this.problem('engine', (error as Error).message, true); } finally { this.busy = false; }
  }

  // ------------------------------------------------------------------ helpers

  /** Runs a job, reports a failure once, and waits before the next try. */
  private async attempt(name: string, now: Date, waitMinutes: number, job: () => Promise<unknown>) {
    if (now.getTime() < (this.retryAt.get(name) ?? 0)) return false;
    try { const done = await job(); this.retryAt.delete(name); this.problems.delete(name); return done !== false; } catch (error) {
      this.retryAt.set(name, now.getTime() + waitMinutes * MINUTE);
      this.problem(name, (error as Error).message, !(error instanceof NotYet));
      return false;
    }
  }
  private problem(name: string, message: string, fault: boolean) {
    if (this.problems.get(name)?.message === message) return;
    this.problems.set(name, { message, fault });
    this.store.log(fault ? 'WARN' : 'INFO', `${name}: ${message}${fault ? ' (will be retried)' : ''}`);
  }
  private say(message: string) { if (this.activity !== message) { this.activity = message; this.store.log('INFO', message); } }

  /** Last session whose close is final. */
  private completedSession(now: Date, cfg: MomentumConfig) {
    const date = istDate(now), holidays = this.store.get().holidays;
    return isTradingDay(date, holidays) && minutesOf(istTime(now)) >= minutesOf(cfg.marketClose) + SETTLE_MINUTES ? date : previousTradingDay(date, holidays);
  }

  /** Once a day. Earlier years are kept: they are needed to find last December's signal date. */
  private async refreshHolidays(now: Date) {
    const today = istDate(now), s = this.store.get();
    if (s.holidaysAt === today) return;
    await this.attempt('holidays', now, 10, async () => {
      const fresh = await this.market.holidays(), years = new Set(fresh.map(d => d.slice(0, 4)));
      this.store.transaction(x => { x.holidays = [...x.holidays.filter(d => !years.has(d.slice(0, 4))), ...fresh].sort(); x.holidaysAt = today; });
    });
  }

  // ------------------------------------------------------------------ 1. settle

  /** Marks every finished session that has not been valued yet, also after days offline. */
  private async settle(completed: string, cfg: MomentumConfig) {
    const s = this.store.get(), last = s.equity.at(-1)?.date;
    if (!last || last >= completed) return true;
    const holdings = s.ledger.holdings, from = addDays(s.references[holdings[0]?.symbol]?.[0]?.date ?? last, -45);
    const sessions = await this.market.sessions(from, completed);
    if (!sessions.length || sessions.at(-1)! < completed) throw new NotYet(`waiting for the daily candles of ${completed}`);
    const first = s.lastTradeDate && s.lastTradeDate > last ? s.lastTradeDate : addDays(last, 1), todo = sessions.filter(d => d >= first);
    const series = await this.heldCandles(from, completed, true);
    const marked = this.store.transaction(x => {
      this.applyActions(x, series, completed);
      for (const date of todo) {
        const closeOf = (symbol: string) => series.get(symbol)?.find(c => dateOf(c) === date)?.close;
        const equity = markToMarket(x.ledger, symbol => this.believable(x, symbol, closeOf(symbol), date), date);
        x.peakEquity = Math.max(x.peakEquity, equity);
        x.equity.push({ date, equity, cash: x.ledger.cash, drawdownPct: (1 - equity / x.peakEquity) * 100 });
        for (const h of applyProtections(x.ledger, date, cfg)) this.store.log('TRADE', `${h.symbol} will be sold at the next open. ${h.exitPending!.reason}`);
      }
      for (const h of [...x.ledger.holdings]) {
        if (x.gaps[h.symbol] || sessions.filter(d => d > h.lastPriceDate).length < DELISTED_AFTER) continue;
        const { symbol, quantity, lastPrice, lastPriceDate } = h, reason = `No trade since ${lastPriceDate}: taken as delisted or merged and closed at the last price`;
        const f = sell(x.ledger, symbol, quantity, lastPrice, completed, cfg, 'DELISTED', reason);
        x.decisions.push({ id: `${completed}:DELISTED:SELL:${symbol}`, planId: `${completed}:DELISTED`, date: completed, side: 'SELL', symbol, status: 'FILLED', quantity, referencePrice: lastPrice, price: f.fill, value: f.value, charges: f.charges, slippage: f.slippage, reason, at: new Date().toISOString() });
        this.store.log('WARN', `PAPER SELL ${symbol}: ${reason}`);
      }
      this.remember(x, series, completed);
      return x.equity.at(-1)!;
    });
    this.live.clear();
    if (todo.length) this.store.log('INFO', `${marked.date}: portfolio ${marked.equity.toFixed(2)}, cash ${marked.cash.toFixed(2)}, drawdown ${marked.drawdownPct.toFixed(2)}%${todo.length > 1 ? ` (${todo.length} sessions valued)` : ''}`);
    return true;
  }

  private async heldCandles(from: string, to: string, needLast: boolean) {
    const s = this.store.get(), out = new Map<string, Candle[]>();
    for (const { symbol } of s.ledger.holdings) {
      let candles = await this.market.candles(s.instruments[symbol], from, to);
      if (needLast && !candles.some(c => dateOf(c) === to)) { const key = await this.newKey(symbol, to); if (key) candles = await this.market.candles(key, from, to); }
      out.set(symbol, candles);
    }
    return out;
  }

  /** A split changes the ISIN and with it the instrument key. Looked up at most once a day per stock. */
  private async newKey(symbol: string, date: string) {
    if (this.doneToday.has(`${date}:key:${symbol}`)) return undefined;
    this.doneToday.add(`${date}:key:${symbol}`);
    const key = await this.market.instrumentKey(symbol).catch(() => undefined);
    if (!key || key === this.store.get().instruments[symbol]) return undefined;
    this.store.transaction(x => { x.instruments[symbol] = key; });
    this.store.log('INFO', `${symbol} now trades as ${key}`);
    return key;
  }

  /**
   * Upstox rewrites past candles after a split or bonus. If an old official price of a holding is
   * no longer what we noted at the time, the ratio between the two is the corporate action.
   */
  private applyActions(s: MomentumState, series: Map<string, Candle[]>, date: string) {
    for (const h of [...s.ledger.holdings]) {
      const candles = new Map((series.get(h.symbol) ?? []).map(c => [dateOf(c), c]));
      const reference = (s.references[h.symbol] ?? []).find(r => candles.has(r.date)); if (!reference) continue;
      const c = candles.get(reference.date)!, factor = reference.close ? c.close / reference.close : c.open / reference.open!;
      if (!(factor > 0) || Math.abs(factor - 1) <= 0.01) continue;
      const shareRatio = shareRatioOf(factor), price = [...candles.values()].at(-1)!.close;
      const done = applyCorporateAction(s.ledger, h.symbol, { shareRatio, cash: 0, priceFactor: 1 / shareRatio }, price)!;
      const text = `${h.symbol}: split or bonus, ${done.before} shares became ${done.after}${done.cash > 0.005 ? ` and ₹${done.cash.toFixed(2)} for the fraction` : ''} (past prices were multiplied by ${factor.toFixed(4)})`;
      s.corporateActions.push({ date, symbol: h.symbol, text }); delete s.gaps[h.symbol];
      s.references[h.symbol] = [];
      this.store.log('TRADE', text);
    }
  }
  private remember(s: MomentumState, series: Map<string, Candle[]>, to: string) {
    const held = new Set(s.ledger.holdings.map(h => h.symbol));
    for (const symbol of Object.keys(s.references)) if (!held.has(symbol)) delete s.references[symbol];
    for (const h of s.ledger.holdings) {
      const candles = (series.get(h.symbol) ?? []).filter(c => dateOf(c) >= h.entryDate && dateOf(c) <= to).slice(-KEPT_REFERENCES);
      if (candles.length) s.references[h.symbol] = candles.map(c => ({ date: dateOf(c), close: c.close }));
    }
  }
  /** Leaves a doubtful close out of the valuation for a few sessions, until it is explained or persists. */
  private believable(s: MomentumState, symbol: string, close: number | undefined, date: string) {
    const h = s.ledger.holdings.find(x => x.symbol === symbol)!;
    if (!close) return undefined;
    if (Math.abs(close / h.lastPrice - 1) <= DOUBTFUL_JUMP) { delete s.gaps[symbol]; return close; }
    const seen = (s.gaps[symbol] ?? 0) + 1;
    if (seen <= DOUBT_SESSIONS) { s.gaps[symbol] = seen; this.store.log('WARN', `${symbol} closed ${date} at ${close}, ${((close / h.lastPrice - 1) * 100).toFixed(0)}% from ${h.lastPrice.toFixed(2)}. Valued at the old price until this is explained (session ${seen} of ${DOUBT_SESSIONS})`); return undefined; }
    delete s.gaps[symbol];
    const text = `${symbol}: price change from ${h.lastPrice.toFixed(2)} to ${close} accepted. If it was a demerger, the shares of the new company are not in this portfolio`;
    s.corporateActions.push({ date, symbol, text }); this.store.log('WARN', text);
    return close;
  }

  // ------------------------------------------------------------------ 2. prepare

  private async prepare(completed: string, inSession: boolean, cfg: MomentumConfig, now: Date) {
    const s = this.store.get();
    if (!s.holidaysAt) throw new NotYet('waiting for the NSE holiday calendar');
    const due = s.lastSignal ? lastRebalanceDate(completed, cfg.rebalanceMonths, s.holidays) : completed;
    if (!due || (s.lastSignal && due <= s.lastSignal)) {
      if (cfg.dailyRanking && !inSession && s.ranking?.signalDate !== completed) await this.ranking(completed, cfg, now);
      return;
    }
    const kind = s.lastSignal ? 'REBALANCE' as const : 'INITIAL' as const;
    if (s.plan?.status === 'PENDING' && s.plan.due === due) return;
    let signal = due;
    if (due < completed) {
      // A closure the holiday calendar did not know about: use the last session that did take place.
      const sessions = await this.market.sessions(addDays(due, -15), completed), before = sessions.filter(d => d <= due).at(-1);
      if (before && before < due && sessions.at(-1)! > due) signal = before;
    }
    const ranking = await this.ranking(signal, cfg, now);
    if (!ranking.ranked.length) throw new Error('no stock passed the filters');
    this.store.transaction(x => {
      const rank = new Map(ranking.ranked.map(r => [r.symbol, `rank ${r.rank} of ${ranking.ranked.length}`])), dropped = new Map(ranking.excluded.map(e => [e.symbol, e.reason]));
      x.plan = {
        id: `${due}:${kind}`, kind, due, signalDate: signal, createdAt: new Date().toISOString(), status: 'PENDING', selected: ranking.ranked.slice(0, cfg.maxStocks).map(r => ({ symbol: r.symbol, rank: r.rank, score: r.score })),
        places: Object.fromEntries(x.ledger.holdings.map(h => [h.symbol, rank.get(h.symbol) ?? dropped.get(h.symbol) ?? 'no longer in the Nifty 500'])),
      };
      delete x.attempt;
    });
    const plan = this.store.get().plan!;
    this.store.log('TRADE', `${kind === 'INITIAL' ? 'Initial deployment' : 'Rebalance'} planned from the close of ${signal}: ${plan.selected.map(p => p.symbol).join(', ')}`);
  }

  /** Ranks on the close of `signal`. Refuses incomplete data rather than ranking a partial market. */
  private async ranking(signal: string, cfg: MomentumConfig, now: Date): Promise<StoredRanking> {
    const known = this.store.get().ranking;
    if (known?.signalDate === signal) return known;
    const span = Math.max(cfg.longPeriod, cfg.volatilityPeriod, cfg.liquidityPeriod), from = addDays(signal, -Math.ceil(span * 1.5) - 45);
    const sessions = await this.market.sessions(from, signal);
    if (sessions.at(-1) !== signal) throw new NotYet(`waiting for the daily candles of ${signal}`);
    if (sessions.length <= span) throw new Error(`only ${sessions.length} sessions of index history, more than ${span} needed`);
    const universe = await this.market.universe(now);
    this.adoptRenames(universe.stocks);
    this.activity = `Ranking ${universe.stocks.length} stocks on the close of ${signal}`;

    const series: StockSeries[] = [], failed: string[] = [], warnings: Record<string, string> = {}, queue = [...universe.stocks];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let stock = queue.shift(); stock; stock = queue.shift()) {
        try {
          const candles = await this.market.candles(stock.key, from, signal), s = alignSeries(stock.symbol, sessions, candles.map(c => ({ date: dateOf(c), close: c.close, volume: c.volume })));
          const jump = s.closes.findIndex((c, i) => i > 0 && c && s.closes[i - 1] && Math.abs(c / s.closes[i - 1]! - 1) > DOUBTFUL_JUMP);
          if (jump > 0) warnings[stock.symbol] = `Moved ${((s.closes[jump]! / s.closes[jump - 1]! - 1) * 100).toFixed(0)}% on ${sessions[jump]}. Upstox does not adjust for demergers, so its score may be wrong`;
          series.push(s);
        } catch { failed.push(stock.symbol); }
      }
    }));
    const held = this.store.get().ledger.holdings.map(h => h.symbol), total = universe.stocks.length, heldFailed = failed.filter(x => held.includes(x));
    // A holding without data would look like a stock that left the top 10.
    if (heldFailed.length) throw new Error(`no candles for the holding(s) ${heldFailed.join(', ')}`);
    if (series.length < total * cfg.minCoveragePct) throw new Error(`candles for only ${series.length} of ${total} stocks`);
    const current = series.filter(s => s.closes.at(-1)).length;
    if (current < total * cfg.minCoveragePct) throw new NotYet(`only ${current} of ${total} stocks have their ${signal} candle`);

    series.sort((a, b) => a.symbol.localeCompare(b.symbol));
    const result = rankStocks(sessions, series, cfg), ranking: StoredRanking = { ...result, universe: total, excluded: [...result.excluded, ...failed.map(symbol => ({ symbol, reason: 'No candles from Upstox' }))], warnings, createdAt: new Date().toISOString() };
    this.store.transaction(x => {
      x.ranking = ranking; const keep = new Set([...held, ...ranking.ranked.map(r => r.symbol)]);
      for (const c of universe.stocks) if (keep.has(c.symbol)) { x.instruments[c.symbol] = c.key; x.names[c.symbol] = c.name; }
    });
    this.store.log('INFO', `Ranking for ${signal}: ${ranking.ranked.length} of ${total} stocks ranked, top ${cfg.maxStocks}: ${ranking.ranked.slice(0, cfg.maxStocks).map(r => r.symbol).join(', ')}`);
    return ranking;
  }

  /** A company that changed its symbol keeps its instrument key; without this it would be sold and bought back. */
  private adoptRenames(stocks: { symbol: string; key: string }[]) {
    const s = this.store.get(), symbols = new Set(stocks.map(c => c.symbol)), byKey = new Map(stocks.map(c => [c.key, c.symbol]));
    const renamed = s.ledger.holdings.map(h => [h.symbol, byKey.get(s.instruments[h.symbol])] as const).filter(([old, now]) => now && now !== old && !symbols.has(old));
    if (!renamed.length) return;
    this.store.transaction(x => {
      for (const [old, symbol] of renamed) {
        x.ledger.holdings.find(h => h.symbol === old)!.symbol = symbol!; x.instruments[symbol!] = x.instruments[old];
        if (x.references[old]) { x.references[symbol!] = x.references[old]; delete x.references[old]; }
        x.corporateActions.push({ date: istDate(), symbol: symbol!, text: `${old} was renamed to ${symbol}` }); this.store.log('INFO', `${old} was renamed to ${symbol}`);
      }
    });
  }

  // ------------------------------------------------------------------ 3. trade

  private async trade(now: Date, settled: boolean, cfg: MomentumConfig) {
    const date = istDate(now), s = this.store.get(), plan = s.plan?.status === 'PENDING' && !s.executed.includes(s.plan.id) && s.plan.signalDate < date ? s.plan : undefined;
    const held = s.ledger.holdings.map(h => h.symbol), orders = !!plan || s.ledger.holdings.some(h => h.exitPending);
    const symbols = [...new Set([...held, ...(plan?.selected.map(p => p.symbol) ?? [])])];
    if (!symbols.length) { this.activity = this.idleText(); return; }
    if (!this.market.connected()) { this.say(`Upstox login needed (/api/auth/login)${orders ? ': planned virtual orders are waiting for prices' : ' for live prices'}`); return; }

    const raw = await this.market.quotes(symbols.map(x => s.instruments[x]).filter(Boolean)), quotes = new Map<string, QuoteSnapshot>();
    for (const symbol of symbols) if (orders && !raw[s.instruments[symbol]]) { const key = await this.newKey(symbol, date); if (key) Object.assign(raw, await this.market.quotes([key])); }
    for (const symbol of symbols) { const q = raw[this.store.get().instruments[symbol]]; if (q?.tradeTime && istDate(new Date(q.tradeTime)) === date) quotes.set(symbol, q); }
    for (const symbol of held) { const q = quotes.get(symbol), h = s.ledger.holdings.find(x => x.symbol === symbol)!; if (q && Math.abs(q.price / h.lastPrice - 1) <= DOUBTFUL_JUMP) this.live.set(symbol, { price: q.price, at: q.tradeTime! }); }
    if (!orders) { this.activity = this.idleText(); return; }

    if (s.attempt?.date !== date) this.store.transaction(x => { x.attempt = { date, at: now.toISOString() }; });
    const opened = minutesOf(cfg.marketOpen), firstTry = minutesOf(istTime(new Date(this.store.get().attempt!.at))), waited = minutesOf(istTime(now)) - Math.max(opened, firstTry), patient = waited < cfg.quoteWaitMinutes;
    if (!settled && patient) { this.say('Virtual orders are waiting for the valuation of the previous session'); return; }
    // A split on the execution day must change the share count before anything is sized or sold.
    if (held.length && !this.doneToday.has(`${date}:actions`)) {
      const checked = await this.heldCandles(addDays(s.references[held[0]]?.[0]?.date ?? date, -30), addDays(date, -1), false).then(series => { this.store.transaction(x => this.applyActions(x, series, date)); return true; }).catch(() => false);
      if (checked) this.doneToday.add(`${date}:actions`); else if (patient) { this.say('Virtual orders are waiting for the split check of the holdings'); return; }
    }

    const atOpen = firstTry - opened <= cfg.openFillMinutes, selected = new Set(plan?.selected.map(p => p.symbol)), problems = new Map<string, string>(), usable = new Map<string, Quote>();
    for (const symbol of symbols) {
      const q = quotes.get(symbol), h = this.store.get().ledger.holdings.find(x => x.symbol === symbol);
      if (!q) { problems.set(symbol, 'no trade today'); continue; }
      const blocked = q.bid && !q.ask ? 'BUY' as const : q.ask && !q.bid ? 'SELL' as const : undefined, wasBlocked = `${date}:blocked:${symbol}`;
      if (blocked) this.doneToday.add(wasBlocked);
      // A stock that was locked at its price limit could not have been traded at the open.
      const official = atOpen && q.open && !this.doneToday.has(wasBlocked) ? q.open : undefined, price = official ?? q.price;
      if (!official && (now.getTime() - Date.parse(q.tradeTime!)) / 1000 > cfg.maxQuoteAgeSeconds) { problems.set(symbol, 'last trade is too old'); continue; }
      if (h && Math.abs(price / h.lastPrice - 1) > DOUBTFUL_JUMP) { problems.set(symbol, `unexplained move from ${h.lastPrice.toFixed(2)} to ${price}`); continue; }
      usable.set(symbol, { price, source: official ? 'Opening price' : 'Last traded price (no fill at the open)', ...(blocked ? { blocked } : {}) });
      if (blocked && (blocked === 'BUY') === selected.has(symbol)) problems.set(symbol, 'locked at a price limit');
    }
    const needed = plan ? symbols : held.filter(x => s.ledger.holdings.find(h => h.symbol === x)!.exitPending), open = needed.filter(x => problems.has(x));
    if (open.length && patient) { this.say(`Waiting for ${open.map(x => `${x} (${problems.get(x)})`).join(', ')}; the other virtual orders keep their ${atOpen ? 'opening' : 'current'} price`); return; }
    // Most prices missing means the feed is broken, not that the stocks did not trade.
    if (open.length > needed.length / 2 && needed.length > 1) { this.say(`Prices are missing for ${open.length} of ${needed.length} stocks: nothing is traded until the feed recovers`); return; }
    if (!plan && !needed.some(x => usable.has(x) && usable.get(x)!.blocked !== 'SELL')) { this.say(`No price yet to sell ${needed.join(', ')}`); return; }
    this.execute(plan?.id, date, now, symbol => usable.get(symbol), quotes, cfg);
  }

  /** Books the virtual orders. One transaction: either all of it is on disk or none of it happened. */
  private execute(planId: string | undefined, date: string, now: Date, quoteOf: (symbol: string) => Quote | undefined, quotes: Map<string, QuoteSnapshot>, cfg: MomentumConfig) {
    const done = this.store.transaction(x => {
      let decisions: Decision[];
      const before = new Set(x.ledger.holdings.map(h => h.symbol));
      if (planId) {
        const plan = x.plan!;
        if (plan.id !== planId || plan.status !== 'PENDING' || x.executed.includes(planId)) return [];
        if (!x.equity.length) x.equity.push({ date: plan.signalDate, equity: x.ledger.cash, cash: x.ledger.cash, drawdownPct: 0 });
        decisions = rebalance(x.ledger, plan.id, plan.selected, symbol => plan.places[symbol] ?? 'not ranked', quoteOf, date, cfg);
        x.executed.push(plan.id); x.lastSignal = plan.due; plan.status = 'EXECUTED'; plan.executedAt = now.toISOString(); plan.executionDate = date;
      } else decisions = executePendingExits(x.ledger, `${date}:EXIT`, quoteOf, date, cfg);
      const seen = new Set(x.decisions.map(d => d.id)); if (decisions.some(d => seen.has(d.id))) throw new Error('duplicate virtual order refused');
      for (const d of decisions) d.at = now.toISOString();
      x.decisions.push(...decisions); x.lastTradeDate = date;
      for (const h of x.ledger.holdings) if (!before.has(h.symbol)) { const q = quotes.get(h.symbol)!; x.references[h.symbol] = q.open ? [{ date, open: q.open }] : []; }
      return decisions;
    });
    for (const d of done) this.store.log('TRADE', `PAPER ${d.side} ${d.symbol} ${d.status}${d.status === 'FILLED' ? ` ${d.quantity} @ ${d.price!.toFixed(2)}, charges ${d.charges!.toFixed(2)}` : ''}. ${d.reason}`);
    this.activity = this.idleText();
  }

  // ------------------------------------------------------------------ dashboard

  private nextDates(now = new Date()) {
    const s = this.store.get(), cfg = loadMomentumConfig(), today = istDate(now);
    const signal = nextRebalanceDate(s.lastSignal && s.lastSignal >= today ? s.lastSignal : addDays(today, -1), cfg.rebalanceMonths, s.holidays);
    if (!signal) return undefined;
    const executionDate = nextTradingDay(signal, s.holidays), known = (d: string) => s.holidays.some(h => h.slice(0, 4) === d.slice(0, 4));
    return { signalDate: signal, executionDate, provisional: !known(signal) || !known(executionDate) };
  }
  private idleText() {
    const s = this.store.get(), next = this.nextDates();
    if (s.plan?.status === 'PENDING') return `${s.plan.kind === 'INITIAL' ? 'Initial deployment' : 'Rebalance'} is ready and executes at the next session's open`;
    if (!s.lastSignal) return 'Preparing the initial deployment';
    return next ? `Holding until the rebalance after ${next.signalDate}` : 'Holding';
  }

  status(now = new Date()) {
    const cfg = loadMomentumConfig(), s = this.store.get(), l = s.ledger, ranks = new Map(s.ranking?.ranked.map(r => [r.symbol, r.rank]));
    const today = istDate(now), holdings = l.holdings.map(h => {
      const live = this.live.get(h.symbol), price = live?.price ?? h.lastPrice, value = price * h.quantity, average = h.cost / h.quantity;
      return {
        symbol: h.symbol, name: s.names[h.symbol], quantity: h.quantity, averagePrice: average, price, priceAt: live?.at ?? h.lastPriceDate, live: !!live, cost: h.cost, value, unrealized: value - h.cost, unrealizedPct: (price / average - 1) * 100,
        entryDate: h.entryDate, entryCharges: h.entryCharges, rank: ranks.get(h.symbol), exitPending: h.exitPending, warning: s.gaps[h.symbol] ? 'Unexplained price jump: valued at the previous price' : undefined,
      };
    }).sort((a, b) => b.value - a.value);
    const value = holdings.reduce((a, h) => a + h.value, 0), equity = l.cash + value, invested = holdings.reduce((a, h) => a + h.cost, 0), peak = Math.max(s.peakEquity, equity), drawdown = (1 - equity / peak) * 100;
    const wins = l.trades.filter(t => t.netPnl > 0).length;
    return {
      active: true, paperOnly: true, summary: describeMomentumConfig(cfg), activity: this.activity, problems: [...this.problems].map(([step, p]) => ({ step, ...p })), connected: this.market.connected(), autoStart: process.env.AUTO_START === 'true', today,
      money: {
        initialCapital: l.initialCapital, cash: l.cash, equity, invested, holdingsValue: value, realizedNet: l.realizedNet, unrealized: value - invested, netProfit: equity - l.initialCapital, netProfitPct: (equity / l.initialCapital - 1) * 100,
        // Before brokerage, taxes and fees. Slippage is part of the fill prices and so of both figures.
        grossProfit: equity - l.initialCapital + l.charges, charges: l.charges, slippage: l.slippage, drawdownPct: drawdown, maxDrawdownPct: Math.max(drawdown, ...s.equity.map(p => p.drawdownPct), 0),
      },
      trades: { completed: l.trades.length, wins, winRatePct: l.trades.length ? (wins / l.trades.length) * 100 : null, list: [...l.trades].reverse() },
      holdings, plan: s.plan, next: this.nextDates(now), lastSignal: s.lastSignal, decisions: [...s.decisions].reverse().slice(0, 300), corporateActions: [...s.corporateActions].reverse().slice(0, 50), equity: s.equity,
      ranking: s.ranking && { signalDate: s.ranking.signalDate, universe: s.ranking.universe, eligible: s.ranking.ranked.length, maxStocks: cfg.maxStocks, ranked: s.ranking.ranked.slice(0, 50).map(r => ({ ...r, name: s.names[r.symbol], warning: s.ranking!.warnings[r.symbol] })), excluded: s.ranking.excluded.length },
      protections: [
        { name: 'Stop-loss', enabled: cfg.stopLossEnabled, valuePct: cfg.stopLossPct * 100 }, { name: 'Trailing stop', enabled: cfg.trailingStopEnabled, valuePct: cfg.trailingStopPct * 100 },
        { name: 'Take profit', enabled: cfg.takeProfitEnabled, valuePct: cfg.takeProfitPct * 100 }, { name: 'Portfolio protection', enabled: cfg.portfolioProtectionEnabled, valuePct: cfg.maxPortfolioDrawdownPct * 100 },
      ],
    };
  }
}
