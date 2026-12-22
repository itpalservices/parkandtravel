import { AbstractControl, ValidationErrors, ValidatorFn } from '@angular/forms';
import { NgbDateStruct } from '@ng-bootstrap/ng-bootstrap';

/**
 * Days off: dates on which a booking can't check in or check out (the facility is closed).
 * A stay may span a day off; only the check-in and check-out days are blocked.
 *
 * `date` is either a full date, 'YYYY-MM-DD' (that day only), or 'MM-DD' (that day every year).
 * The backend has the same rules in utils/daysOff.utils.ts: keep both in step.
 */
export interface DayOff {
  date: string;
  name: string | null;
}

export function isYearlyDayOff(dayOff: DayOff): boolean {
  return /^\d{2}-\d{2}$/.test(dayOff.date);
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 'YYYY-MM-DD' for a datepicker date. */
export function dateStructToYmd(date: NgbDateStruct): string {
  return `${date.year}-${pad(date.month)}-${pad(date.day)}`;
}

/** The day off a date falls on, or null. A yearly 02-29 only matches in leap years. */
export function findDayOff(daysOff: readonly DayOff[], date: NgbDateStruct | string | null | undefined): DayOff | null {
  if (!date || daysOff.length === 0) return null;
  const ymd = typeof date === 'string' ? date.substring(0, 10) : dateStructToYmd(date);
  const monthDay = ymd.substring(5);
  return daysOff.find((d) => d.date === ymd || d.date === monthDay) ?? null;
}

/** The first date on or after `date` that is not a day off (looks at most a year ahead). */
export function nextOpenDate(daysOff: readonly DayOff[], date: NgbDateStruct): NgbDateStruct {
  const d = new Date(date.year, date.month - 1, date.day);
  for (let i = 0; i < 366; i++) {
    const struct = { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
    if (!findDayOff(daysOff, struct)) return struct;
    d.setDate(d.getDate() + 1);
  }
  return date;
}

/** Sorted by next occurrence (a yearly entry: this year's date, or next year's once passed), as the server sorts them. */
export function sortDaysOff(daysOff: readonly DayOff[], today: NgbDateStruct): DayOff[] {
  const todayYmd = dateStructToYmd(today);
  const key = (d: DayOff): string => {
    if (!isYearlyDayOff(d)) return `${d.date} 1`;
    const thisYear = `${today.year}-${d.date}`;
    return `${thisYear >= todayYmd ? thisYear : `${today.year + 1}-${d.date}`} 0`;
  };
  return [...daysOff].sort((a, b) => key(a).localeCompare(key(b)));
}

/** How a day off is shown: 'dd/mm/yyyy', or 'dd/mm every year'. */
export function formatDayOffDate(dayOff: DayOff): string {
  if (isYearlyDayOff(dayOff)) {
    const [m, d] = dayOff.date.split('-');
    return `${d}/${m} every year`;
  }
  const [y, m, d] = dayOff.date.split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Datepicker control validator: `{ dayOff: { name } }` when the date is a day off. `original` is the
 * date the booking already has ('YYYY-MM-DD'): it stays valid even if it has since been set as off.
 * The days off are read on every check, so re-validate the control once they have loaded.
 */
export function dayOffValidator(daysOff: () => readonly DayOff[], original: () => string | null | undefined = () => null): ValidatorFn {
  return (control: AbstractControl): ValidationErrors | null => {
    const value = control.value as NgbDateStruct | null;
    if (!value?.year) return null;
    const ymd = dateStructToYmd(value);
    if (ymd === original()?.substring(0, 10)) return null;
    const dayOff = findDayOff(daysOff(), ymd);
    return dayOff ? { dayOff: { name: dayOff.name } } : null;
  };
}
