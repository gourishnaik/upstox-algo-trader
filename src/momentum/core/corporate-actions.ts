/**
 * Corporate actions from NSE's announcements. Pure: the backtest and the paper engine read a
 * subject line with the same parser and so agree on what an event is worth.
 */
export type ActionKind = 'BONUS' | 'SPLIT' | 'RIGHTS' | 'DEMERGER' | 'DIVIDEND';
export interface ActionEffect {
  kind: ActionKind;
  /** Converts earlier prices to the later basis. 1 for an ordinary dividend. */
  priceFactor: number;
  /** Shares held after the event per share held before. */
  shareRatio: number;
  /** Cash per share held before the event: dividend, or the value of rights / a demerged business. */
  cash: number;
  subject: string;
}
/** One announcement. `ex` is the ex-date, YYYY-MM-DD. */
export interface Announcement { symbol: string; isin: string; ex: string; subject: string; face: number; }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const SHARE_SERIES = ['EQ', 'BE', 'BZ'];
/** 07-Sep-2026 to 2026-09-07; undefined for NSE's "-". */
export function isoDate(dmy: string) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec((dmy || '').trim()), month = m ? MONTHS.indexOf(m[2]) + 1 : 0;
  return m && month ? `${m[3]}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}` : undefined;
}
/** Rows of NSE's corporate-actions API, shares only, repeated announcements removed. */
export function readAnnouncements(rows: any[]): Announcement[] {
  const out: Announcement[] = [], seen = new Set<string>();
  for (const a of rows) {
    const ex = isoDate(a.exDate), subject = String(a.subject || '').trim(), key = `${a.symbol}|${ex}|${subject}`;
    if (!ex || !subject || !SHARE_SERIES.includes(a.series) || seen.has(key)) continue;
    seen.add(key); out.push({ symbol: a.symbol, isin: a.isin, ex, subject, face: parseFloat(a.faceVal) || 10 });
  }
  return out;
}

/** What one NSE corporate-action subject means, given the last close before and the first open after. */
export function parseAction(subject: string, face: number, before: number, open: number): ActionEffect[] {
  const text = subject.replace(/\s+/g, ' ').trim(), out: ActionEffect[] = [];
  const bonus = /bonus(?! deben| ncrp| pref)[^0-9]*(\d+)\s*:\s*(\d+)/i.exec(text);
  if (bonus) { const ratio = (Number(bonus[1]) + Number(bonus[2])) / Number(bonus[2]); out.push({ kind: 'BONUS', priceFactor: 1 / ratio, shareRatio: ratio, cash: 0, subject: text }); }
  const split = /(?:spli?t|sub-?\s?division|consolidation).*?r[se]\.?\s*([\d.]+).*?to\s*r[se]\.?\s*([\d.]+)/i.exec(text);
  if (split) { const ratio = parseFloat(split[1]) / parseFloat(split[2]); if (ratio > 0 && ratio !== 1) out.push({ kind: 'SPLIT', priceFactor: 1 / ratio, shareRatio: ratio, cash: 0, subject: text }); }
  const rights = /rights\s*:?\s*(\d+)\s*:\s*(\d+)(.*)/i.exec(text);
  if (rights) {
    const premium = /premium[^0-9]*([\d.]+)/i.exec(rights[3]), issue = premium ? parseFloat(premium[1]) + face : /par/i.test(rights[3]) ? face : undefined;
    if (issue !== undefined && issue < before) {
      const a = Number(rights[1]), b = Number(rights[2]), after = (b * before + a * issue) / (a + b);
      out.push({ kind: 'RIGHTS', priceFactor: after / before, shareRatio: 1, cash: before - after, subject: text });
    }
  }
  // The exchange discovers the post-demerger price in a special pre-open session: the opening price.
  if (!bonus && !split && !rights && /demerg|sc?heme|arrangement|spin|capital reduction/i.test(text) && open / before < (/demerg|spin/i.test(text) ? 0.97 : 0.9)) out.push({ kind: 'DEMERGER', priceFactor: open / before, shareRatio: 1, cash: before - open, subject: text });
  if (/div/i.test(text)) {
    let cash = 0;
    for (const part of text.split(/[+/&](?=\s*[a-z])|\band\b/i)) if (/div/i.test(part) && !/sub-?\s?div/i.test(part)) for (const m of part.matchAll(/r[se]\.?\s*([\d.]+)/gi)) cash += parseFloat(m[1]) || 0;
    // A large special dividend is a return of capital: the exchange adjusts prices for it, ordinary dividends not.
    const special = /special/i.test(text) && cash / before >= 0.05;
    if (cash > 0 && cash < before) out.push({ kind: 'DIVIDEND', priceFactor: special ? 1 - cash / before : 1, shareRatio: 1, cash, subject: text });
  }
  return out;
}

export const changesShareCount = (kind: ActionKind) => kind === 'BONUS' || kind === 'SPLIT';

/** An event placed in a candle series. `cash` is per share on the basis of that series. */
export interface DatedEvent extends ActionEffect { ex: string; /** First session traded on the new basis. */ date: string; }
interface Bar { date: string; open: number; close: number; }

/** Shares that one share before `ex` has become by `asOf` (or just after `ex`, with `after`) through splits and bonuses. */
export function shareMultiple(list: readonly Announcement[], from: string, asOf: string, after = false) {
  const seen = new Set<string>(); let ratio = 1;
  for (const a of list) if ((after ? a.ex > from : a.ex >= from) && a.ex <= asOf) for (const e of parseAction(a.subject, a.face, 1, 1)) {
    const key = `${a.ex}|${e.kind}`; if (!changesShareCount(e.kind) || seen.has(key)) continue;
    seen.add(key); ratio *= e.shareRatio;
  }
  return ratio;
}

/**
 * The rights issues, demergers and dividends of one share inside Upstox candles. Upstox restates
 * past candles for splits and bonuses and for nothing else, so amounts in rupees per share are
 * converted to the basis the candles have at `asOf`. `list` holds that share's announcements.
 */
export function cashEvents(list: readonly Announcement[], bars: readonly Bar[], asOf: string): DatedEvent[] {
  const out: DatedEvent[] = [];
  for (const a of [...list].sort((x, y) => x.ex.localeCompare(y.ex))) {
    const i = bars.findIndex(b => b.date >= a.ex); if (i < 1) continue;
    const old = shareMultiple(list, a.ex, asOf), now = shareMultiple(list, a.ex, asOf, true);
    for (const e of parseAction(a.subject, a.face, bars[i - 1].close * old, bars[i].open * now)) {
      if (changesShareCount(e.kind) || (e.kind !== 'DIVIDEND' && out.some(x => x.date === bars[i].date && x.kind === e.kind))) continue;
      out.push({ ...e, cash: e.cash / old, ex: a.ex, date: bars[i].date });
    }
  }
  return out;
}

/** Multiplies closes before each event by its price factor, so returns measure the business that remains. */
export function adjustCloses<T extends { date: string; close: number }>(bars: readonly T[], events: readonly DatedEvent[]): T[] {
  return bars.map(b => ({ ...b, close: events.reduce((p, e) => (b.date < e.date ? p * e.priceFactor : p), b.close) }));
}
