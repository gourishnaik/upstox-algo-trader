import { ClosedTrade } from '../core/portfolio';

export interface EquityTaxConfig { stcgRate: number; ltcgRate: number; ltcgAnnualExemption: number; cessRate: number; surchargeRate: number; }
export interface EquityTaxYear { financialYear: string; shortTermGain: number; longTermGain: number; longTermExemptionUsed: number; baseTax: number; cess: number; surcharge: number; totalTax: number; }
export interface EquityTaxReport { method: 'ESTIMATE'; assumptions: string[]; years: EquityTaxYear[]; totalTax: number; postTaxRealizedProfit: number; }

export const DEFAULT_EQUITY_TAX: EquityTaxConfig = { stcgRate: 0.20, ltcgRate: 0.125, ltcgAnnualExemption: 125000, cessRate: 0.04, surchargeRate: 0 };
const utc = (date: string) => Date.parse(`${date}T00:00:00Z`);
const daysHeld = (entry: string, exit: string) => Math.round((utc(exit) - utc(entry)) / 86400000);
const financialYear = (date: string) => { const [year, month] = date.split('-').map(Number); const start = month >= 4 ? year : year - 1; return `${start}-${String(start + 1).slice(-2)}`; };

/** Indicative Indian listed-equity capital-gains tax report, not a tax return. */
export function estimateEquityTax(trades: Pick<ClosedTrade, 'entryDate' | 'exitDate' | 'netPnl'>[], cfg: EquityTaxConfig = DEFAULT_EQUITY_TAX): EquityTaxReport {
  const buckets = new Map<string, { st: number; lt: number }>();
  for (const trade of trades) {
    const year = financialYear(trade.exitDate), b = buckets.get(year) ?? { st: 0, lt: 0 };
    if (daysHeld(trade.entryDate, trade.exitDate) > 365) b.lt += trade.netPnl; else b.st += trade.netPnl;
    buckets.set(year, b);
  }
  const years = [...buckets].sort(([a], [b]) => a.localeCompare(b)).map(([year, gains]) => {
    // Current-year STCL may offset either kind of gain; LTCL may offset only LTCG.
    const afterLongLoss = gains.lt < 0 ? { st: gains.st, lt: 0 } : { st: gains.st, lt: gains.lt };
    const afterShortLoss = afterLongLoss.st < 0 ? { st: 0, lt: Math.max(0, afterLongLoss.lt + afterLongLoss.st) } : afterLongLoss;
    const shortTermGain = Math.max(0, afterShortLoss.st), longTermGain = Math.max(0, afterShortLoss.lt), longTermExemptionUsed = Math.min(longTermGain, cfg.ltcgAnnualExemption);
    const baseTax = shortTermGain * cfg.stcgRate + (longTermGain - longTermExemptionUsed) * cfg.ltcgRate;
    const surcharge = baseTax * cfg.surchargeRate, cess = (baseTax + surcharge) * cfg.cessRate;
    return { financialYear: year, shortTermGain, longTermGain, longTermExemptionUsed, baseTax, surcharge, cess, totalTax: baseTax + surcharge + cess };
  });
  const totalTax = years.reduce((sum, year) => sum + year.totalTax, 0), realized = trades.reduce((sum, trade) => sum + trade.netPnl, 0);
  return { method: 'ESTIMATE', assumptions: [
    '20% STCG for holdings of 12 months or less; 12.5% LTCG above the annual INR 1.25 lakh exemption; 4% cess.',
    'Same-year loss set-off is included; no surcharge by default, loss carry-forward, or gains outside this strategy.',
    'Completed positions use their earliest entry date because the ledger does not retain FIFO tax lots.',
    'Dividend income tax is excluded because it depends on the investor slab rate.',
  ], years, totalTax, postTaxRealizedProfit: realized - totalTax };
}
