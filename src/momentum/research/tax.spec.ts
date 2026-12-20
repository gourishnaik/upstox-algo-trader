import { estimateEquityTax } from './tax';

describe('Indian listed-equity tax estimate', () => {
  it('applies STCG, LTCG exemption, cess and financial years', () => {
    const report = estimateEquityTax([
      { entryDate: '2025-01-01', exitDate: '2025-06-01', netPnl: 100000 },
      { entryDate: '2024-01-01', exitDate: '2025-06-01', netPnl: 200000 },
      { entryDate: '2025-06-01', exitDate: '2026-03-01', netPnl: 50000 },
    ]);
    expect(report.years[0]).toMatchObject({ financialYear: '2025-26', shortTermGain: 150000, longTermGain: 200000, longTermExemptionUsed: 125000 });
    expect(report.years[0].baseTax).toBe(39375);
    expect(report.years[0].totalTax).toBe(40950);
    expect(report.postTaxRealizedProfit).toBe(309050);
  });
  it('does not tax a net loss inside a bucket', () => {
    expect(estimateEquityTax([{ entryDate: '2025-04-01', exitDate: '2025-05-01', netPnl: 10000 }, { entryDate: '2025-04-01', exitDate: '2025-06-01', netPnl: -20000 }]).totalTax).toBe(0);
  });
});
