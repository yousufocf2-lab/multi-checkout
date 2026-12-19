// When the courier pays out COD money. Browser-safe.
//
// The courier pays Monday to Friday only (no Saturday, no Sunday, no bank holiday), each collection day "cycle" days
// after delivery:
//   Mon → Wed, Tue → Thu, Wed → Fri, Thu → Mon (Saturday is skipped), Fri → Mon (Sunday is skipped),
//   Sat and Sun → Tue (a weekend's collection never comes on that Monday).
// A bank holiday moves that day's payout to the next working day, together with what was due then.
import { addDays } from "./dates";

/** Holidays every bank keeps (same date every year). Others (Holi, Diwali…) the store adds itself. */
export const FIXED_BANK_HOLIDAYS = ["01-26", "08-15", "10-02", "12-25"];

const dow = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

export function isBankHoliday(day: string, extra: Iterable<string> = []) {
  return FIXED_BANK_HOLIDAYS.includes(day.slice(5)) || new Set(extra).has(day);
}

/** Payout day (YYYY-MM-DD, IST) for COD collected on `deliveredDay`. */
export function codPayoutDay(deliveredDay: string, cycle: number, holidays: string[] = []) {
  const extra = new Set(holidays);
  let due = addDays(deliveredDay, Math.max(0, cycle));
  const d = dow(due);
  if (d === 6) due = addDays(due, 2); // Saturday → Monday
  else if (d === 0) due = addDays(due, 1); // Sunday → Monday
  const c = dow(deliveredDay);
  if (dow(due) === 1 && (c === 6 || c === 0)) due = addDays(due, 1); // Saturday's / Sunday's collection → Tuesday
  for (let i = 0; i < 10 && (dow(due) === 0 || dow(due) === 6 || isBankHoliday(due, extra)); i++) due = addDays(due, 1);
  return due;
}

/** "2026-03-04, 2026-11-08" → sorted unique dates. */
export function parseHolidays(raw: string) {
  return [...new Set(raw.split(/[\s,;]+/).map((x) => x.trim()).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x))))].sort().slice(0, 60);
}
