import { RankedStock } from '../core/ranking';
import { sectorSnapshot, selectWithSectorCap } from './sector-cap';

const stock = (symbol: string, rank: number) => ({ symbol, rank, score: 10 - rank } as RankedStock);

describe('point-in-time sector cap', () => {
  it('limits equal-weight holdings per sector while preserving rank order', () => {
    const ranked = ['A', 'B', 'C', 'D', 'E', 'F'].map((s, i) => stock(s, i + 1));
    const selected = selectWithSectorCap(ranked, 4, 0.5, { A: 'IT', B: 'IT', C: 'IT', D: 'BANK', E: 'BANK', F: 'AUTO' });
    expect(selected.map(s => s.symbol)).toEqual(['A', 'B', 'D', 'E']);
  });

  it('uses only a snapshot known on the signal date', () => {
    const snapshots = [{ date: '2024-01-01', sectors: { A: 'OLD' } }, { date: '2025-01-01', sectors: { A: 'NEW' } }];
    expect(sectorSnapshot('2024-12-31', snapshots).sectors.A).toBe('OLD');
    expect(() => sectorSnapshot('2023-12-31', snapshots)).toThrow('No point-in-time');
  });

  it('fails rather than filling a portfolio with unknown classifications', () => {
    expect(() => selectWithSectorCap([stock('A', 1), stock('B', 2)], 2, 0.5, { A: 'IT' })).toThrow('covers only 1');
  });
});
