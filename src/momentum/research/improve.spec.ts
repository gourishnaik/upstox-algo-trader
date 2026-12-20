import { candidateScore } from './improve';

describe('momentum improvement scoring', () => {
  it('prefers stable return with lower drawdown', () => {
    const stable = candidateScore([{ cagrPct: 15, maxDrawdownPct: 15 }, { cagrPct: 18, maxDrawdownPct: 20 }, { cagrPct: 20, maxDrawdownPct: 25 }]);
    const fragile = candidateScore([{ cagrPct: 30, maxDrawdownPct: 45 }, { cagrPct: 15, maxDrawdownPct: 40 }, { cagrPct: 25, maxDrawdownPct: 45 }]);
    expect(stable).toBeGreaterThan(fragile);
  });
});
