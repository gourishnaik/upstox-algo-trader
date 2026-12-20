/**
 * Downloads the raw inputs of the Nifty 500 momentum backtest (resumable; existing files are kept).
 *
 *   npm run momentum:download -- [--from 2015-10-01] [--to 2026-12-17] [--dir data/momentum/raw]
 *
 *  - bhav/     NSE end-of-day bhavcopies: raw OHLC and turnover of every share listed on the day,
 *              including shares delisted since, so the test has no survivorship bias
 *  - ca/       NSE corporate actions by month, used to build adjustment factors
 *  - tri/      total-return index values of the benchmarks (niftyindices.com)
 *  - symbolchange.csv  NSE symbol changes, so that a renamed company stays one company
 *  - press/    NSE index-change press releases, used to rebuild past constituents
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { addDays, istDate } from '../../core/calendar';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** NSE switched the bhavcopy to the UDiFF layout on this date. */
export const UDIFF_FROM = '2024-07-08';
export const BENCHMARKS = { 'NIFTY 500': 'nifty500', 'NIFTY500 MOMENTUM 50': 'nifty500-momentum50' } as const;

export function argument(name: string, fallback: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
export const save = (path: string, data: string | Buffer) => { writeFileSync(`${path}.tmp`, data); renameSync(`${path}.tmp`, path); };

async function get(url: string, init: RequestInit = {}, attempts = 5): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { ...init, headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...(init.headers || {}) }, signal: AbortSignal.timeout(45000) });
      if (r.ok || r.status === 404) return r;
      if (i >= attempts - 1) throw new Error(`HTTP ${r.status} ${url}`);
    } catch (error) { if (i >= attempts - 1) throw error; }
    await new Promise(resolve => setTimeout(resolve, 1500 * 2 ** i));
  }
}
async function pool<T>(items: T[], size: number, job: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < items.length) await job(items[next++]); }));
}

export function bhavUrl(date: string) {
  const [y, m, d] = date.split('-'), mon = MONTHS[Number(m) - 1];
  return date >= UDIFF_FROM
    ? `https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${y}${m}${d}_F_0000.csv.zip`
    : `https://nsearchives.nseindia.com/content/historical/EQUITIES/${y}/${mon}/cm${d}${mon}${y}bhav.csv.zip`;
}

async function bhavcopies(dir: string, from: string, to: string) {
  mkdirSync(dir, { recursive: true });
  const missingPath = join(dir, 'no-session.json');
  const missing = new Set<string>(existsSync(missingPath) ? JSON.parse(readFileSync(missingPath, 'utf8')) : []);
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (!missing.has(d) && !existsSync(join(dir, `${d}.zip`))) dates.push(d);
  let done = 0;
  await pool(dates, 5, async date => {
    const r = await get(bhavUrl(date));
    const body = r.status === 404 ? undefined : Buffer.from(await r.arrayBuffer());
    if (body && body.subarray(0, 2).toString() === 'PK') save(join(dir, `${date}.zip`), body); else missing.add(date);
    if (++done % 250 === 0) { console.log(`bhavcopies ${done}/${dates.length}`); save(missingPath, JSON.stringify([...missing].sort())); }
  });
  save(missingPath, JSON.stringify([...missing].sort()));
  console.log(`bhavcopies done: ${dates.length} dates checked`);
}

async function corporateActions(dir: string, from: string, to: string) {
  mkdirSync(dir, { recursive: true });
  const page = 'https://www.nseindia.com/companies-listing/corporate-filings-actions';
  const origin = new URL(page).origin;
  // Over HTTP/2 NSE resets requests that carry the cookies of a page visit: send them only when it refuses to answer without.
  const read = async (url: string) => {
    try { return await (await get(url, { headers: { Referer: page } }, 3)).json(); } catch {
      const cookie = (await get(page)).headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
      return (await get(url, { headers: { Referer: page, Cookie: cookie } })).json();
    }
  };
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addDays(`${m}-28`, 5).slice(0, 7)) {
    const path = join(dir, `${m}.json`);
    if (existsSync(path) && m < to.slice(0, 7)) continue;
    const last = addDays(`${addDays(`${m}-28`, 5).slice(0, 7)}-01`, -1), dmy = (d: string) => d.split('-').reverse().join('-');
    const rows = await read(`${origin}/api/corporates-corporateActions?index=equities&from_date=${dmy(`${m}-01`)}&to_date=${dmy(last)}`);
    if (!Array.isArray(rows)) throw new Error(`Corporate actions ${m}: unexpected response`);
    save(path, JSON.stringify(rows));
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  console.log('corporate actions done');
}

async function totalReturns(dir: string, from: string, to: string) {
  mkdirSync(dir, { recursive: true });
  const fmt = (d: string) => `${d.slice(8)}-${MONTHS[Number(d.slice(5, 7)) - 1][0]}${MONTHS[Number(d.slice(5, 7)) - 1].slice(1).toLowerCase()}-${d.slice(0, 4)}`;
  for (const [index, file] of Object.entries(BENCHMARKS)) {
    const values = new Map<string, number>();
    for (let start = from; start <= to; start = `${Number(start.slice(0, 4)) + 1}-01-01`) {
      const end = `${start.slice(0, 4)}-12-31` < to ? `${start.slice(0, 4)}-12-31` : to;
      const cinfo = `{'name':'${index}','startDate':'${fmt(start)}','endDate':'${fmt(end)}','indexName':'${index}'}`;
      const r = await get('https://www.niftyindices.com/BackPage/getTotalReturnIndexString', { method: 'POST', body: JSON.stringify({ cinfo }), headers: { 'Content-Type': 'application/json; charset=UTF-8', Referer: 'https://www.niftyindices.com/reports/historical-data', 'X-Requested-With': 'XMLHttpRequest' } });
      const body: any = await r.json(), rows: any[] = typeof body?.d === 'string' ? JSON.parse(body.d) : body;
      for (const x of rows) {
        const [d, mon, y] = String(x.Date).split(' '), value = Number(x.TotalReturnsIndex);
        if (value > 0) values.set(`${y}-${String(MONTHS.indexOf(mon.toUpperCase()) + 1).padStart(2, '0')}-${d.padStart(2, '0')}`, value);
      }
    }
    if (!values.size) throw new Error(`No total-return values for ${index}`);
    const dates = [...values.keys()].sort();
    save(join(dir, `${file}.csv`), ['date,tri', ...dates.map(d => `${d},${values.get(d)}`)].join('\n') + '\n');
    console.log(`${index} TRI: ${dates.length} values ${dates[0]}..${dates[dates.length - 1]}`);
  }
}

async function pressReleases(dir: string, from: string) {
  mkdirSync(dir, { recursive: true });
  const indexPath = join(dir, 'index.txt');
  if (!existsSync(indexPath)) save(indexPath, await (await get('https://web.archive.org/cdx/search/cdx?url=niftyindices.com/Press_Release/*&output=txt&fl=original,timestamp&filter=statuscode:200&collapse=urlkey')).text());
  const cdx = readFileSync(indexPath, 'utf8');
  const found = new Map<string, string>();
  for (const line of cdx.split('\n')) {
    const [url, stamp] = line.split(' '), m = /(ind_prs(\d{2})(\d{2})(\d{4})[^/?]*\.pdf)/i.exec(url || '');
    if (m && `${m[4]}-${m[3]}-${m[2]}` >= from && !found.has(m[1])) found.set(m[1], stamp);
  }
  // On NSE's site but missing from the archive index; they hold the 2017-18 reviews and the 2020 postponement.
  for (const name of ['ind_prs28082017.pdf', 'ind_prs21022018.pdf', 'ind_prs28082018.pdf', 'ind_prs23032020.pdf']) if (!found.has(name)) found.set(name, '2026');
  const todo = [...found].filter(([name]) => !existsSync(join(dir, name)));
  const failed: string[] = [];
  await pool(todo, 4, async ([name, stamp]) => {
    for (const url of [`https://www.niftyindices.com/Press_Release/${name}`, `https://web.archive.org/web/${stamp}id_/https://www.niftyindices.com/Press_Release/${name}`]) {
      const body = await get(url).then(async r => Buffer.from(await r.arrayBuffer())).catch(() => undefined);
      if (body?.subarray(0, 4).toString() === '%PDF') { save(join(dir, name), body); return; }
    }
    failed.push(name);
  });
  console.log(`press releases done: ${found.size - failed.length}/${found.size}${failed.length ? `; unavailable: ${failed.sort().join(', ')}` : ''}`);
}

async function symbolChanges(dir: string) {
  const csv = await (await get('https://nsearchives.nseindia.com/content/equities/symbolchange.csv')).text();
  if (csv.split('\n').length < 500) throw new Error('Symbol changes: unexpected response');
  save(join(dir, 'symbolchange.csv'), csv);
  console.log('symbol changes done');
}

async function main() {
  const dir = argument('dir', join(process.cwd(), 'data', 'momentum', 'raw')), from = argument('from', '2015-10-01'), to = argument('to', addDays(istDate(), -1));
  mkdirSync(dir, { recursive: true });
  const results = await Promise.allSettled([symbolChanges(dir), bhavcopies(join(dir, 'bhav'), from, to), corporateActions(join(dir, 'ca'), from, to), totalReturns(join(dir, 'tri'), from, to), pressReleases(join(dir, 'press'), '2015-02-01')]);
  const failed = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
  for (const f of failed) console.error(f.reason);
  if (failed.length) process.exit(1);
}
if (require.main === module) void main();
