import { RankedStock } from '../core/ranking';

export interface SectorSnapshot { date: string; sectors: Record<string, string>; }

export function sectorSnapshot(signalDate: string, snapshots: SectorSnapshot[]) {
  const eligible = snapshots.filter(s => s.date <= signalDate).sort((a, b) => a.date.localeCompare(b.date)).at(-1);
  if (!eligible) throw new Error(`No point-in-time sector classification on or before ${signalDate}`);
  return eligible;
}

/** Selects the strongest stocks while limiting equal-weight positions from any one sector. */
export function selectWithSectorCap(ranked: RankedStock[], maxStocks: number, capPct: number, sectors: Record<string, string>) {
  if (!(capPct > 0 && capPct <= 1)) throw new Error('Sector cap must be greater than 0 and no more than 1');
  const maxPerSector = Math.max(1, Math.floor(maxStocks * capPct + 1e-9)), counts = new Map<string, number>(), selected: RankedStock[] = [];
  for (const stock of ranked) {
    const sector = sectors[stock.symbol];
    if (!sector) continue; // Never guess a historical classification.
    if ((counts.get(sector) ?? 0) >= maxPerSector) continue;
    selected.push(stock); counts.set(sector, (counts.get(sector) ?? 0) + 1);
    if (selected.length === maxStocks) break;
  }
  if (selected.length < maxStocks) throw new Error(`Sector history covers only ${selected.length} eligible selections; ${maxStocks} required`);
  return selected;
}
