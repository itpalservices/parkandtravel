import { VehicleListItem } from '../models/vehicle.model';

/** How a new name is stored: uppercase, inner whitespace collapsed, trimmed (same as the backend). */
export function normalizeVehicleName(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toUpperCase();
}

/** Letters and digits only, so "cx 30", "CX30" and "CX-30" compare equal. */
export function compactVehicleKey(value: string): string {
  return normalizeVehicleName(value).replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * Items matching the search, best first: names starting with it, then names containing it
 * (both also ignoring spaces / dashes). Keeps the list order within each group.
 */
export function filterVehicleItems<T extends VehicleListItem>(items: T[], query: string): T[] {
  const q = normalizeVehicleName(query);
  if (!q) return items;
  const qc = compactVehicleKey(q);
  const starts: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    const ic = compactVehicleKey(item.name);
    if (item.name.startsWith(q) || (qc && ic.startsWith(qc))) starts.push(item);
    else if (item.name.includes(q) || (qc && ic.includes(qc))) contains.push(item);
  }
  return [...starts, ...contains];
}

/** The item with exactly this name (ignoring case, spaces and dashes), if any. */
export function findExactVehicleItem<T extends VehicleListItem>(items: T[], query: string): T | undefined {
  const qc = compactVehicleKey(query);
  return qc ? items.find((i) => compactVehicleKey(i.name) === qc) : undefined;
}

/** Common short names people type for a brand in the list (compact key -> list name). */
const BRAND_ALIASES: Record<string, string> = {
  VW: 'VOLKSWAGEN',
  BENZ: 'MERCEDES-BENZ',
  MERC: 'MERCEDES-BENZ',
  CHEVY: 'CHEVROLET',
  ALFA: 'ALFA ROMEO',
};

/**
 * Close spellings of the search that the filter does not already show ("MERCENDES" -> MERCEDES-BENZ, "VW" -> VOLKSWAGEN):
 * a few typos away from the whole name or from its first word. Used to warn before adding a duplicate.
 */
export function similarVehicleItems<T extends VehicleListItem>(items: T[], query: string, shown: T[], max = 3): T[] {
  const qc = compactVehicleKey(query);
  const shownIds = new Set(shown.map((i) => i.id));
  const alias = BRAND_ALIASES[qc] && items.find((i) => i.name === BRAND_ALIASES[qc] && !shownIds.has(i.id));
  if (alias) return [alias];
  if (qc.length < 3) return [];
  const allowed = qc.length <= 5 ? 1 : 2;
  return items
    .filter((i) => !shownIds.has(i.id))
    .map((i) => {
      const whole = compactVehicleKey(i.name);
      const first = compactVehicleKey(i.name.split(/[\s-]/)[0]);
      return { i, d: Math.min(editDistance(qc, whole), editDistance(qc, first)) };
    })
    .filter((x) => x.d <= allowed)
    .sort((a, b) => a.d - b.d)
    .slice(0, max)
    .map((x) => x.i);
}

/** Levenshtein distance (small strings only). */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
