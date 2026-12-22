/**
 * Days off: dates on which a booking can't check in or check out (the facility is closed).
 * A stay may span a day off; only the check-in and check-out days are blocked.
 *
 * `date` is either a full date, 'YYYY-MM-DD' (that day only), or 'MM-DD' (that day every year).
 * The frontend has the same rules in shared/utils/days-off.util.ts: keep both in step.
 */
export interface DayOff {
  date: string;
  name: string | null;
}

const ONE_OFF_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const YEARLY_PATTERN = /^(\d{2})-(\d{2})$/;
const MAX_NAME_LENGTH = 60;

export function isYearlyDayOff(dayOff: DayOff): boolean {
  return YEARLY_PATTERN.test(dayOff.date);
}

function isRealDate(year: number, month: number, day: number): boolean {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** The day off a 'YYYY-MM-DD' date falls on, or null. A yearly 02-29 only matches in leap years. */
export function findDayOff(date: string | null | undefined, daysOff: DayOff[]): DayOff | null {
  if (!date) return null;
  const ymd = date.substring(0, 10);
  const monthDay = ymd.substring(5);
  return daysOff.find((d) => d.date === ymd || d.date === monthDay) ?? null;
}

/** Today as 'YYYY-MM-DD' in the server's local time. */
export function todayDateString(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * A clean list from any stored or posted value: invalid entries are dropped, names trimmed,
 * duplicates removed (the first wins), one-off dates before `today` dropped, sorted by month/day.
 */
export function normalizeDaysOff(value: unknown, today: string = todayDateString()): DayOff[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: DayOff[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const date = typeof (raw as any).date === 'string' ? (raw as any).date.trim() : '';
    const oneOff = ONE_OFF_PATTERN.exec(date);
    const yearly = YEARLY_PATTERN.exec(date);
    if (oneOff) {
      if (!isRealDate(+oneOff[1], +oneOff[2], +oneOff[3]) || date < today) continue;
    } else if (yearly) {
      // 2024 is a leap year, so 02-29 is accepted.
      if (!isRealDate(2024, +yearly[1], +yearly[2])) continue;
    } else {
      continue;
    }
    if (seen.has(date)) continue;
    seen.add(date);
    const rawName = typeof (raw as any).name === 'string' ? (raw as any).name.trim() : '';
    result.push({ date, name: rawName ? rawName.slice(0, MAX_NAME_LENGTH) : null });
  }
  // By next occurrence (a yearly entry: this year's date, or next year's once it has passed);
  // on the same day the yearly entry first.
  const year = +today.substring(0, 4);
  const sortKey = (d: DayOff): string => {
    if (!isYearlyDayOff(d)) return `${d.date} 1`;
    const thisYear = `${year}-${d.date}`;
    return `${thisYear >= today ? thisYear : `${year + 1}-${d.date}`} 0`;
  };
  return result.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
}

/** 'YYYY-MM-DD' → 'dd/mm/yyyy'. */
function displayDate(date: string): string {
  const [y, m, d] = date.substring(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

/**
 * The error for a booking's check-in/check-out on a day off, or null. A date equal to the stored
 * one (`existing`) is always accepted: bookings made before the day was set as off stay valid.
 */
export function getDayOffError(
  daysOff: DayOff[],
  checkInDate: string | null | undefined,
  checkOutDate: string | null | undefined,
  existing?: { dateFrom?: string | null; dateTo?: string | null },
): string | null {
  const check = (label: string, date: string | null | undefined, stored: string | null | undefined): string | null => {
    if (!date) return null;
    if (stored && stored.substring(0, 10) === date.substring(0, 10)) return null;
    const dayOff = findDayOff(date, daysOff);
    if (!dayOff) return null;
    const name = dayOff.name ? ` (${dayOff.name})` : '';
    return `${label} ${displayDate(date)} is a day off${name}. Please choose another date.`;
  };
  return check('Check-in date', checkInDate, existing?.dateFrom) ?? check('Check-out date', checkOutDate, existing?.dateTo);
}
