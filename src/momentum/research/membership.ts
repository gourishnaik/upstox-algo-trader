/**
 * Rebuilds the point-in-time Nifty 500 constituents.
 *
 *   npm run momentum:membership -- [--dir data/momentum/raw] [--out src/momentum/research/nifty500-membership.json]
 *
 * Sources: archived copies of NSE's constituent file (raw/lists/YYYY-MM-DD.csv, from the Internet
 * Archive and NSE) and the exclusions/inclusions in NSE's press releases (raw/press/*.pdf, read
 * with `pdftotext`). The list for a date is the nearest archived file with the published changes
 * in between applied, forwards or backwards. The same date rebuilt from the file on its other side
 * must agree; the difference is stored as `disagreement` and reported.
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { argument } from './download';

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** The February 2020 review (effective 27 March 2020) was postponed by NSE on 23 March 2020 and replaced by the June 2020 review. */
const POSTPONED = new Set(['ind_prs18022020.pdf', 'ind_prs19032020.pdf']);

export interface Change { effective: string; source: string; kind: 'in' | 'out'; symbol: string; }
export interface MembershipFile {
  generatedFrom: string;
  anchors: string[];
  snapshots: { date: string; basis: string; changesApplied: number; disagreement: string[]; symbols: string[] }[];
}

const HEADING = /^\s*(?:\(?[0-9a-z]{1,4}[).:]+)?\s*(?:s&p )?(?:nifty|cnx) ?500(?: index)?\s*:?\s*$/i;
const OTHER_HEADING = /^\s*\(?[0-9a-z]{1,4}[).:]+\s*(?:(?:nifty|s&p|cnx|lix|india vix)|.*\bindex\s*:?\s*$)/i;
const ROW = /^\s*(\d{1,3})[.)]?\s+(.+?)\s+([A-Z0-9][A-Z0-9&-]{1,14})\s*$/;

/** Nifty 500 changes in the text of one press release. */
export function parseRelease(text: string, source: string): Change[] {
  const dates: { at: number; date: string }[] = [];
  const flat = text.replace(/\s*\n\s*/g, m => ' '.repeat(m.length));
  for (const m of flat.matchAll(/(?:effective|w\.?e\.?f\.?|with effect)[^.]{0,60}?(?:from|on)?\s+([A-Z][a-z]+)\s+(\d{1,2}),?\s+(\d{4})/g)) {
    const month = MONTHS.indexOf(m[1].toLowerCase()) + 1;
    if (month) dates.push({ at: m.index, date: `${m[3]}-${String(month).padStart(2, '0')}-${m[2].padStart(2, '0')}` });
  }
  const out: Change[] = [];
  let inside = false, kind: Change['kind'] | undefined, at = 0, sectionAt = 0;
  for (const line of text.split('\n')) {
    if (HEADING.test(line)) { inside = true; kind = undefined; sectionAt = at; }
    else if (OTHER_HEADING.test(line)) inside = false;
    else if (inside) {
      const numbered = /^\s*\d/.test(line);
      if (!numbered && /exclu/i.test(line)) kind = 'out';
      else if (!numbered && /inclu/i.test(line)) kind = 'in';
      else if (/above replacement|replacements will also/i.test(line)) inside = false;
      else {
        const row = ROW.exec(line);
        if (row && kind) {
          const before = dates.filter(d => d.at <= sectionAt), effective = (before.length ? before : dates).at(-1)?.date;
          if (!effective) throw new Error(`${source}: no effective date`);
          out.push({ effective, source, kind, symbol: row[3] });
        }
      }
    }
    at += line.length + 1;
  }
  return out;
}

/** Follows NSE symbol changes to the current symbol, so one company keeps one name over time. */
export function symbolResolver(csv: string) {
  const next = new Map<string, { to: string; at: number }>();
  for (const line of csv.split(/\r?\n/).slice(1)) {
    const f = line.split(','); if (f.length < 4) continue;
    const [from, to, date] = f.slice(-3).map(x => x.trim()), at = Date.parse(date.replace(/-/g, ' '));
    if (from && to && from !== to && Number.isFinite(at)) { const known = next.get(from); if (!known || at > known.at) next.set(from, { to, at }); }
  }
  return (symbol: string) => {
    let s = symbol;
    for (let i = 0, last = -Infinity; i < 10; i++) { const n = next.get(s); if (!n || n.at < last) break; s = n.to; last = n.at; }
    return s;
  };
}

export function readList(csv: string) {
  return csv.replace(/^\uFEFF/, '').split(/\r?\n/).slice(1).map(l => l.split(',')).filter(f => f.length >= 5 && f.at(-3)!.trim() && !f.at(-3)!.startsWith('DUMMY')).map(f => f.at(-3)!.trim());
}

export function buildMembership(anchors: Map<string, Set<string>>, changes: Change[], dates: string[]): MembershipFile['snapshots'] {
  const known = [...anchors.keys()].sort(), ordered = [...changes].sort((a, b) => a.effective.localeCompare(b.effective));
  const apply = (from: string, date: string) => {
    const set = new Set(anchors.get(from));
    const between = ordered.filter(c => (from <= date ? c.effective > from && c.effective <= date : c.effective > date && c.effective <= from));
    if (from <= date) for (const c of between) { if (c.kind === 'in') set.add(c.symbol); else set.delete(c.symbol); }
    else for (const c of between.reverse()) { if (c.kind === 'in') set.delete(c.symbol); else set.add(c.symbol); }
    return { set, count: between.length };
  };
  return dates.map(date => {
    const before = known.filter(a => a <= date).at(-1), after = known.find(a => a > date);
    const options = [before, after].filter((x): x is string => !!x).map(a => ({ a, ...apply(a, date) })).sort((x, y) => x.count - y.count);
    const [best, other] = options;
    const disagreement = other ? [...[...best.set].filter(s => !other.set.has(s)).map(s => `+${s}`), ...[...other.set].filter(s => !best.set.has(s)).map(s => `-${s}`)].sort() : [];
    return { date, basis: best.a, changesApplied: best.count, disagreement, symbols: [...best.set].sort() };
  });
}

function main() {
  const dir = argument('dir', join(process.cwd(), 'data', 'momentum', 'raw')), out = argument('out', join(process.cwd(), 'src', 'momentum', 'research', 'nifty500-membership.json'));
  const canonical = symbolResolver(readFileSync(join(dir, 'symbolchange.csv'), 'utf8'));
  const textDir = join(dir, 'press-text'); mkdirSync(textDir, { recursive: true });
  const changes: Change[] = [];
  for (const pdf of readdirSync(join(dir, 'press')).filter(f => f.endsWith('.pdf') && !POSTPONED.has(f)).sort()) {
    const txt = join(textDir, pdf.replace('.pdf', '.txt'));
    if (!existsSync(txt)) execFileSync('pdftotext', ['-layout', join(dir, 'press', pdf), txt], { stdio: 'ignore' });
    changes.push(...parseRelease(readFileSync(txt, 'utf8'), pdf).map(c => ({ ...c, symbol: canonical(c.symbol) })));
  }
  const anchors = new Map(readdirSync(join(dir, 'lists')).filter(f => f.endsWith('.csv')).sort().map(f => [f.slice(0, 10), new Set(readList(readFileSync(join(dir, 'lists', f), 'utf8')).map(canonical))] as [string, Set<string>]));
  const dates = [...new Set(changes.map(c => c.effective))].filter(d => d >= '2016-04-01');
  for (let y = 2016; y <= 2026; y++) dates.push(`${y}-06-30`, `${y}-12-31`);
  const last = [...anchors.keys()].at(-1)!;
  const snapshots = buildMembership(anchors, changes, [...new Set([...dates, ...[...anchors.keys()].filter(a => a >= '2016-04-01')])].sort().filter(d => d <= last));
  // Replaying forwards, a company must be in the list before it can leave and out of it before it can enter.
  const ordered = [...changes].sort((a, b) => a.effective.localeCompare(b.effective)), names = [...anchors.keys()];
  names.slice(1).forEach((to, i) => {
    const set = new Set(anchors.get(names[i])), odd: string[] = [];
    for (const c of ordered.filter(x => x.effective > names[i] && x.effective <= to)) { if ((c.kind === 'in') === set.has(c.symbol)) odd.push(`${c.effective} ${c.kind} ${c.symbol}`); if (c.kind === 'in') set.add(c.symbol); else set.delete(c.symbol); }
    const target = anchors.get(to)!, extra = [...set].filter(x => !target.has(x)), missing = [...target].filter(x => !set.has(x));
    if (odd.length + extra.length + missing.length) console.log(`check ${names[i]} -> ${to}: rebuilt only [${extra.join(' ')}]; file only [${missing.join(' ')}]; odd changes [${odd.join('; ')}]`);
  });
  const file: MembershipFile = { generatedFrom: `${anchors.size} archived constituent files and ${changes.length} published changes in ${new Set(changes.map(c => c.source)).size} press releases`, anchors: [...anchors.keys()], snapshots };
  writeFileSync(out, JSON.stringify(file).replace(/\{"date"/g, '\n{"date"') + '\n');
  console.log(file.generatedFrom);
  for (const s of snapshots.filter(x => /-(06-30|12-31)$/.test(x.date))) console.log(`${s.date}: ${s.symbols.length} names, from the ${s.basis} file with ${s.changesApplied} changes; ${s.disagreement.length} disagreements${s.disagreement.length ? `: ${s.disagreement.slice(0, 24).join(' ')}` : ''}`);
}
if (require.main === module) main();
