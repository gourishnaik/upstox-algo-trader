/**
 * Builds the backtest dataset from the raw downloads.
 *
 *   npm run momentum:dataset -- [--dir data/momentum/raw] [--out data/momentum/dataset.json]
 *
 * Prices stay as traded (unadjusted), with every corporate action kept as an event, so the
 * simulated ledger holds real share counts at real prices. `priceFactor` of an event converts
 * earlier prices to the later basis; the ranking uses it, dividends excluded.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { inflateRawSync } from 'zlib';
import { argument } from './download';
import { MembershipFile, symbolResolver } from './membership';

export interface CorporateEvent {
  /** Index of the first session trading on the new basis. */
  at: number;
  kind: 'BONUS' | 'SPLIT' | 'RIGHTS' | 'DEMERGER' | 'DIVIDEND';
  priceFactor: number;
  /** Shares held after the event per share held before. */
  shareRatio: number;
  /** Cash per share held before the event: dividend, or the value of rights / a demerged business. */
  cash: number;
  subject: string;
}
export interface DatasetStock { symbol: string; aliases: string[]; open: (number | null)[]; close: (number | null)[]; turnover: (number | null)[]; events: CorporateEvent[]; }
export interface Dataset { sessions: string[]; stocks: DatasetStock[]; unexplained: { symbol: string; date: string; gapPct: number }[]; }

/** First file of a zip archive. */
export function unzipFirst(zip: Buffer): string {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  const directory = zip.readUInt32LE(end + 16), method = zip.readUInt16LE(directory + 10), size = zip.readUInt32LE(directory + 20), header = zip.readUInt32LE(directory + 42);
  const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28), body = zip.subarray(start, start + size);
  return (method === 8 ? inflateRawSync(body) : body).toString('utf8');
}

interface Row { symbol: string; isin: string; series: string; open: number; close: number; turnover: number; }
const SERIES = ['EQ', 'BE', 'BZ'];
export function parseBhavcopy(csv: string): Row[] {
  const lines = csv.split(/\r?\n/), head = lines[0].split(',').map(x => x.trim());
  const column = (...names: string[]) => { const i = head.findIndex(h => names.includes(h)); if (i < 0) throw new Error(`Bhavcopy column ${names[0]} missing`); return i; };
  const [s, i, r, o, c, t] = [column('TckrSymb', 'SYMBOL'), column('ISIN'), column('SctySrs', 'SERIES'), column('OpnPric', 'OPEN'), column('ClsPric', 'CLOSE'), column('TtlTrfVal', 'TOTTRDVAL')];
  return lines.slice(1).map(l => l.split(',')).filter(f => SERIES.includes(f[r]?.trim())).map(f => ({ symbol: f[s].trim(), isin: f[i].trim(), series: f[r].trim(), open: Number(f[o]), close: Number(f[c]), turnover: Number(f[t]) })).filter(x => x.open > 0 && x.close > 0);
}

/** What one NSE corporate-action subject means, given the last close before and the first open after. */
export function parseAction(subject: string, face: number, before: number, open: number): Omit<CorporateEvent, 'at'>[] {
  const text = subject.replace(/\s+/g, ' ').trim(), out: Omit<CorporateEvent, 'at'>[] = [];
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

/** Actions absent from NSE's feed, confirmed from the exchange's own base price on the day. */
const MISSING_ACTIONS = [{ symbol: 'CCAVENUE', date: '2026-10-19', shareRatio: 0.1, subject: 'Consolidation 10:1 (last close 13.83, exchange base price 138.30)' }];

const ACTION_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const isoDate = (dmy: string) => { const [d, m, y] = dmy.split('-'); return `${y}-${String(ACTION_MONTHS.indexOf(m) + 1).padStart(2, '0')}-${d}`; };

export function buildDataset(dir: string, membership: MembershipFile): Dataset {
  const canonical = symbolResolver(readFileSync(join(dir, 'symbolchange.csv'), 'utf8'));
  const files = readdirSync(join(dir, 'bhav')).filter(f => f.endsWith('.zip')).sort(), sessions = files.map(f => f.slice(0, 10));
  // One company = all symbols and ISINs linked to each other (renames keep the ISIN, splits keep the symbol).
  const parent = new Map<string, string>();
  const find = (x: string): string => { let r = x; while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r)!; parent.set(x, r); return r; };
  const days = files.map(f => parseBhavcopy(unzipFirst(readFileSync(join(dir, 'bhav', f)))));
  for (const rows of days) for (const r of rows) { const a = find(`S:${canonical(r.symbol)}`), b = find(`I:${r.isin}`); if (a !== b) parent.set(a, b); }
  const company = (symbol: string) => find(`S:${canonical(symbol)}`);
  const wanted = new Map<string, DatasetStock>();
  for (const snapshot of membership.snapshots) for (const s of [...snapshot.symbols, ...snapshot.disagreement.map(x => x.slice(1))]) {
    const id = company(s); let stock = wanted.get(id);
    if (!stock) { stock = { symbol: s, aliases: [], open: Array(sessions.length).fill(null), close: Array(sessions.length).fill(null), turnover: Array(sessions.length).fill(null), events: [] }; wanted.set(id, stock); }
    if (!stock.aliases.includes(s)) stock.aliases.push(s);
  }
  days.forEach((rows, d) => {
    const best = new Map<DatasetStock, number>();
    for (const r of rows) {
      const stock = wanted.get(find(`I:${r.isin}`)); if (!stock) continue;
      if (!stock.aliases.includes(r.symbol)) stock.aliases.push(r.symbol);
      const rank = SERIES.indexOf(r.series); if ((best.get(stock) ?? 9) <= rank) continue;
      best.set(stock, rank); stock.symbol = r.symbol; stock.open[d] = r.open; stock.close[d] = r.close; stock.turnover[d] = r.turnover;
    }
  });
  const seen = new Set<string>();
  for (const f of readdirSync(join(dir, 'ca')).sort()) for (const a of JSON.parse(readFileSync(join(dir, 'ca', f), 'utf8'))) {
    if (!SERIES.includes(a.series)) continue;
    const stock = wanted.get(company(a.symbol)) ?? wanted.get(find(`I:${a.isin}`)); if (!stock) continue;
    const ex = isoDate(a.exDate), key = `${stock.symbol}|${ex}|${a.subject.trim()}`; if (seen.has(key)) continue; seen.add(key);
    let at = sessions.findIndex(s => s >= ex); while (at >= 0 && at < sessions.length && !stock.open[at]) at++;
    let last = at - 1; while (last >= 0 && !stock.close[last]) last--;
    if (at < 1 || at >= sessions.length || last < 0) continue;
    for (const e of parseAction(a.subject, parseFloat(a.faceVal) || 10, stock.close[last]!, stock.open[at]!)) if (!stock.events.some(x => x.at === at && x.kind === e.kind && x.kind !== 'DIVIDEND')) stock.events.push({ at, ...e });
  }
  for (const m of MISSING_ACTIONS) {
    const stock = wanted.get(company(m.symbol)), at = sessions.indexOf(m.date);
    if (stock && at > 0) stock.events.push({ at, kind: 'SPLIT', priceFactor: 1 / m.shareRatio, shareRatio: m.shareRatio, cash: 0, subject: m.subject });
  }
  const unexplained: Dataset['unexplained'] = [];
  for (const stock of wanted.values()) {
    stock.events.sort((a, b) => a.at - b.at);
    let last = -1;
    for (let i = 0; i < sessions.length; i++) {
      if (!stock.close[i]) continue;
      if (last >= 0) {
        const factor = stock.events.filter(e => e.at === i).reduce((p, e) => p * e.priceFactor, 1), gap = stock.open[i]! / (stock.close[last]! * factor) - 1;
        if (Math.abs(gap) > 0.22 && stock.close[last]! >= 2) unexplained.push({ symbol: stock.symbol, date: sessions[i], gapPct: +(gap * 100).toFixed(1) });
      }
      last = i;
    }
  }
  return { sessions, stocks: [...wanted.values()].filter(s => s.close.some(x => x)).sort((a, b) => a.symbol.localeCompare(b.symbol)), unexplained };
}

/** Multiplier that brings a price of session i to the basis of session `basis` (i <= basis). */
export function adjustmentFactors(stock: DatasetStock, basis: number, length: number) {
  const factors = new Array<number>(length).fill(1);
  let f = 1, e = stock.events.length - 1;
  while (e >= 0 && stock.events[e].at > basis) e--;
  for (let i = basis; i >= 0; i--) { factors[i] = f; while (e >= 0 && stock.events[e].at === i) f *= stock.events[e--].priceFactor; }
  return factors;
}

function main() {
  const dir = argument('dir', join(process.cwd(), 'data', 'momentum', 'raw')), out = argument('out', join(process.cwd(), 'data', 'momentum', 'dataset.json'));
  const membershipPath = argument('membership', join(process.cwd(), 'src', 'momentum', 'research', 'nifty500-membership.json'));
  if (!existsSync(membershipPath)) throw new Error('Run momentum:membership first');
  const membership: MembershipFile = JSON.parse(readFileSync(membershipPath, 'utf8')), data = buildDataset(dir, membership);
  writeFileSync(out, JSON.stringify(data));
  const kinds: Record<string, number> = {}; for (const s of data.stocks) for (const e of s.events) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
  console.log(`${data.sessions.length} sessions ${data.sessions[0]}..${data.sessions.at(-1)}, ${data.stocks.length} companies, events ${JSON.stringify(kinds)}`);
  const known = new Set(data.stocks.flatMap(s => s.aliases)), lost = new Set(membership.snapshots.flatMap(s => s.symbols).filter(s => !known.has(s)));
  console.log(`Constituents without any price: ${[...lost].join(' ') || 'none'}`);
  console.log(`Overnight gaps above 22% not explained by a corporate action: ${data.unexplained.length}`);
  for (const u of data.unexplained) console.log(`  ${u.date} ${u.symbol} ${u.gapPct}%`);
}
if (require.main === module) main();
