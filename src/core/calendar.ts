/** IST trading-calendar helpers. Dates are YYYY-MM-DD strings; times are HH:MM in IST. */
const IST_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
const IST_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

export const istDate = (at: Date = new Date()) => IST_DATE.format(at);
export const istTime = (at: Date = new Date()) => IST_TIME.format(at).replace(/^24:/, '00:');
export const monthOf = (date: string) => date.slice(0, 7);

function shift(date: string, days: number) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export const addDays = shift;

export function isWeekend(date: string) {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

export function isTradingDay(date: string, holidays: readonly string[] = []) {
  return !isWeekend(date) && !holidays.includes(date);
}

/** The trading session before `date` (not counting `date` itself). */
export function previousTradingDay(date: string, holidays: readonly string[] = []) {
  let d = shift(date, -1);
  for (let i = 0; i < 30 && !isTradingDay(d, holidays); i++) d = shift(d, -1);
  return d;
}

/** Number of trading sessions strictly after `from` and strictly before `to`. */
export function tradingDaysBetween(from: string, to: string, holidays: readonly string[] = []) {
  let count = 0;
  for (let d = shift(from, 1); d < to; d = shift(d, 1)) if (isTradingDay(d, holidays)) count++;
  return count;
}

/** Trading sessions from `from` to `to`, both included. */
export function tradingDaysInclusive(from: string, to: string, holidays: readonly string[] = []) {
  if (to < from) return 0;
  return tradingDaysBetween(from, to, holidays) + (isTradingDay(from, holidays) ? 1 : 0) + (to !== from && isTradingDay(to, holidays) ? 1 : 0);
}
