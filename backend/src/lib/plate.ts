/**
 * License plates are always stored in capital letters, trimmed. Empty or missing values become null
 * (the plate is optional on bookings). Apply this wherever a plate is written to the database.
 */
export function normalizePlate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const plate = value.trim().toUpperCase();
  return plate || null;
}
