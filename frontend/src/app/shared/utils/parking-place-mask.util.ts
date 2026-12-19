/**
 * The parking place mask: letter + dash + 3 digits (A-001); '_' marks a position not typed yet.
 * Shared by the Parking Place modal (full place) and the bookings Filters (a prefix such as A-___).
 */
export const PLACE_MASK_EMPTY = '_-___';
const PLACE_MASK_EDITABLE = [0, 2, 3, 4];

/**
 * The mask after a key press: a letter fills the first position, digits the next free ones,
 * Backspace/Delete clears the last filled one. Other keys leave it unchanged.
 */
export function applyPlaceMaskKey(value: string, key: string): string {
  const chars = value.length === 5 && value[1] === '-' ? value.split('') : PLACE_MASK_EMPTY.split('');
  if (key === 'Backspace' || key === 'Delete') {
    for (let i = PLACE_MASK_EDITABLE.length - 1; i >= 0; i--) {
      if (chars[PLACE_MASK_EDITABLE[i]] !== '_') {
        chars[PLACE_MASK_EDITABLE[i]] = '_';
        break;
      }
    }
  } else if (key.length === 1) {
    for (const pos of PLACE_MASK_EDITABLE) {
      if (chars[pos] === '_') {
        if (pos === 0 && /[A-Za-z]/.test(key)) chars[0] = key.toUpperCase();
        else if (pos !== 0 && /[0-9]/.test(key)) chars[pos] = key;
        break;
      }
    }
  }
  return chars.join('');
}

/** The mask from free input (paste, mobile keyboards): the first letter, then up to 3 digits. */
export function placeMaskFromInput(raw: string): string {
  const meaningful = raw.replace(/[^A-Za-z0-9]/g, '');
  const letter = (meaningful.match(/[A-Za-z]/)?.[0] ?? '').toUpperCase();
  const digits = meaningful.replace(/[^0-9]/g, '').slice(0, 3);
  return (letter || '_') + '-' + digits.padEnd(3, '_');
}

/** What was typed, as a prefix: 'A-___' → 'A', 'A-01_' → 'A-01', '_-___' → ''. */
export function placeMaskToPrefix(mask: string): string {
  const typed = mask.split('_')[0];
  return typed.endsWith('-') ? typed.slice(0, -1) : typed;
}

/** The mask showing a prefix: 'A' → 'A-___', 'A-01' → 'A-01_'. */
export function placePrefixToMask(prefix: string): string {
  return placeMaskFromInput(prefix);
}
