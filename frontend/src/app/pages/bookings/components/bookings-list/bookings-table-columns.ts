import { BookingSortField } from '../../../../shared/models/booking.model';

/**
 * Configurable columns of the desktop bookings table (the Actions column is fixed and not listed).
 * The id is also the column's sort key. This order is the default layout.
 * To add a column: add it here, add its cell in bookings-list.component.html (@switch on the id),
 * and existing saved layouts pick it up automatically.
 */
export interface BookingTableColumn {
  id: BookingSortField;
  label: string;
  /** Shown only to admins (other roles never see it, whatever their saved layout says). */
  adminOnly?: boolean;
}

export const BOOKING_TABLE_COLUMNS: readonly BookingTableColumn[] = [
  { id: 'status', label: 'Status' },
  { id: 'name', label: 'Full Name' },
  { id: 'plateNo', label: 'Plate No.' },
  { id: 'vehicle', label: 'Vehicle / Model' },
  { id: 'carColor', label: 'Vehicle Color' },
  { id: 'checkIn', label: 'Check In' },
  { id: 'checkInBy', label: 'Check In By', adminOnly: true },
  { id: 'dropOff', label: 'Car Drop-off' },
  { id: 'checkOut', label: 'Check Out' },
  { id: 'checkOutBy', label: 'Check Out By', adminOnly: true },
  { id: 'pickUp', label: 'Car Pick-up' },
  { id: 'returnFlight', label: 'Flight No.' },
  { id: 'parkingType', label: 'Parking Type' },
  { id: 'washService', label: 'Wash Service' },
  { id: 'source', label: 'Source', adminOnly: true },
  { id: 'finalPrice', label: 'Price' },
];

/** A user's saved layout: the order of all columns, and which ones are hidden. */
export interface BookingsTableLayout {
  order: BookingSortField[];
  hidden: BookingSortField[];
}

export const DEFAULT_BOOKINGS_TABLE_LAYOUT: BookingsTableLayout = {
  order: BOOKING_TABLE_COLUMNS.map((c) => c.id),
  hidden: [],
};

/** The columns a role may see, in the layout's order (both shown and hidden ones). */
export function columnsForRole(layout: BookingsTableLayout, isAdmin: boolean): BookingTableColumn[] {
  const byId = new Map(BOOKING_TABLE_COLUMNS.map((c) => [c.id, c]));
  return layout.order
    .map((id) => byId.get(id))
    .filter((c): c is BookingTableColumn => !!c && (!c.adminOnly || isAdmin));
}

/**
 * Makes any stored value a valid layout: unknown ids are dropped, duplicates removed, and columns
 * missing from the saved order (e.g. added to the app later) are appended at the end.
 */
export function normalizeBookingsTableLayout(value: unknown): BookingsTableLayout {
  const known = new Set<string>(BOOKING_TABLE_COLUMNS.map((c) => c.id));
  const raw = (value ?? {}) as Partial<Record<'order' | 'hidden', unknown>>;
  const pick = (list: unknown): BookingSortField[] =>
    Array.isArray(list)
      ? [...new Set(list.filter((id): id is BookingSortField => typeof id === 'string' && known.has(id)))]
      : [];

  const order = pick(raw.order);
  for (const column of BOOKING_TABLE_COLUMNS) {
    if (!order.includes(column.id)) order.push(column.id);
  }
  return { order, hidden: pick(raw.hidden) };
}
