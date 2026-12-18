/** Rebalance calendar. Dates are YYYY-MM-DD trading sessions in IST. */
import { addDays, isTradingDay, previousTradingDay } from '../../core/calendar';

export function nextTradingDay(date: string, holidays: readonly string[] = []) {
  let d = addDays(date, 1);
  for (let i = 0; i < 30 && !isTradingDay(d, holidays); i++) d = addDays(d, 1);
  return d;
}
/** Last trading session of a month given as YYYY-MM. */
export function lastSessionOfMonth(month: string, holidays: readonly string[] = []) {
  const first = addDays(`${month}-28`, 5).slice(0, 7);
  return previousTradingDay(`${first}-01`, holidays);
}
const inMonths = (month: string, months: readonly number[]) => months.includes(Number(month.slice(5, 7)));

/** The latest scheduled signal date on or before `date`. */
export function lastRebalanceDate(date: string, months: readonly number[], holidays: readonly string[] = []) {
  for (let m = date.slice(0, 7), i = 0; i < 13; i++, m = addDays(`${m}-01`, -1).slice(0, 7)) {
    if (!inMonths(m, months)) continue;
    const d = lastSessionOfMonth(m, holidays);
    if (d <= date) return d;
  }
  return undefined;
}
/** The next scheduled signal date strictly after `date`. */
export function nextRebalanceDate(date: string, months: readonly number[], holidays: readonly string[] = []) {
  for (let m = date.slice(0, 7), i = 0; i < 14; i++, m = addDays(`${m}-28`, 5).slice(0, 7)) {
    if (!inMonths(m, months)) continue;
    const d = lastSessionOfMonth(m, holidays);
    if (d > date) return d;
  }
  return undefined;
}
