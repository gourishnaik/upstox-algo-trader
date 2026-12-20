/**
 * Virtual portfolio: cash, whole-share holdings, costs and rebalancing. Pure (no I/O, no clock);
 * the paper engine and the backtest run exactly this code. Nothing here can reach a broker.
 *
 * Accounting identity, checked by tests after every operation:
 *   cash + sum(holding.cost + holding.entryCharges) = initial capital + realizedNet
 */
import { estimateCharges } from '../../core/charges';
import { Side } from '../../domain';
import { MomentumConfig } from '../momentum.config';

export type ExitKind = 'REBALANCE_EXIT' | 'STOP_LOSS' | 'TRAILING_STOP' | 'TAKE_PROFIT' | 'PORTFOLIO_PROTECTION' | 'DELISTED';

export interface Holding {
  symbol: string;
  quantity: number;
  /** Paid for the shares still held, and the buy charges that belong to them. */
  cost: number;
  entryCharges: number;
  entryDate: string;
  lastPrice: number;
  lastPriceDate: string;
  highestClose: number;
  /** Totals since the position was opened, for the trade record. */
  bought: number; boughtValue: number; sold: number; soldValue: number; charges: number; income: number; realizedNet: number;
  /** Sell at the next session with a price: a risk exit, or a rebalance sale that found no price. */
  exitPending?: { kind: ExitKind; reason: string; since: string };
  /** Dividends, rights and demergers already credited, as `ex-date|kind`, so none is paid twice. */
  applied?: string[];
}
export interface ClosedTrade {
  symbol: string; entryDate: string; exitDate: string; bought: number; averageBuy: number; averageSell: number;
  grossPnl: number; income: number; charges: number; netPnl: number; returnPct: number; exit: ExitKind; reason: string;
}
export interface Ledger {
  initialCapital: number; cash: number; holdings: Holding[]; trades: ClosedTrade[];
  realizedNet: number; charges: number; slippage: number; income: number; turnover: number;
  /** Equity peak for the optional portfolio protection; restarts after it has sold everything. */
  protectionPeak: number;
}
export type DecisionStatus = 'FILLED' | 'HELD' | 'SKIPPED';
/** One line of the decision log: every buy, sell, hold and skip with its reason. */
export interface Decision {
  id: string; planId: string; date: string; side: Side | 'HOLD'; symbol: string; status: DecisionStatus; quantity: number;
  referencePrice?: number; price?: number; value?: number; charges?: number; slippage?: number; targetValue?: number; reason: string; priceSource?: string; at?: string;
}
export interface PendingPurchase extends Selected { planId: string; targetValue: number; since: string; reason: string; lastAttempt?: string; }
/** `blocked`: the side with nobody to trade against, because the stock is locked at a price limit. */
export interface Quote { price: number; source?: string; blocked?: Side; }
export type QuoteOf = (symbol: string) => Quote | undefined;
export interface Selected { symbol: string; rank: number; score: number; }

export const newLedger = (capital: number): Ledger => ({ initialCapital: capital, cash: capital, holdings: [], trades: [], realizedNet: 0, charges: 0, slippage: 0, income: 0, turnover: 0, protectionPeak: capital });
export const holdingOf = (l: Ledger, symbol: string) => l.holdings.find(h => h.symbol === symbol);
export const investedValue = (l: Ledger) => l.holdings.reduce((sum, h) => sum + h.quantity * h.lastPrice, 0);
export const equityOf = (l: Ledger) => l.cash + investedValue(l);
const inr = (x: number) => `₹${x.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function fillPrice(side: Side, price: number, cfg: Pick<MomentumConfig, 'slippagePct'>) { return price * (side === 'BUY' ? 1 + cfg.slippagePct : 1 - cfg.slippagePct); }

/** Largest whole quantity up to `wanted` whose cost including charges fits the cash. */
export function affordable(wanted: number, fill: number, cash: number, cfg: MomentumConfig) {
  let q = Math.min(wanted, Math.floor(cash / fill));
  while (q > 0 && q * fill + estimateCharges('BUY', fill, q, cfg.charges).total > cash) q--;
  return Math.max(0, q);
}

export function buy(l: Ledger, symbol: string, quantity: number, price: number, date: string, cfg: MomentumConfig) {
  const fill = fillPrice('BUY', price, cfg), value = fill * quantity, charges = estimateCharges('BUY', fill, quantity, cfg.charges).total;
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error(`Invalid buy quantity ${quantity} for ${symbol}`);
  if (value + charges > l.cash + 1e-6) throw new Error(`Buy of ${symbol} needs ${inr(value + charges)} but only ${inr(l.cash)} is available: no leverage`);
  let h = holdingOf(l, symbol);
  if (!h) { h = { symbol, quantity: 0, cost: 0, entryCharges: 0, entryDate: date, lastPrice: price, lastPriceDate: date, highestClose: price, bought: 0, boughtValue: 0, sold: 0, soldValue: 0, charges: 0, income: 0, realizedNet: 0 }; l.holdings.push(h); }
  h.quantity += quantity; h.cost += value; h.entryCharges += charges; h.bought += quantity; h.boughtValue += value; h.charges += charges; h.lastPrice = price; h.lastPriceDate = date;
  const slippage = (fill - price) * quantity;
  l.cash -= value + charges; l.charges += charges; l.slippage += slippage; l.turnover += value;
  return { fill, value, charges, slippage };
}

export function sell(l: Ledger, symbol: string, quantity: number, price: number, date: string, cfg: MomentumConfig, exit: ExitKind, reason: string) {
  const h = holdingOf(l, symbol);
  if (!h) throw new Error(`${symbol} is not held`);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > h.quantity) throw new Error(`Invalid sell quantity ${quantity} for ${symbol}: ${h.quantity} held, no short selling`);
  const fill = fillPrice('SELL', price, cfg), value = fill * quantity, charges = estimateCharges('SELL', fill, quantity, cfg.charges).total, share = quantity / h.quantity;
  const cost = h.cost * share, entryCharges = h.entryCharges * share, net = value - charges - cost - entryCharges, slippage = (price - fill) * quantity;
  h.quantity -= quantity; h.cost -= cost; h.entryCharges -= entryCharges; h.sold += quantity; h.soldValue += value; h.charges += charges; h.realizedNet += net; h.lastPrice = price; h.lastPriceDate = date;
  l.cash += value - charges; l.realizedNet += net; l.charges += charges; l.slippage += slippage; l.turnover += value;
  if (h.quantity === 0) {
    l.holdings = l.holdings.filter(x => x !== h);
    l.trades.push({ symbol, entryDate: h.entryDate, exitDate: date, bought: h.bought, averageBuy: h.boughtValue / h.bought, averageSell: h.soldValue / h.sold, grossPnl: h.realizedNet + h.charges - h.income, income: h.income, charges: h.charges, netPnl: h.realizedNet, returnPct: (h.realizedNet / h.boughtValue) * 100, exit, reason });
  }
  return { fill, value, charges, slippage };
}

/** Conservatively closes an untradeable holding for no proceeds; no imaginary last-price cash. */
export function writeOff(l: Ledger, symbol: string, date: string, reason: string) {
  const h = holdingOf(l, symbol); if (!h) throw new Error(`${symbol} is not held`);
  const quantity = h.quantity, cost = h.cost + h.entryCharges, net = -cost;
  h.sold += quantity; h.soldValue += 0; h.realizedNet += net;
  l.holdings = l.holdings.filter(x => x !== h); l.realizedNet += net;
  l.trades.push({ symbol, entryDate: h.entryDate, exitDate: date, bought: h.bought, averageBuy: h.boughtValue / h.bought, averageSell: 0, grossPnl: net + h.charges - h.income, income: h.income, charges: h.charges, netPnl: h.realizedNet, returnPct: (h.realizedNet / h.boughtValue) * 100, exit: 'DELISTED', reason });
  return { quantity, net };
}

/**
 * Applies a corporate action to a holding: `shareRatio` new shares per old one, `cash` per old
 * share. Fractional shares are paid out in cash at `price` (per new share).
 */
export function applyCorporateAction(l: Ledger, symbol: string, a: { shareRatio: number; cash: number; priceFactor: number }, price: number) {
  const h = holdingOf(l, symbol); if (!h) return undefined;
  const before = h.quantity, exact = before * a.shareRatio, whole = Math.floor(exact + 1e-9), fraction = Math.max(0, exact - whole);
  const fractionCost = exact > 0 ? (h.cost + h.entryCharges) * (fraction / exact) : 0, keep = exact > 0 ? 1 - fraction / exact : 1;
  const income = before * a.cash, payout = fraction * price;
  h.cost *= keep; h.entryCharges *= keep; h.quantity = whole; h.bought *= a.shareRatio; h.sold *= a.shareRatio;
  h.lastPrice *= a.priceFactor; h.highestClose *= a.priceFactor; h.income += income; h.realizedNet += income + payout - fractionCost;
  l.cash += income + payout; l.income += income; l.realizedNet += income + payout - fractionCost;
  if (h.quantity === 0) l.holdings = l.holdings.filter(x => x !== h);
  return { before, after: whole, cash: income + payout };
}

/** Cash and purchase costs must add up to the capital plus realised profit. Returns what is wrong, if anything. */
export function ledgerFault(l: Ledger) {
  const gap = l.cash + l.holdings.reduce((a, h) => a + h.cost + h.entryCharges, 0) - l.initialCapital - l.realizedNet;
  if (!Number.isFinite(gap) || Math.abs(gap) > 0.5) return `the books do not add up (difference ${inr(gap)})`;
  if (l.cash < -0.01) return `cash would be negative (${inr(l.cash)})`;
  const bad = l.holdings.find(h => !Number.isInteger(h.quantity) || h.quantity < 1 || !(h.lastPrice > 0));
  return bad ? `${bad.symbol} has an impossible quantity or price` : undefined;
}

const decisionId = (planId: string, side: string, symbol: string) => `${planId}:${side}:${symbol}`;

/**
 * One rebalance, sells first, then buys in rank order. Each selected stock is sized to an equal
 * part of the equity at the given prices, rounded down to whole shares. Prices missing here are
 * final for the day: a sale without a price stays pending, a purchase is skipped.
 */
export function rebalance(l: Ledger, planId: string, selected: Selected[], rankOf: (symbol: string) => string, quote: QuoteOf, date: string, cfg: MomentumConfig): Decision[] {
  const out: Decision[] = [];
  if (!selected.length) return out;
  // Redeploying from cash after the portfolio protection sold everything starts a new peak.
  if (!l.holdings.length) l.protectionPeak = l.cash;
  const base = (side: Decision['side'], symbol: string) => ({ id: decisionId(planId, side, symbol), planId, date, side, symbol });
  for (const h of l.holdings) { const q = quote(h.symbol); if (q) { h.lastPrice = q.price; h.lastPriceDate = date; } delete h.exitPending; }
  const target = equityOf(l) / selected.length, chosen = new Map(selected.map(s => [s.symbol, s]));
  const wanted = (price: number) => Math.floor(target / price + 1e-9);

  for (const h of [...l.holdings]) {
    const q = quote(h.symbol), keep = chosen.get(h.symbol);
    if (!keep) {
      const reason = `Out of the top ${cfg.maxStocks}: ${rankOf(h.symbol)}`;
      if (!q || q.blocked === 'SELL') { h.exitPending = { kind: 'REBALANCE_EXIT', reason, since: date }; out.push({ ...base('SELL', h.symbol), status: 'SKIPPED', quantity: h.quantity, reason: `${reason}. ${q ? 'No buyers (locked at the lower price limit)' : 'No usable market price today'}; the sale is retried every session` }); continue; }
      const quantity = h.quantity, f = sell(l, h.symbol, quantity, q.price, date, cfg, 'REBALANCE_EXIT', reason);
      out.push({ ...base('SELL', h.symbol), status: 'FILLED', quantity, referencePrice: q.price, price: f.fill, value: f.value, charges: f.charges, slippage: f.slippage, priceSource: q.source, reason });
    } else if (q && q.blocked !== 'SELL' && wanted(q.price) < h.quantity) {
      const left = wanted(q.price), quantity = h.quantity - left, reason = left > 0 ? `Trim to equal weight: ${h.quantity} to ${left} shares (target ${inr(target)}, rank ${keep.rank})` : `One share (${inr(q.price)}) costs more than the equal-weight target ${inr(target)}`;
      const f = sell(l, h.symbol, quantity, q.price, date, cfg, 'REBALANCE_EXIT', reason);
      out.push({ ...base('SELL', h.symbol), status: 'FILLED', quantity, referencePrice: q.price, price: f.fill, value: f.value, charges: f.charges, slippage: f.slippage, priceSource: q.source, reason });
    }
  }
  for (const s of [...selected].sort((a, b) => a.rank - b.rank)) {
    const h = holdingOf(l, s.symbol), q = quote(s.symbol), held = h?.quantity ?? 0;
    if (!q) { out.push({ ...base(h ? 'HOLD' : 'BUY', s.symbol), status: h ? 'HELD' : 'SKIPPED', quantity: held, targetValue: target, reason: h ? `Rank ${s.rank}: kept unchanged, no usable market price to adjust it` : `Rank ${s.rank}, but no usable market price during the session` }); continue; }
    const desired = wanted(q.price), need = desired - held;
    if (desired === 0) { if (!out.some(d => d.symbol === s.symbol)) out.push({ ...base('BUY', s.symbol), status: 'SKIPPED', quantity: 0, referencePrice: q.price, reason: `Rank ${s.rank}, but one share (${inr(q.price)}) costs more than the equal-weight target ${inr(target)}` }); continue; }
    if (need <= 0) { if (!out.some(d => d.symbol === s.symbol)) out.push({ ...base('HOLD', s.symbol), status: 'HELD', quantity: held, referencePrice: q.price, reason: `Rank ${s.rank}: stays in the top ${cfg.maxStocks}, already at equal weight` }); continue; }
    if (q.blocked === 'BUY') { out.push({ ...base(h ? 'HOLD' : 'BUY', s.symbol), status: h ? 'HELD' : 'SKIPPED', quantity: held, referencePrice: q.price, targetValue: target, reason: `Rank ${s.rank}, but there are no sellers (locked at the upper price limit)` }); continue; }
    const quantity = affordable(need, fillPrice('BUY', q.price, cfg), l.cash, cfg);
    if (quantity < 1) { out.push({ ...base(h ? 'HOLD' : 'BUY', s.symbol), status: h ? 'HELD' : 'SKIPPED', quantity: held, referencePrice: q.price, targetValue: target, reason: `Rank ${s.rank}: not enough cash for ${h ? 'another' : 'one'} share after charges (${inr(l.cash)} left)` }); continue; }
    const f = buy(l, s.symbol, quantity, q.price, date, cfg);
    out.push({ ...base('BUY', s.symbol), status: 'FILLED', quantity, referencePrice: q.price, price: f.fill, value: f.value, charges: f.charges, slippage: f.slippage, priceSource: q.source, reason: `${h ? `Top up to equal weight: ${held} to ${held + quantity} shares` : `New in the top ${cfg.maxStocks}`} (rank ${s.rank}, score ${s.score.toFixed(2)}, target ${inr(target)})${quantity < need ? `; ${need - quantity} fewer share(s) for lack of cash` : ''}` });
  }
  return out;
}

/** Retries only purchases skipped by a completed rebalance; never rebalances successful holdings. */
export function executePendingPurchases(l: Ledger, pending: PendingPurchase[], quote: QuoteOf, date: string, cfg: MomentumConfig) {
  const decisions: Decision[] = [], remaining: PendingPurchase[] = [];
  for (const p of pending) {
    if (p.lastAttempt === date) { remaining.push(p); continue; }
    const q = quote(p.symbol), held = holdingOf(l, p.symbol)?.quantity ?? 0;
    if (!q || q.blocked === 'BUY') { remaining.push(p); continue; }
    const desired = Math.floor(p.targetValue / q.price + 1e-9), need = desired - held;
    if (need <= 0) continue;
    const quantity = affordable(need, fillPrice('BUY', q.price, cfg), l.cash, cfg);
    if (quantity < 1) { remaining.push({ ...p, lastAttempt: date }); continue; }
    const f = buy(l, p.symbol, quantity, q.price, date, cfg);
    decisions.push({ id: `${p.planId}:RETRY:${date}:BUY:${p.symbol}`, planId: p.planId, date, side: 'BUY', symbol: p.symbol, status: 'FILLED', quantity, referencePrice: q.price, price: f.fill, value: f.value, charges: f.charges, slippage: f.slippage, targetValue: p.targetValue, priceSource: q.source, reason: `Retry of skipped rank ${p.rank} purchase from ${p.since}. ${p.reason}` });
  }
  return { decisions, remaining };
}

/** Sells holdings marked for exit. Stocks without a price stay marked. */
export function executePendingExits(l: Ledger, planId: string, quote: QuoteOf, date: string, cfg: MomentumConfig): Decision[] {
  const out: Decision[] = [];
  for (const h of l.holdings.filter(x => x.exitPending)) {
    const q = quote(h.symbol), { kind, reason } = h.exitPending!; if (!q || q.blocked === 'SELL') continue;
    const quantity = h.quantity, f = sell(l, h.symbol, quantity, q.price, date, cfg, kind, reason);
    out.push({ id: decisionId(planId, 'SELL', h.symbol), planId, date, side: 'SELL', symbol: h.symbol, status: 'FILLED', quantity, referencePrice: q.price, price: f.fill, value: f.value, charges: f.charges, slippage: f.slippage, priceSource: q.source, reason });
  }
  return out;
}

/** Values holdings at the session's closes. Stocks that did not trade keep their last price. */
export function markToMarket(l: Ledger, closeOf: (symbol: string) => number | undefined, date: string) {
  for (const h of l.holdings) { const c = closeOf(h.symbol); if (c && c > 0) { h.lastPrice = c; h.lastPriceDate = date; h.highestClose = Math.max(h.highestClose, c); } }
  return equityOf(l);
}

/**
 * Optional protections, all off by default. Checked on closing prices; a triggered exit sells at
 * the next session's open and the cash waits for the next rebalance, which overrides open exits.
 */
export function applyProtections(l: Ledger, date: string, cfg: MomentumConfig): Holding[] {
  const marked: Holding[] = [], equity = equityOf(l);
  const mark = (h: Holding, kind: ExitKind, reason: string) => { if (!h.exitPending) { h.exitPending = { kind, reason, since: date }; marked.push(h); } };
  l.protectionPeak = Math.max(l.protectionPeak, equity);
  const drawdown = l.protectionPeak > 0 ? 1 - equity / l.protectionPeak : 0;
  if (cfg.portfolioProtectionEnabled && l.holdings.length && drawdown >= cfg.maxPortfolioDrawdownPct) {
    for (const h of l.holdings) mark(h, 'PORTFOLIO_PROTECTION', `Portfolio is ${(drawdown * 100).toFixed(1)}% below its peak (limit ${(cfg.maxPortfolioDrawdownPct * 100).toFixed(1)}%): move to cash until the next rebalance`);
    return marked;
  }
  for (const h of l.holdings) {
    const average = h.cost / h.quantity, change = h.lastPrice / average - 1, fall = 1 - h.lastPrice / h.highestClose;
    if (cfg.stopLossEnabled && change <= -cfg.stopLossPct) mark(h, 'STOP_LOSS', `Close ${inr(h.lastPrice)} is ${(-change * 100).toFixed(1)}% below the average cost (stop ${(cfg.stopLossPct * 100).toFixed(1)}%)`);
    else if (cfg.trailingStopEnabled && fall >= cfg.trailingStopPct) mark(h, 'TRAILING_STOP', `Close ${inr(h.lastPrice)} is ${(fall * 100).toFixed(1)}% below the highest close ${inr(h.highestClose)} (trailing stop ${(cfg.trailingStopPct * 100).toFixed(1)}%)`);
    else if (cfg.takeProfitEnabled && change >= cfg.takeProfitPct) mark(h, 'TAKE_PROFIT', `Close ${inr(h.lastPrice)} is ${(change * 100).toFixed(1)}% above the average cost (target ${(cfg.takeProfitPct * 100).toFixed(1)}%)`);
  }
  return marked;
}
