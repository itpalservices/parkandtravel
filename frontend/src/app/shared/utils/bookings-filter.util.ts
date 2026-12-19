import { Booking, BookingSortDirection, BookingSortField, BookingsFilterState } from '../models/booking.model';
import { CAR_DROP_OFF_OPTIONS, CAR_DROP_OFF_OPTIONS_LABELS } from '../statics/car-drop-off.model';
import { CAR_PICK_UP_OPTIONS, CAR_PICK_UP_OPTIONS_LABELS } from '../statics/car-pick-up.model';

/** Case-insensitive "starts with" — the agreed rule for every free-text filter field. */
export function matchesPrefix(value: string | null | undefined, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (!value) return false;
  return value.toLowerCase().startsWith(q);
}

export function createDefaultBookingsFilterState(
  dateFrom: string | null,
  dateTo: string | null,
  datePreset: string | null = 'today',
): BookingsFilterState {
  return {
    dateFrom,
    dateTo,
    datePreset,
    status: [],
    parkingType: [],
    washService: [],
    dropOff: [],
    pickUp: [],
    source: [],
    priceMin: null,
    priceMax: null,
    checkInBy: '',
    checkOutBy: '',
    name: '',
    email: '',
    mobile: '',
    bookingReference: '',
    plateNo: '',
    carBrand: '',
    carModel: '',
    carColor: '',
    returnFlight: '',
    parkPlace: '',
    sortField: null,
    sortDirection: 'asc',
  };
}

/** Builds a single predicate from every non-date filter (the date range already narrowed the fetch). */
export function buildBookingsPredicate(state: BookingsFilterState): (booking: Booking) => boolean {
  return (b: Booking): boolean => {
    if (state.status.length > 0 && (!b.bookingStatusId || !state.status.includes(b.bookingStatusId))) return false;
    if (state.parkingType.length > 0 && (!b.parkingTypeId || !state.parkingType.includes(b.parkingTypeId))) return false;
    if (state.washService.length > 0 && !state.washService.includes(b.washService ? 'yes' : 'no')) return false;
    if (state.dropOff.length > 0 && (!b.dropOffOption || !state.dropOff.includes(b.dropOffOption))) return false;
    if (state.pickUp.length > 0 && (!b.pickUpOption || !state.pickUp.includes(b.pickUpOption))) return false;
    if (state.source.length > 0 && !state.source.includes(b.userId ? 'registered' : 'guest')) return false;
    if (state.priceMin !== null && (b.finalPrice === null || b.finalPrice < state.priceMin)) return false;
    if (state.priceMax !== null && (b.finalPrice === null || b.finalPrice > state.priceMax)) return false;
    if (state.checkInBy.trim() && b.checkInBy !== state.checkInBy) return false;
    if (state.checkOutBy.trim() && b.checkOutBy !== state.checkOutBy) return false;
    // Full name matches on either first or last name, not only the concatenated string.
    if (state.name.trim() && !(matchesPrefix(b.name, state.name) || matchesPrefix(b.surname, state.name))) return false;
    if (!matchesPrefix(b.email, state.email)) return false;
    if (!matchesPrefix(b.mobile, state.mobile)) return false;
    if (!matchesPrefix(b.bookingReference, state.bookingReference)) return false;
    if (!matchesPrefix(b.plateNo, state.plateNo)) return false;
    if (!matchesPrefix(b.carBrand, state.carBrand)) return false;
    if (!matchesPrefix(b.carModel, state.carModel)) return false;
    if (!matchesPrefix(b.carColor, state.carColor)) return false;
    if (!matchesPrefix(b.returnFlight, state.returnFlight)) return false;
    // The place only counts while the car is parked (a completed booking keeps its old place).
    if (state.parkPlace.trim() && !(b.bookingStatusId === 'bookingStatus_parked' && matchesPrefix(b.parkPlace, state.parkPlace))) return false;
    return true;
  };
}

// ---------- Free-text search (admin/driver search box above the bookings tables) ----------

function formatSearchDate(value: string): string {
  return new Date(value).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function formatSearchDateTime(value: string): string {
  const date = new Date(value);
  return `${formatSearchDate(value)} ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
}

function formatSearchPrice(value: number): string {
  return `€${value.toFixed(2)}`;
}

const DROP_OFF_LABELS: Record<string, string> = {
  [CAR_DROP_OFF_OPTIONS.selfDropOff]: CAR_DROP_OFF_OPTIONS_LABELS.selfDropOff,
  [CAR_DROP_OFF_OPTIONS.airportPickUp]: CAR_DROP_OFF_OPTIONS_LABELS.airportPickUp,
};
const PICK_UP_LABELS: Record<string, string> = {
  [CAR_PICK_UP_OPTIONS.selfPickUp]: CAR_PICK_UP_OPTIONS_LABELS.selfPickUp,
  [CAR_PICK_UP_OPTIONS.deliveryToAirport]: CAR_PICK_UP_OPTIONS_LABELS.deliveryToAirport,
};
const PAYMENT_STATUS_LABELS: Record<string, string> = {
  paid: 'Paid',
  partial: 'Partial',
  overpaid: 'Overpaid',
  unpaid: 'Unpaid',
};

/**
 * Everything the bookings table shows for a booking, as it is displayed (dates dd/mm/yyyy HH:mm,
 * prices €0.00, option labels), lower-cased. Covers hidden columns too, plus what is shown outside
 * the columns (booking ref, parking place of a Parked booking, phone, comments). Admin-only columns only for admins.
 */
function bookingSearchText(b: Booking, isAdmin: boolean): string {
  const parts: (string | null | undefined)[] = [
    b.bookingStatus,
    b.bookingReference,
    // As in the table: the place only while the car is parked (a completed booking keeps its old place).
    b.bookingStatusId === 'bookingStatus_parked' ? b.parkPlace : null,
    b.name,
    b.surname,
    `${b.name ?? ''} ${b.surname ?? ''}`,
    b.email,
    b.mobile,
    b.phoneCode && b.mobile ? `${b.phoneCode}${b.mobile}` : null,
    b.phoneCode && b.mobile ? `${b.phoneCode} ${b.mobile}` : null,
    b.plateNo,
    b.carBrand,
    b.carModel,
    b.carColor,
    b.mileageKm != null ? `${b.mileageKm} km` : null,
    b.dateFrom ? `${formatSearchDate(b.dateFrom)} ${b.timeFrom?.slice(0, 5) ?? ''}` : null,
    b.dateTo ? `${formatSearchDate(b.dateTo)} ${b.timeTo?.slice(0, 5) ?? ''}` : null,
    b.actualCheckOut ? formatSearchDateTime(b.actualCheckOut) : null,
    b.estimated_arrival_time ? formatSearchDateTime(b.estimated_arrival_time) : null,
    b.dropOffOption ? DROP_OFF_LABELS[b.dropOffOption] : null,
    b.pickUpOption ? PICK_UP_LABELS[b.pickUpOption] : null,
    b.returnFlight,
    b.parkingType,
    b.washService ? 'Wash' : null,
    b.parkingComments,
    b.paymentStatus && b.bookingStatusId !== 'bookingStatus_completed' ? PAYMENT_STATUS_LABELS[b.paymentStatus] : null,
  ];

  if (!b.dateTo) {
    parts.push('TBC');
  } else if (b.finalPrice !== null) {
    parts.push(formatSearchPrice(b.finalPrice));
    if (b.extraFee) parts.push(formatSearchPrice(b.finalPrice + b.extraFee));
  }

  if (isAdmin) {
    parts.push(b.checkInBy, b.checkOutBy, b.userId ? 'Registered User' : 'Guest');
  }

  return parts.filter(Boolean).join('\n').toLowerCase();
}

/**
 * Predicate for the free-text search: every word typed must appear (case-insensitive, anywhere)
 * in the booking's table data. An empty query matches everything.
 */
export function buildBookingSearchPredicate(query: string, isAdmin: boolean): (booking: Booking) => boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return () => true;
  return (b: Booking): boolean => {
    const text = bookingSearchText(b, isAdmin);
    return words.every((word) => text.includes(word));
  };
}

/** How many of the panel's fields are active — excludes the date range, which is shown separately. */
export function countActiveFilters(state: BookingsFilterState): number {
  let count = 0;
  if (state.status.length) count++;
  if (state.parkingType.length) count++;
  if (state.washService.length) count++;
  if (state.dropOff.length) count++;
  if (state.pickUp.length) count++;
  if (state.source.length) count++;
  if (state.priceMin !== null || state.priceMax !== null) count++;
  if (state.checkInBy.trim()) count++;
  if (state.checkOutBy.trim()) count++;
  if (state.name.trim()) count++;
  if (state.email.trim()) count++;
  if (state.mobile.trim()) count++;
  if (state.bookingReference.trim()) count++;
  if (state.plateNo.trim()) count++;
  if (state.carBrand.trim()) count++;
  if (state.carModel.trim()) count++;
  if (state.carColor.trim()) count++;
  if (state.returnFlight.trim()) count++;
  if (state.parkPlace.trim()) count++;
  return count;
}

function vehicleKey(b: Booking): string | null {
  const parts = [b.carBrand, b.carModel].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : null;
}

function checkInKey(b: Booking): string | null {
  if (!b.dateFrom) return null;
  return `${b.dateFrom} ${b.timeFrom ?? '00:00'}`;
}

function checkOutKey(b: Booking): string | null {
  // Mirrors what the table actually displays: the real checkout time once recorded, otherwise the scheduled one.
  if (b.actualCheckOut) return b.actualCheckOut;
  if (!b.dateTo) return null;
  return `${b.dateTo} ${b.timeTo ?? '00:00'}`;
}

/** String compare with nulls always sorting last, regardless of direction. */
function compareStrings(a: string | null, b: string | null, direction: BookingSortDirection): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const result = a.localeCompare(b, undefined, { sensitivity: 'base' });
  return direction === 'desc' ? -result : result;
}

/** Number compare with nulls (e.g. TBC prices) always sorting last, regardless of direction. */
function compareNumbers(a: number | null, b: number | null, direction: BookingSortDirection): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const result = a - b;
  return direction === 'desc' ? -result : result;
}

function compareBooleans(a: boolean, b: boolean, direction: BookingSortDirection): number {
  const result = Number(a) - Number(b);
  return direction === 'desc' ? -result : result;
}

function fieldComparator(field: BookingSortField, direction: BookingSortDirection): (a: Booking, b: Booking) => number {
  switch (field) {
    case 'status': return (a, b) => compareStrings(a.bookingStatus, b.bookingStatus, direction);
    case 'name': return (a, b) => compareStrings(`${a.name} ${a.surname}`, `${b.name} ${b.surname}`, direction);
    case 'plateNo': return (a, b) => compareStrings(a.plateNo, b.plateNo, direction);
    case 'vehicle': return (a, b) => compareStrings(vehicleKey(a), vehicleKey(b), direction);
    case 'carColor': return (a, b) => compareStrings(a.carColor, b.carColor, direction);
    case 'checkIn': return (a, b) => compareStrings(checkInKey(a), checkInKey(b), direction);
    case 'checkInBy': return (a, b) => compareStrings(a.checkInBy, b.checkInBy, direction);
    case 'dropOff': return (a, b) => compareStrings(a.dropOffOption, b.dropOffOption, direction);
    case 'checkOut': return (a, b) => compareStrings(checkOutKey(a), checkOutKey(b), direction);
    case 'checkOutBy': return (a, b) => compareStrings(a.checkOutBy, b.checkOutBy, direction);
    case 'pickUp': return (a, b) => compareStrings(a.pickUpOption, b.pickUpOption, direction);
    case 'returnFlight': return (a, b) => compareStrings(a.returnFlight, b.returnFlight, direction);
    case 'parkingType': return (a, b) => compareStrings(a.parkingType ?? null, b.parkingType ?? null, direction);
    case 'washService': return (a, b) => compareBooleans(a.washService, b.washService, direction);
    case 'source': return (a, b) => compareBooleans(!!a.userId, !!b.userId, direction);
    case 'finalPrice': return (a, b) => compareNumbers(a.finalPrice, b.finalPrice, direction);
  }
}

/** No-op (returns the input order) when `field` is null — matches the backend's own default ordering. */
export function sortBookings(bookings: Booking[], field: BookingSortField | null, direction: BookingSortDirection): Booking[] {
  if (!field) return bookings;
  return [...bookings].sort(fieldComparator(field, direction));
}

/** Page numbers for a pagination bar, collapsing long runs into a single "-1" ellipsis marker. */
export function computePageNumbers(currentPage: number, totalPages: number): number[] {
  const pages: number[] = [];
  const maxVisiblePages = 5;

  if (totalPages <= maxVisiblePages + 2) {
    for (let i = 1; i <= totalPages; i++) {
      pages.push(i);
    }
    return pages;
  }

  pages.push(1);

  if (currentPage > 3) {
    pages.push(-1);
  }

  const start = Math.max(2, currentPage - 1);
  const end = Math.min(totalPages - 1, currentPage + 1);

  for (let i = start; i <= end; i++) {
    pages.push(i);
  }

  if (currentPage < totalPages - 2) {
    pages.push(-1);
  }

  pages.push(totalPages);

  return pages;
}

// ---------- URL query-param (de)serialization ----------

const PARKING_TYPE_URL_MAP: Record<string, string> = {
  parkingType_covered: 'covered',
  parkingType_uncovered: 'uncovered',
};
const PARKING_TYPE_URL_MAP_INVERSE: Record<string, string> = Object.fromEntries(
  Object.entries(PARKING_TYPE_URL_MAP).map(([id, short]) => [short, id]),
);
const STATUS_URL_MAP: Record<string, string> = {
  bookingStatus_created: 'created',
  bookingStatus_checkedIn: 'checked-in',
  bookingStatus_parked: 'parked',
  bookingStatus_completed: 'completed',
};
const STATUS_URL_MAP_INVERSE: Record<string, string> = Object.fromEntries(
  Object.entries(STATUS_URL_MAP).map(([id, short]) => [short, id]),
);

/** URL value for "no status selected" when the page's default is a status subset (so the default isn't reapplied on reload). */
const ALL_STATUSES_URL_VALUE = 'all';

/**
 * `defaults` is the page's default state: when it preselects statuses and the user cleared them,
 * the URL gets `status=all` so a reload keeps "all statuses" instead of going back to the default.
 */
export function filterStateToQueryParams(state: BookingsFilterState, defaults?: BookingsFilterState): Record<string, string> {
  const params: Record<string, string> = {};
  if (state.dateFrom) params['from'] = state.dateFrom;
  if (state.dateTo) params['to'] = state.dateTo;
  if (state.datePreset) params['preset'] = state.datePreset;
  if (state.status.length) params['status'] = state.status.map((s) => STATUS_URL_MAP[s] ?? s).join(',');
  else if (defaults?.status.length) params['status'] = ALL_STATUSES_URL_VALUE;
  if (state.parkingType.length) params['parkingType'] = state.parkingType.map((p) => PARKING_TYPE_URL_MAP[p] ?? p).join(',');
  if (state.washService.length) params['wash'] = state.washService.join(',');
  if (state.dropOff.length) params['dropOff'] = state.dropOff.join(',');
  if (state.pickUp.length) params['pickUp'] = state.pickUp.join(',');
  if (state.source.length) params['source'] = state.source.join(',');
  if (state.priceMin !== null) params['priceMin'] = String(state.priceMin);
  if (state.priceMax !== null) params['priceMax'] = String(state.priceMax);
  if (state.checkInBy.trim()) params['checkInBy'] = state.checkInBy;
  if (state.checkOutBy.trim()) params['checkOutBy'] = state.checkOutBy;
  if (state.name.trim()) params['name'] = state.name;
  if (state.email.trim()) params['email'] = state.email;
  if (state.mobile.trim()) params['mobile'] = state.mobile;
  if (state.bookingReference.trim()) params['ref'] = state.bookingReference;
  if (state.plateNo.trim()) params['plate'] = state.plateNo;
  if (state.carBrand.trim()) params['brand'] = state.carBrand;
  if (state.carModel.trim()) params['model'] = state.carModel;
  if (state.carColor.trim()) params['color'] = state.carColor;
  if (state.returnFlight.trim()) params['flight'] = state.returnFlight;
  if (state.parkPlace.trim()) params['place'] = state.parkPlace;
  if (state.sortField) {
    params['sortBy'] = state.sortField;
    params['sortDir'] = state.sortDirection;
  }
  return params;
}

const SORT_FIELDS: BookingSortField[] = [
  'status', 'name', 'plateNo', 'vehicle', 'carColor', 'checkIn', 'checkInBy',
  'dropOff', 'checkOut', 'checkOutBy', 'pickUp', 'returnFlight', 'parkingType',
  'washService', 'source', 'finalPrice',
];

export function filterStateFromQueryParams(
  params: Record<string, string | null>,
  fallback: BookingsFilterState,
): BookingsFilterState {
  const get = (key: string): string | null => (params[key] ? params[key] : null);
  const getList = (key: string, inverseMap?: Record<string, string>): string[] => {
    const raw = get(key);
    if (!raw) return [];
    return raw.split(',').filter(Boolean).map((v) => (inverseMap ? inverseMap[v] ?? v : v));
  };

  const sortByRaw = get('sortBy');
  const sortField = sortByRaw && (SORT_FIELDS as string[]).includes(sortByRaw) ? (sortByRaw as BookingSortField) : null;

  return {
    dateFrom: get('from') ?? fallback.dateFrom,
    dateTo: get('to') ?? fallback.dateTo,
    datePreset: get('preset') ?? fallback.datePreset,
    // No status param → the page's default; `status=all` → no status filter.
    status:
      get('status') === null
        ? [...fallback.status]
        : get('status') === ALL_STATUSES_URL_VALUE
          ? []
          : getList('status', STATUS_URL_MAP_INVERSE),
    parkingType: getList('parkingType', PARKING_TYPE_URL_MAP_INVERSE),
    washService: getList('wash'),
    dropOff: getList('dropOff'),
    pickUp: getList('pickUp'),
    source: getList('source'),
    priceMin: get('priceMin') !== null ? Number(get('priceMin')) : null,
    priceMax: get('priceMax') !== null ? Number(get('priceMax')) : null,
    checkInBy: get('checkInBy') ?? '',
    checkOutBy: get('checkOutBy') ?? '',
    name: get('name') ?? '',
    email: get('email') ?? '',
    mobile: get('mobile') ?? '',
    bookingReference: get('ref') ?? '',
    plateNo: get('plate') ?? '',
    carBrand: get('brand') ?? '',
    carModel: get('model') ?? '',
    carColor: get('color') ?? '',
    returnFlight: get('flight') ?? '',
    parkPlace: get('place') ?? '',
    sortField,
    sortDirection: (get('sortDir') as BookingSortDirection) ?? 'asc',
  };
}
