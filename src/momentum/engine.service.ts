import { Injectable } from '@nestjs/common';
import { addDays, istDate, istTime, isTradingDay, previousTradingDay } from '../core/calendar';
import { Candle, QuoteSnapshot } from '../domain';
import { adjustCloses, Announcement, cashEvents, DatedEvent, shareMultiple } from './core/corporate-actions';
import { applyCorporateAction, applyProtections, Decision, equityOf, executePendingExits, executePendingPurchases, Holding, ledgerFault, markToMarket, PendingPurchase, Quote, rebalance, writeOff } from './core/portfolio';
import { alignSeries, rankStocks, StockSeries } from './core/ranking';
import { lastRebalanceDate, nextRebalanceDate, nextTradingDay } from './core/schedule';
import { ActionFeed, MomentumMarketService } from './market.service';
import { describeMomentumConfig, loadMomentumConfig, MomentumConfig } from './momentum.config';
import { MomentumState, MomentumStore, StoredRanking } from './momentum.store';

const MINUTE = 60000;
/** Today's candle is looked for this long after the close. Upstox may publish it only overnight. */
const SETTLE_MINUTES = 20;
/** NSE price bands stop most one-day moves at 20%: a larger one is checked against NSE's announcements. */
const DOUBTFUL_JUMP = 0.25;
/** Orders ready before the open count as filled at the open if the first quotes arrive within this time. */
const OPEN_GRACE_MINUTES = 2;
const PREOPEN_CHECK = '08:30';
/** Sessions a doubtful price is left out of the valuation before it is accepted. */
const DOUBT_SESSIONS = 3;
const KEPT_REFERENCES = 10;
/** A holding without a single trade for this many sessions is taken as delisted or merged away. */
const DELISTED_AFTER = 20;
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const dateOf = (c: Candle) => c.timestamp.slice(0, 10);

const bars = (candles: readonly Candle[]) => candles.map(c => ({ date: dateOf(c), open: c.open, close: c.close, volume: c.volume }));
/** Announcements of one share, found by symbol or, after a rename, by ISIN. */
const announced = (feed: ActionFeed | undefined, symbol: string, key = ''): Announcement[] => (feed?.rows ?? []).filter(a => a.symbol === symbol || (!!a.isin && key.endsWith(a.isin)));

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
      const settled = await this.attempt('valuation', clock(), 10, () => this.settle(completed, cfg, clock()));
      const inSession = () => { const t = istTime(clock()); return isTradingDay(istDate(clock()), this.store.get().holidays) && t >= cfg.marketOpen && t < cfg.marketClose; };
      // Without an up-to-date valuation a plan could be built on holdings that missed a split; the
      // ranking itself does not depend on it, so it is prepared anyway and the orders wait.
      await this.attempt('ranking', clock(), inSession() ? 2 : 10, () => this.prepare(completed, inSession(), cfg, clock()));
      if (inSession()) await this.attempt('session', clock(), 0, () => this.trade(clock(), settled, cfg));
      else { this.beforeOpen(clock(), completed, cfg); if (!this.problems.size) this.activity = this.idleText(); }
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
  private say(message: string, level: 'INFO' | 'WARN' = 'INFO') { if (this.activity !== message) { this.activity = message; this.store.log(level, message); } }
  /** Announcements, or undefined with a visible problem when there are none recent enough. */
  private async feed(now: Date) {
    try { const feed = await this.market.actions(now); this.problems.delete('corporate actions'); return feed; } catch (error) { this.problem('corporate actions', (error as Error).message, true); return undefined; }
  }

  // ------------------------------------------------------------------ emergency halt

  /** Why nothing may be executed right now, if so. */
  haltReason() { return ['true', '1', 'yes', 'on'].includes((process.env.EMERGENCY_STOP || '').trim().toLowerCase()) ? 'EMERGENCY_STOP=true in .env' : this.store.get().halt?.reason; }
  /** Stops every virtual order, purchases and sales alike. Rankings and valuation continue. */
  halt(reason: string) {
    this.store.transaction(x => { x.halt = { since: new Date().toISOString(), reason }; delete x.armed; });
    this.store.log('ERROR', `Execution HALTED: ${reason}. No virtual order is executed until it is resumed`);
  }
  resume() {
    if (!this.store.get().halt) return;
    this.store.transaction(x => { delete x.halt; });
    this.store.log('WARN', 'Execution resumed by the operator');
  }

  /**
   * Before the open on a trading day: marks the orders as placed in time if they are ready and there
   * is a login, and from 08:30 warns once if something still stands in their way.
   */
  private beforeOpen(now: Date, completed: string, cfg: MomentumConfig) {
    const s = this.store.get(), date = istDate(now), time = istTime(now);
    if (!isTradingDay(date, s.holidays) || time >= cfg.marketOpen) return;
    const ready = s.plan?.status === 'PENDING' && s.plan.signalDate < date, exits = s.ledger.holdings.some(h => h.exitPending), scheduled = s.lastSignal && lastRebalanceDate(completed, cfg.rebalanceMonths, s.holidays);
    const due = !s.lastSignal || (!!scheduled && scheduled > s.lastSignal), halted = this.haltReason(), connected = this.market.connected();
    if ((ready || exits) && (ready || !due) && connected && !halted && s.armed !== date) this.store.transaction(x => { x.armed = date; });
    if (time < PREOPEN_CHECK || !(due || exits) || this.doneToday.has(`${date}:preopen`)) return;
    this.doneToday.add(`${date}:preopen`);
    const missing = [halted && `execution is halted (${halted})`, !connected && `Upstox needs a login before ${cfg.marketOpen} (/api/auth/login), otherwise the orders miss the opening price`, due && !ready && `the ranking is not ready${this.problems.has('ranking') ? ` (${this.problems.get('ranking')!.message})` : ''}`].filter(Boolean);
    if (missing.length) this.store.log('WARN', `Virtual orders are due at the open today, but ${missing.join('; ')}`);
  }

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
  private async settle(completed: string, cfg: MomentumConfig, now: Date) {
    const s = this.store.get(), last = s.equity.at(-1)?.date;
    if (!last || last >= completed) return true;
    const holdings = s.ledger.holdings, from = addDays(s.references[holdings[0]?.symbol]?.[0]?.date ?? last, -45);
    const sessions = await this.market.sessions(from, completed);
    if (!sessions.length || sessions.at(-1)! < completed) throw new NotYet(`waiting for the daily candles of ${completed}`);
    const first = s.lastTradeDate && s.lastTradeDate > last ? s.lastTradeDate : addDays(last, 1), todo = sessions.filter(d => d >= first);
    const series = await this.heldCandles(from, completed, true), feed = await this.feed(now), today = istDate(now);
    const news = new Map(this.store.get().ledger.holdings.map(h => [h.symbol, announced(feed, h.symbol, this.store.get().instruments[h.symbol])]));
    const events = new Map([...news].map(([symbol, list]) => [symbol, cashEvents(list, bars(series.get(symbol) ?? []), today)]));
    const marked = this.store.transaction(x => {
      this.applyActions(x, series, completed);
      for (const date of todo) {
        for (const h of x.ledger.holdings) this.credit(x, h, events.get(h.symbol) ?? [], date);
        const closeOf = (symbol: string) => series.get(symbol)?.find(c => dateOf(c) === date)?.close;
        const equity = markToMarket(x.ledger, symbol => this.believable(x, symbol, closeOf(symbol), date, news.get(symbol) ?? [], feed), date);
        x.peakEquity = Math.max(x.peakEquity, equity);
        x.equity.push({ date, equity, cash: x.ledger.cash, drawdownPct: (1 - equity / x.peakEquity) * 100 });
        for (const h of applyProtections(x.ledger, date, cfg)) this.store.log('TRADE', `${h.symbol} will be sold at the next open. ${h.exitPending!.reason}`);
      }
      for (const h of [...x.ledger.holdings]) {
        if (x.gaps[h.symbol] || sessions.filter(d => d > h.lastPriceDate).length < DELISTED_AFTER) continue;
        const { symbol, lastPriceDate } = h, reason = `No trade since ${lastPriceDate}: conservatively written off as delisted; no sale proceeds assumed`;
        const f = writeOff(x.ledger, symbol, completed, reason);
        x.decisions.push({ id: `${completed}:DELISTED:SELL:${symbol}`, planId: `${completed}:DELISTED`, date: completed, side: 'SELL', symbol, status: 'FILLED', quantity: f.quantity, referencePrice: 0, price: 0, value: 0, charges: 0, slippage: 0, reason, at: new Date().toISOString() });
        this.store.log('TRADE', `PAPER SELL ${symbol} FILLED ${f.quantity} @ 0.00, charges 0.00. ${reason}`);
      }
      this.remember(x, series, completed);
      return x.equity.at(-1)!;
    });
    this.live.clear();
    if (todo.length) this.store.log('INFO', `${marked.date}: portfolio ${marked.equity.toFixed(2)}, cash ${marked.cash.toFixed(2)}, drawdown ${marked.drawdownPct.toFixed(2)}%${todo.length > 1 ? ` (${todo.length} sessions valued)` : ''}`, 'summary');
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
  /** Credits dividends and the value of rights and demerged businesses, once each, to shares held before the ex-date. */
  private credit(s: MomentumState, h: Holding, events: readonly DatedEvent[], upTo: string) {
    const groups = new Map<string, DatedEvent[]>();
    for (const e of events) if (e.date <= upTo && e.ex > h.entryDate) groups.set(`${e.ex}|${e.kind}`, [...(groups.get(`${e.ex}|${e.kind}`) ?? []), e]);
    for (const [key, list] of groups) {
      if (h.applied?.includes(key)) continue;
      const cash = list.reduce((a, e) => a + e.cash, 0), priceFactor = list.reduce((a, e) => a * e.priceFactor, 1), what = { DIVIDEND: 'dividend', RIGHTS: 'value of the rights', DEMERGER: 'value of the demerged business' }[list[0].kind as 'DIVIDEND' | 'RIGHTS' | 'DEMERGER'];
      const done = applyCorporateAction(s.ledger, h.symbol, { shareRatio: 1, cash, priceFactor }, h.lastPrice)!, text = `${h.symbol}: ${what}, ₹${cash.toFixed(2)} on ${done.before} shares = ₹${done.cash.toFixed(2)} credited (ex-date ${list[0].ex}: ${list.map(e => e.subject).join('; ')})`;
      (h.applied ??= []).push(key);
      s.corporateActions.push({ date: list[0].date, symbol: h.symbol, text }); this.store.log('TRADE', text);
    }
  }

  /**
   * Why a price of a holding cannot be taken at face value; undefined if it can. A fall counts at
   * once when NSE's announcements of that day show no corporate action behind it: it is a real loss.
   */
  private doubt(h: Holding, price: number, date: string, news: readonly Announcement[], feed?: ActionFeed): { text: string; split?: boolean } | undefined {
    const move = price / h.lastPrice, ratio = shareMultiple(news, h.lastPriceDate, date, true);
    if (ratio !== 1 && Math.abs(Math.log(move)) > Math.abs(Math.log(move * ratio))) return { text: 'a split or bonus is not in the Upstox history yet', split: true };
    if (Math.abs(move - 1) <= DOUBTFUL_JUMP || (move < 1 && feed && feed.asOf >= date)) return undefined;
    return { text: `unexplained move from ${h.lastPrice.toFixed(2)} to ${price}` };
  }
  /** The close to value a holding at, or undefined to keep the previous price for now. */
  private believable(s: MomentumState, symbol: string, close: number | undefined, date: string, news: readonly Announcement[], feed?: ActionFeed) {
    const h = s.ledger.holdings.find(x => x.symbol === symbol)!;
    if (!close) return undefined;
    const doubt = this.doubt(h, close, date, news, feed), change = `${((close / h.lastPrice - 1) * 100).toFixed(0)}%`;
    if (!doubt) {
      delete s.gaps[symbol];
      if (Math.abs(close / h.lastPrice - 1) > DOUBTFUL_JUMP) this.store.log('WARN', `${symbol} closed ${date} at ${close}, ${change} from ${h.lastPrice.toFixed(2)}. NSE lists no corporate action for it: counted as a real loss`);
      return close;
    }
    const seen = (s.gaps[symbol] ?? 0) + 1;
    if (doubt.split || seen <= DOUBT_SESSIONS) { s.gaps[symbol] = seen; this.store.log('WARN', `${symbol} closed ${date} at ${close}, ${change} from ${h.lastPrice.toFixed(2)}. Valued at the old price until this is explained: ${doubt.text} (session ${seen})`); return undefined; }
    delete s.gaps[symbol];
    const text = `${symbol}: price change from ${h.lastPrice.toFixed(2)} to ${close} accepted without an explanation`;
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
    // Upstox candles are not adjusted for demergers and rights. Ranking without NSE's list would misplace those stocks.
    const feed = await this.market.actions(now), today = istDate(now);
    const universe = await this.market.universe(now);
    this.adoptRenames(universe.stocks);
    this.activity = `Ranking ${universe.stocks.length} stocks on the close of ${signal}`;

    const series: StockSeries[] = [], failed: string[] = [], rejected: { symbol: string; reason: string; current: boolean }[] = [], warnings: Record<string, string> = {}, queue = [...universe.stocks];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let stock = queue.shift(); stock; stock = queue.shift()) {
        try {
          const candles = bars(await this.market.candles(stock.key, from, signal)), events = cashEvents(announced(feed, stock.symbol, stock.key), candles, today);
          const s = alignSeries(stock.symbol, sessions, adjustCloses(candles.map(c => ({ ...c, turnover: c.close * (c.volume || 0) })), events));
          const jump = s.closes.findIndex((c, i) => i > 0 && c && s.closes[i - 1] && Math.abs(c / s.closes[i - 1]! - 1) > DOUBTFUL_JUMP);
          if (jump > 0) { const reason = `Unexplained ${((s.closes[jump]! / s.closes[jump - 1]! - 1) * 100).toFixed(0)}% move on ${sessions[jump]}`; warnings[stock.symbol] = reason; rejected.push({ symbol: stock.symbol, reason, current: !!s.closes.at(-1) }); continue; }
          series.push(s);
        } catch { failed.push(stock.symbol); }
      }
    }));
    const held = this.store.get().ledger.holdings.map(h => h.symbol), total = universe.stocks.length, heldFailed = failed.filter(x => held.includes(x)), heldRejected = rejected.filter(x => held.includes(x.symbol));
    // A holding without data would look like a stock that left the top 10.
    if (heldFailed.length) throw new Error(`no candles for the holding(s) ${heldFailed.join(', ')}`);
    if (heldRejected.length) throw new Error(`unexplained price move for the holding(s) ${heldRejected.map(x => x.symbol).join(', ')}; rebalance refused`);
    const covered = series.length + rejected.length;
    if (covered < total * cfg.minCoveragePct) throw new Error(`candles for only ${covered} of ${total} stocks`);
    const current = series.filter(s => s.closes.at(-1)).length + rejected.filter(x => x.current).length;
    if (current < total * cfg.minCoveragePct) throw new NotYet(`only ${current} of ${total} stocks have their ${signal} candle`);

    series.sort((a, b) => a.symbol.localeCompare(b.symbol));
    const result = rankStocks(sessions, series, cfg), ranking: StoredRanking = { ...result, universe: total, excluded: [...result.excluded, ...rejected.map(({ symbol, reason }) => ({ symbol, reason })), ...failed.map(symbol => ({ symbol, reason: 'No candles from Upstox' }))], warnings, createdAt: new Date().toISOString() };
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
    const held = s.ledger.holdings.map(h => h.symbol), orders = !!plan || s.ledger.holdings.some(h => h.exitPending) || s.pendingBuys.length > 0;
    const symbols = [...new Set([...held, ...(plan?.selected.map(p => p.symbol) ?? []), ...s.pendingBuys.map(p => p.symbol)])];
    if (!symbols.length) { this.activity = this.idleText(); return; }
    if (!this.market.connected()) { this.say(`Upstox login needed (/api/auth/login)${orders ? ': planned virtual orders are waiting for prices' : ' for live prices'}`, orders ? 'WARN' : 'INFO'); return; }

    const raw = await this.market.quotes(symbols.map(x => s.instruments[x]).filter(Boolean)), quotes = new Map<string, QuoteSnapshot>();
    for (const symbol of symbols) if (orders && !raw[s.instruments[symbol]]) { const key = await this.newKey(symbol, date); if (key) Object.assign(raw, await this.market.quotes([key])); }
    for (const symbol of symbols) { const q = raw[this.store.get().instruments[symbol]]; if (q?.tradeTime && istDate(new Date(q.tradeTime)) === date) quotes.set(symbol, q); }
    const feed = held.length ? await this.feed(now) : undefined, news = (symbol: string) => announced(feed, symbol, this.store.get().instruments[symbol]);
    // Today's splits, dividends and demergers come before anything is valued, sized or sold.
    let checked = !held.length || this.doneToday.has(`${date}:actions`);
    if (!checked && await this.attempt('opening actions', now, 2, () => this.openingActions(date, settled, quotes, feed))) { this.doneToday.add(`${date}:actions`); checked = true; }
    for (const h of this.store.get().ledger.holdings) { const q = quotes.get(h.symbol); if (q && !this.doubt(h, q.price, date, news(h.symbol), feed)) this.live.set(h.symbol, { price: q.price, at: q.tradeTime! }); else this.live.delete(h.symbol); }
    const halted = this.haltReason();
    if (halted) { this.activity = `Execution is halted: ${halted}`; return; }
    if (!orders) { this.activity = this.idleText(); return; }

    if (s.attempt?.date !== date) this.store.transaction(x => { x.attempt = { date, at: now.toISOString() }; });
    const opened = minutesOf(cfg.marketOpen), firstTry = minutesOf(istTime(new Date(this.store.get().attempt!.at))), waited = minutesOf(istTime(now)) - Math.max(opened, firstTry), patient = waited < cfg.quoteWaitMinutes;
    if (!settled && patient) { this.say('Virtual orders are waiting for the valuation of the previous session'); return; }
    if (!checked && patient) { this.say('Virtual orders are waiting for the corporate-action check of the holdings'); return; }

    // Orders that were not ready with a login before the open could not have had the opening price.
    const atOpen = this.store.get().armed === date && firstTry - opened <= OPEN_GRACE_MINUTES, selected = new Set(plan?.selected.map(p => p.symbol)), problems = new Map<string, string>(), usable = new Map<string, Quote>();
    for (const symbol of symbols) {
      const q = quotes.get(symbol), h = this.store.get().ledger.holdings.find(x => x.symbol === symbol);
      if (!q) { problems.set(symbol, 'no trade today'); continue; }
      if (q.bid && q.ask) { const spread = (q.ask - q.bid) / ((q.ask + q.bid) / 2); if (spread > cfg.maxBidAskSpreadPct) { problems.set(symbol, `bid/ask spread ${(spread * 100).toFixed(2)}% exceeds ${(cfg.maxBidAskSpreadPct * 100).toFixed(2)}%`); continue; } }
      const blocked = q.bid && !q.ask ? 'BUY' as const : q.ask && !q.bid ? 'SELL' as const : undefined, wasBlocked = `${date}:blocked:${symbol}`;
      if (blocked) this.doneToday.add(wasBlocked);
      // A stock that was locked at its price limit could not have been traded at the open.
      const official = atOpen && q.open && !this.doneToday.has(wasBlocked) ? q.open : undefined, price = official ?? q.price;
      if (!official && (now.getTime() - Date.parse(q.tradeTime!)) / 1000 > cfg.maxQuoteAgeSeconds) { problems.set(symbol, 'last trade is too old'); continue; }
      const doubt = h && this.doubt(h, price, date, news(symbol), feed); if (doubt) { problems.set(symbol, doubt.text); continue; }
      usable.set(symbol, { price, source: official ? 'Opening price' : 'Last traded price (no fill at the open)', ...(blocked ? { blocked } : {}) });
      if (blocked && (blocked === 'BUY') === selected.has(symbol)) problems.set(symbol, 'locked at a price limit');
    }
    const needed = plan ? symbols : [...new Set([...held.filter(x => s.ledger.holdings.find(h => h.symbol === x)!.exitPending), ...s.pendingBuys.map(p => p.symbol)])], open = needed.filter(x => problems.has(x));
    if (open.length && patient) { this.say(`Waiting for ${open.map(x => `${x} (${problems.get(x)})`).join(', ')}; the other virtual orders keep their ${atOpen ? 'opening' : 'current'} price`); return; }
    // Most prices missing means the feed is broken, not that the stocks did not trade.
    if (open.length > needed.length / 2 && needed.length > 1) { this.say(`Prices are missing for ${open.length} of ${needed.length} stocks: nothing is traded until the feed recovers`); return; }
    if (!plan && !needed.some(x => usable.has(x) && usable.get(x)!.blocked !== 'SELL')) { this.say(`No usable price yet for ${needed.join(', ')}`); return; }
    this.execute(plan?.id, date, now, symbol => usable.get(symbol), quotes, cfg);
  }

  /** Once per session, before the orders: splits Upstox has restated, and events whose ex-date is today. */
  private async openingActions(date: string, settled: boolean, quotes: Map<string, QuoteSnapshot>, feed?: ActionFeed) {
    const s = this.store.get(), series = await this.heldCandles(addDays(s.references[s.ledger.holdings[0].symbol]?.[0]?.date ?? date, -30), addDays(date, -1), false);
    this.store.transaction(x => {
      this.applyActions(x, series, date);
      // Yesterday must be valued first, or its close would be compared with a price after the event.
      if (settled) for (const h of x.ledger.holdings) {
        const q = quotes.get(h.symbol), list = announced(feed, h.symbol, x.instruments[h.symbol]);
        if (q?.open) this.credit(x, h, cashEvents(list, [...bars(series.get(h.symbol) ?? []), { date, open: q.open, close: q.price }], date), date);
      }
    });
    if (!feed) throw new Error('NSE corporate actions unavailable');
    if (!settled) throw new NotYet('the previous session is not valued yet');
    const waiting = this.store.get().ledger.holdings.filter(h => !quotes.get(h.symbol)?.open && announced(feed, h.symbol, s.instruments[h.symbol]).some(a => a.ex === date)).map(h => h.symbol);
    if (waiting.length) throw new NotYet(`no opening price yet for ${waiting.join(', ')}, which has a corporate action today`);
  }

  /** Books the virtual orders. One transaction: either all of it is on disk or none of it happened. */
  private execute(planId: string | undefined, date: string, now: Date, quoteOf: (symbol: string) => Quote | undefined, quotes: Map<string, QuoteSnapshot>, cfg: MomentumConfig) {
    let fault: string | undefined;
    const done = this.guarded(() => this.store.transaction(x => {
      let decisions: Decision[];
      const before = new Set(x.ledger.holdings.map(h => h.symbol));
      if (planId) {
        const plan = x.plan!;
        if (plan.id !== planId || plan.status !== 'PENDING' || x.executed.includes(planId)) return [];
        if (!x.equity.length) x.equity.push({ date: plan.signalDate, equity: x.ledger.cash, cash: x.ledger.cash, drawdownPct: 0 });
        decisions = rebalance(x.ledger, plan.id, plan.selected, symbol => plan.places[symbol] ?? 'not ranked', quoteOf, date, cfg);
        x.executed.push(plan.id); x.lastSignal = plan.due; plan.status = 'EXECUTED'; plan.executedAt = now.toISOString(); plan.executionDate = date;
        x.pendingBuys = decisions.filter(d => d.side !== 'SELL' && d.status !== 'FILLED' && d.targetValue && !/one share/.test(d.reason)).map(d => ({ planId: plan.id, symbol: d.symbol, rank: plan.selected.find(p => p.symbol === d.symbol)!.rank, score: plan.selected.find(p => p.symbol === d.symbol)!.score, targetValue: d.targetValue!, since: date, reason: d.reason } as PendingPurchase));
      } else {
        const protectedSymbols = new Set(x.ledger.holdings.filter(h => h.exitPending).map(h => h.symbol));
        if (x.ledger.holdings.some(h => h.exitPending?.kind === 'PORTFOLIO_PROTECTION')) x.pendingBuys = [];
        else x.pendingBuys = x.pendingBuys.filter(p => !protectedSymbols.has(p.symbol));
        decisions = executePendingExits(x.ledger, `${date}:EXIT`, quoteOf, date, cfg);
        const retried = executePendingPurchases(x.ledger, x.pendingBuys, quoteOf, date, cfg); decisions.push(...retried.decisions); x.pendingBuys = retried.remaining;
      }
      const seen = new Set(x.decisions.map(d => d.id)); if (decisions.some(d => seen.has(d.id))) throw new Error('duplicate virtual order refused');
      for (const d of decisions) d.at = now.toISOString();
      x.decisions.push(...decisions); x.lastTradeDate = date;
      for (const h of x.ledger.holdings) if (!before.has(h.symbol)) { const q = quotes.get(h.symbol)!; x.references[h.symbol] = q.open ? [{ date, open: q.open }] : []; }
      fault = ledgerFault(x.ledger); if (fault) throw new Error(fault);
      return decisions;
    }), () => fault);
    for (const d of done) this.store.log('TRADE', `PAPER ${d.side} ${d.symbol} ${d.status}${d.status === 'FILLED' ? ` ${d.quantity} @ ${d.price!.toFixed(2)}, charges ${d.charges!.toFixed(2)}` : ''}. ${d.reason}`);
    this.activity = this.idleText();
  }

  /** An accounting fault discards the whole transaction and halts execution; any other error is retried as usual. */
  private guarded<T>(job: () => T, fault: () => string | undefined) {
    try { return job(); } catch (error) { if (fault()) this.halt(`virtual orders were discarded because ${fault()}`); throw error; }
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
    const s = this.store.get(), next = this.nextDates(), halted = this.haltReason();
    if (halted) return `Execution is halted: ${halted}`;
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
      active: true, paperOnly: true, halt: this.haltReason() ? { reason: this.haltReason(), since: s.halt?.since, byConfig: !s.halt || this.haltReason() !== s.halt.reason } : undefined, summary: describeMomentumConfig(cfg), activity: this.activity, problems: [...this.problems].map(([step, p]) => ({ step, ...p })), connected: this.market.connected(), autoStart: process.env.AUTO_START === 'true', today,
      money: {
        initialCapital: l.initialCapital, cash: l.cash, equity, invested, holdingsValue: value, realizedNet: l.realizedNet, unrealized: value - invested, netProfit: equity - l.initialCapital, netProfitPct: (equity / l.initialCapital - 1) * 100,
        // Before brokerage, taxes and fees. Slippage is part of the fill prices and so of both figures.
        grossProfit: equity - l.initialCapital + l.charges, charges: l.charges, slippage: l.slippage, dividends: l.income, drawdownPct: drawdown, maxDrawdownPct: Math.max(drawdown, ...s.equity.map(p => p.drawdownPct), 0),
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
