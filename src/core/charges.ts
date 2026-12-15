import { ChargesConfig } from '../config';
import { Side } from '../domain';

export interface ChargeBreakdown { brokerage: number; stt: number; exchange: number; sebi: number; stamp: number; dp: number; gst: number; total: number; }

/**
 * Indian cash-market delivery charges for one executed order. Used for sizing, paper fills and
 * backtests; live mode uses the Upstox brokerage API and falls back to this model.
 */
export function estimateCharges(side: Side, price: number, quantity: number, c: ChargesConfig): ChargeBreakdown {
  if (!(quantity > 0) || !(price > 0)) return { brokerage: 0, stt: 0, exchange: 0, sebi: 0, stamp: 0, dp: 0, gst: 0, total: 0 };
  const turnover = price * quantity;
  const brokerage = Math.min(c.brokeragePerOrder, turnover * c.brokerageMaxPct);
  const stt = turnover * (side === 'BUY' ? c.sttBuyPct : c.sttSellPct);
  const exchange = turnover * c.exchangeTxnPct;
  const sebi = turnover * c.sebiFeePct;
  const stamp = side === 'BUY' ? turnover * c.stampDutyBuyPct : 0;
  const dp = side === 'SELL' ? c.dpChargePerSell : 0;
  const gst = (brokerage + exchange + sebi + dp) * c.gstPct;
  const round = (x: number) => Math.round(x * 100) / 100;
  return { brokerage: round(brokerage), stt: round(stt), exchange: round(exchange), sebi: round(sebi), stamp: round(stamp), dp: round(dp), gst: round(gst), total: round(brokerage + stt + exchange + sebi + stamp + dp + gst) };
}
