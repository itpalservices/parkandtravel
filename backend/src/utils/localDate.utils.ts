/** The business runs in Cyprus: "today" and payment days are Cyprus calendar days,
 *  whatever time zone the server itself runs in. */
export const LOCAL_TZ = "Asia/Nicosia";

/** Today's date in Cyprus, YYYY-MM-DD. */
export function todayLocal(now: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: LOCAL_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** A YYYY-MM-DD date moved by `days` (plain calendar arithmetic, no time zone involved). */
export function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
