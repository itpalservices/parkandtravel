import { prisma } from "../lib/prisma";
import {
  getDayEndMinutes,
  buildSingleDateCondition,
  getNextDay,
  formatMinutesToTime,
} from "../utils/dayEnd.utils";

export interface DashboardStats {
  totalCars: number;
  todayCheckIns: number;
  todayCheckInsAmount: number;
  todayCheckOuts: number;
  todayCheckOutsAmount: number;
  carsForWashToday: number;
  carsForWashTomorrow: number;
}

export interface CheckInOutItem {
  id: string;
  plateNo: string;
  customerName: string;
  phoneNumber: string;
  phoneCode: string | null;
  date: string;
  time: string;
  flightNumber: string;
}

function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = (date.getMonth() + 1).toString().padStart(2, "0");
  const day = date.getDate().toString().padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatTime(time: Date | null): string {
  if (!time) return "";
  const hours = time.getUTCHours().toString().padStart(2, "0");
  const minutes = time.getUTCMinutes().toString().padStart(2, "0");
  return `${hours}:${minutes}`;
}

function formatDisplayDate(date: Date): string {
  const day = date.getDate().toString().padStart(2, "0");
  const month = (date.getMonth() + 1).toString().padStart(2, "0");
  const year = date.getFullYear();
  return `${day}/${month}/${year}`;
}

export async function getDashboardStats(): Promise<DashboardStats> {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = formatDate(today);

  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = formatDate(tomorrow);

  const dayEndMinutes = await getDayEndMinutes();
  
  const todayCheckInCondition = buildSingleDateCondition(todayStr, "dateFrom", dayEndMinutes, "");
  const todayCheckOutCondition = buildSingleDateCondition(todayStr, "dateTo", dayEndMinutes, "");
  const tomorrowCheckOutCondition = buildSingleDateCondition(tomorrowStr, "dateTo", dayEndMinutes, "");

  const totalCarsResult = await prisma.$queryRawUnsafe<{ count: bigint }[]>(`
    SELECT COUNT(*) as count 
    FROM bookings 
    WHERE deleteflag = 0 
      AND "dateFrom" <= '${todayStr}'::date 
      AND "bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
  `);

  const todayCheckInsResult = await prisma.$queryRawUnsafe<{ count: bigint }[]>(`
    SELECT COUNT(*) as count 
    FROM bookings 
    WHERE deleteflag = 0 
      AND ${todayCheckInCondition}
      AND "bookingStatusId" = 'bookingStatus_created'
  `);

  const todayCheckInsAmountResult = await prisma.$queryRawUnsafe<{ amount: bigint }[]>(`
    SELECT SUM("finalPrice")+SUM(COALESCE("extraFee",0)) as amount
    FROM bookings 
    WHERE deleteflag = 0 
      AND ${todayCheckInCondition}
      AND "bookingStatusId" = 'bookingStatus_created'
  `);

  const todayCheckOutsResult = await prisma.$queryRawUnsafe<{ count: bigint }[]>(`
    SELECT COUNT(*) as count 
    FROM bookings 
    WHERE deleteflag = 0 
      AND ${todayCheckOutCondition}
      AND "bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
  `);

  const todayCheckOutsAmountResult = await prisma.$queryRawUnsafe<{ amount: bigint }[]>(`
    SELECT SUM("finalPrice")+SUM(COALESCE("extraFee",0)) as amount 
    FROM bookings 
    WHERE deleteflag = 0 
      AND ${todayCheckOutCondition}
      AND "bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
  `);

  const carsForWashTodayResult = await prisma.$queryRawUnsafe<{ count: bigint }[]>(`
    SELECT COUNT(*) as count 
    FROM bookings 
    WHERE deleteflag = 0 
      AND ${todayCheckOutCondition}
      AND "washService" = true
      AND "bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
  `);

  const carsForWashTomorrowResult = await prisma.$queryRawUnsafe<{ count: bigint }[]>(`
    SELECT COUNT(*) as count 
    FROM bookings 
    WHERE deleteflag = 0 
      AND ${tomorrowCheckOutCondition}
      AND "washService" = true
      AND "bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
  `);

  return {
    totalCars: Number(totalCarsResult[0]?.count || 0),
    todayCheckIns: Number(todayCheckInsResult[0]?.count || 0),
    todayCheckInsAmount: Number(todayCheckInsAmountResult[0]?.amount || 0),
    todayCheckOuts: Number(todayCheckOutsResult[0]?.count || 0),
    todayCheckOutsAmount: Number(todayCheckOutsAmountResult[0]?.amount || 0),
    carsForWashToday: Number(carsForWashTodayResult[0]?.count || 0),
    carsForWashTomorrow: Number(carsForWashTomorrowResult[0]?.count || 0),
  };
}

/** "Period" cards on the dashboard: money received, and money still to collect.
 *
 *  Received: real money taken in the period, by the payment's own date in Cyprus time. It counts
 *  online (Wallee), cash and card payments, minus refunds and check-in/check-out discounts. Rows
 *  that only lower the price (complimentary, waived fees) net to zero and are left out.
 *
 *  Pending: bookings whose check-out date is in the period and still owe money:
 *  price + extra fee - everything paid - discounts/complimentary (the same rule as at check-out). */
export interface PeriodStats {
  receivedTotal: number;
  /** Bookings with at least one payment in the period. */
  receivedBookings: number;
  receivedByMethod: { online: number; cash: number; card: number };
  pendingTotal: number;
  pendingBookings: number;
  /** Bookings checking out in the period that have no price yet, so nothing can be owed. */
  pendingWithoutPrice: number;
  /** Bookings still open with no check-out date (TBC) that started by the period's end: not counted. */
  pendingOpenEnded: number;
}

export type PaymentStage = "booking" | "update" | "checkin" | "checkout";
export type ReceivedMethod = "online" | "cash" | "card";

/** One part of a booking's money received in the period, e.g. "Check-in, cash, EUR 40". */
export interface PaymentLine {
  stage: PaymentStage;
  method: ReceivedMethod;
  amount: number;
  /** First payment of this stage and method in the period, YYYY-MM-DD in Cyprus time. */
  date: string;
}

/** The business runs in Cyprus: a payment belongs to its Cyprus calendar day. */
const LOCAL_TZ = "Asia/Nicosia";

/** For a check-in/check-out table: the cash/card a row counts as. A refund is handed back in cash.
 *  A discount is stored as the full amount under cash/card and then a negative 'discount' row a few
 *  milliseconds later, so the discount is taken off the method of that earlier row. */
function inPersonMethodSql(table: string): string {
  return `CASE t.payment_method
      WHEN 'refund' THEN 'cash'
      WHEN 'discount' THEN COALESCE((
        SELECT p.payment_method FROM ${table} p
        WHERE p.booking_id = t.booking_id AND p.id <> t.id AND p.amount > 0
          AND p.payment_method IN ('cash', 'card') AND p.datetime <= t.datetime
        ORDER BY p.datetime DESC LIMIT 1), 'cash')
      ELSE t.payment_method END`;
}

/** CTE: every real-money payment row dated in the period ($1..$2), of bookings not deleted. */
const PERIOD_PAYMENTS_CTE = `
  period_payments AS (
    SELECT w."bookingId" AS booking_id,
           CASE WHEN w.rn = 1 THEN 'booking' ELSE 'update' END AS stage,
           'online' AS method, w.amount, (w.created_at AT TIME ZONE 'UTC' AT TIME ZONE '${LOCAL_TZ}') AS paid_local
    FROM (
      SELECT wt.*, ROW_NUMBER() OVER (PARTITION BY wt."bookingId" ORDER BY wt.created_at, wt.id) AS rn
      FROM wallee_transactions wt
    ) w
    WHERE (w.created_at AT TIME ZONE 'UTC' AT TIME ZONE '${LOCAL_TZ}')::date BETWEEN $1::date AND $2::date
    UNION ALL
    SELECT t.booking_id, 'checkin', ${inPersonMethodSql("checkin_transactions")}, t.amount, (t.datetime AT TIME ZONE '${LOCAL_TZ}')
    FROM checkin_transactions t
    WHERE t.payment_method IN ('cash', 'card', 'refund', 'discount')
      AND (t.datetime AT TIME ZONE '${LOCAL_TZ}')::date BETWEEN $1::date AND $2::date
    UNION ALL
    SELECT t.booking_id, 'checkout', ${inPersonMethodSql("completion_transactions")}, t.amount, (t.datetime AT TIME ZONE '${LOCAL_TZ}')
    FROM completion_transactions t
    WHERE t.payment_method IN ('cash', 'card', 'refund', 'discount')
      AND (t.datetime AT TIME ZONE '${LOCAL_TZ}')::date BETWEEN $1::date AND $2::date
  ),
  received AS (
    SELECT pp.* FROM period_payments pp
    JOIN bookings b ON b.id = pp.booking_id AND b.deleteflag = 0
  )`;

/** CTE: each booking checking out in the period ($1..$2) with what it costs, paid and still owes. */
const PERIOD_BALANCES_CTE = `
  balances AS (
    SELECT b.id,
      b."finalPrice" IS NULL AS no_price,
      COALESCE(b."finalPrice", 0) + COALESCE(b."extraFee", 0) AS due,
      COALESCE((SELECT SUM(amount) FROM wallee_transactions w WHERE w."bookingId" = b.id), 0)
        + COALESCE((SELECT SUM(amount) FROM checkin_transactions c WHERE c.booking_id = b.id), 0)
        + COALESCE((SELECT SUM(amount) FROM completion_transactions c WHERE c.booking_id = b.id), 0) AS paid,
      -(COALESCE((SELECT SUM(amount) FROM checkin_transactions c WHERE c.booking_id = b.id AND c.amount < 0 AND c.payment_method IN ('discount', 'complimentary')), 0)
        + COALESCE((SELECT SUM(amount) FROM completion_transactions c WHERE c.booking_id = b.id AND c.amount < 0 AND c.payment_method IN ('discount', 'complimentary')), 0)) AS waived
    FROM bookings b
    WHERE b.deleteflag = 0 AND b."dateTo" BETWEEN $1::date AND $2::date
  )`;

/** Balance above this counts as owed (avoids flagging rounding leftovers). */
const OWED_THRESHOLD = 0.005;

const round2 = (n: number) => Math.round(n * 100) / 100;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export async function getPeriodStats(dateFrom: string, dateTo: string): Promise<PeriodStats> {
  const [receivedRows, pendingRows, openEndedRows] = await Promise.all([
    prisma.$queryRawUnsafe<{ method: string | null; total: string | null; bookings: number }[]>(
      `WITH ${PERIOD_PAYMENTS_CTE}
       SELECT method, SUM(amount)::text AS total, COUNT(DISTINCT booking_id)::int AS bookings
       FROM received
       GROUP BY GROUPING SETS ((method), ())`,
      dateFrom,
      dateTo,
    ),
    prisma.$queryRawUnsafe<{ total: string | null; bookings: number; without_price: number }[]>(
      `WITH ${PERIOD_BALANCES_CTE}
       SELECT SUM(due - paid - waived) FILTER (WHERE NOT no_price AND due - paid - waived > ${OWED_THRESHOLD})::text AS total,
              COUNT(*) FILTER (WHERE NOT no_price AND due - paid - waived > ${OWED_THRESHOLD})::int AS bookings,
              COUNT(*) FILTER (WHERE no_price)::int AS without_price
       FROM balances`,
      dateFrom,
      dateTo,
    ),
    prisma.$queryRawUnsafe<{ count: number }[]>(
      `SELECT COUNT(*)::int AS count FROM bookings
       WHERE deleteflag = 0 AND "dateTo" IS NULL AND "dateFrom" <= $1::date
         AND "bookingStatusId" <> 'bookingStatus_completed'`,
      dateTo,
    ),
  ]);

  const byMethod = (method: ReceivedMethod) =>
    round2(Number(receivedRows.find((r) => r.method === method)?.total || 0));
  const overall = receivedRows.find((r) => r.method === null);
  const pending = pendingRows[0];
  return {
    receivedTotal: round2(Number(overall?.total || 0)),
    receivedBookings: overall?.bookings || 0,
    receivedByMethod: { online: byMethod("online"), cash: byMethod("cash"), card: byMethod("card") },
    pendingTotal: round2(Number(pending?.total || 0)),
    pendingBookings: pending?.bookings || 0,
    pendingWithoutPrice: pending?.without_price || 0,
    pendingOpenEnded: openEndedRows[0]?.count || 0,
  };
}

interface BookingRow {
  id: string;
  plateNo: string | null;
  name: string;
  surname: string;
  mobile: string | null;
  phoneCodeValue: string | null;
  dateFrom: Date;
  dateTo: Date;
  timeFrom: Date | null;
  timeTo: Date | null;
  returnFlight: string | null;
}

export async function getCheckIns(
  dateFrom: string,
  dateTo: string
): Promise<CheckInOutItem[]> {
  const dayEndMinutes = await getDayEndMinutes();
  let dateCondition = `"dateFrom" >= '${dateFrom}'::date AND "dateFrom" <= '${dateTo}'::date`;
  
  if (dayEndMinutes > 0) {
    const extendedDate = getNextDay(dateTo);
    const timeLimit = formatMinutesToTime(dayEndMinutes);
    dateCondition = `(
      ("dateFrom" >= '${dateFrom}'::date AND "dateFrom" < '${extendedDate}'::date)
      OR ("dateFrom" = '${extendedDate}'::date AND "timeFrom" IS NOT NULL AND "timeFrom" <= '${timeLimit}'::time)
    )`;
  }

  const bookings = await prisma.$queryRawUnsafe<BookingRow[]>(`
    SELECT b.id, b."plateNo", b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue",
      b."dateFrom", b."timeFrom", b."returnFlight"
    FROM bookings b
    LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
    WHERE b.deleteflag = 0 
      AND ${dateCondition}
      AND b."bookingStatusId" = 'bookingStatus_created'
    ORDER BY b."dateFrom" ASC, b."timeFrom" ASC
  `);

  return bookings.map((b) => ({
    id: b.id,
    plateNo: b.plateNo || "",
    customerName: `${b.name} ${b.surname}`.trim(),
    phoneNumber: b.mobile || "",
    phoneCode: b.phoneCodeValue,
    date: formatDisplayDate(new Date(b.dateFrom)),
    time: formatTime(b.timeFrom),
    flightNumber: b.returnFlight || "",
  }));
}

export async function getCheckOuts(
  dateFrom: string,
  dateTo: string
): Promise<CheckInOutItem[]> {
  const dayEndMinutes = await getDayEndMinutes();
  let dateCondition = `"dateTo" >= '${dateFrom}'::date AND "dateTo" <= '${dateTo}'::date`;
  
  if (dayEndMinutes > 0) {
    const extendedDate = getNextDay(dateTo);
    const timeLimit = formatMinutesToTime(dayEndMinutes);
    dateCondition = `(
      ("dateTo" >= '${dateFrom}'::date AND "dateTo" < '${extendedDate}'::date)
      OR ("dateTo" = '${extendedDate}'::date AND "timeTo" IS NOT NULL AND "timeTo" <= '${timeLimit}'::time)
    )`;
  }

  const bookings = await prisma.$queryRawUnsafe<BookingRow[]>(`
    SELECT b.id, b."plateNo", b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue",
      b."dateTo", b."timeTo", b."returnFlight"
    FROM bookings b
    LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
    WHERE b.deleteflag = 0 
      AND ${dateCondition}
      AND b."bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
    ORDER BY b."dateTo" ASC, b."timeTo" ASC
  `);

  return bookings.map((b) => ({
    id: b.id,
    plateNo: b.plateNo || "",
    customerName: `${b.name} ${b.surname}`.trim(),
    phoneNumber: b.mobile || "",
    phoneCode: b.phoneCodeValue,
    date: formatDisplayDate(new Date(b.dateTo)),
    time: formatTime(b.timeTo),
    flightNumber: b.returnFlight || "",
  }));
}

export interface DashboardDetailItem {
  id: string;
  customerName: string;
  phoneNumber: string;
  phoneCode: string | null;
  plateNo: string;
  vehicleModel: string;
  checkIn: string;
  checkOut: string;
  parkPlace?: string;
  /** Only for the period cards, which mix statuses. */
  bookingStatus?: string;
  /** Received card: money taken from this booking in the period, and its parts. */
  receivedAmount?: number;
  paymentLines?: PaymentLine[];
  /** Pending card: price (incl. extra fee), money paid, discounts given, and what is still owed. */
  price?: number;
  paid?: number;
  discount?: number;
  balance?: number;
}

interface DetailBookingRow {
  id: string;
  name: string | null;
  surname: string | null;
  mobile: string | null;
  phoneCodeValue: string | null;
  plateNo: string | null;
  carBrand: string | null;
  carModel: string | null;
  dateFrom: Date;
  dateTo: Date;
  timeFrom: Date | null;
  timeTo: Date | null;
  parkPlace: string | null;
  bookingStatus?: string | null;
}

export async function getCardDetails(
  cardType: string,
  period?: { dateFrom: string; dateTo: string },
): Promise<DashboardDetailItem[]> {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = formatDate(today);

  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = formatDate(tomorrow);

  const dayEndMinutes = await getDayEndMinutes();
  const todayCheckInCondition = buildSingleDateCondition(todayStr, "dateFrom", dayEndMinutes, "");
  const todayCheckOutCondition = buildSingleDateCondition(todayStr, "dateTo", dayEndMinutes, "");
  const tomorrowCheckOutCondition = buildSingleDateCondition(tomorrowStr, "dateTo", dayEndMinutes, "");

  let query = "";
  const params: string[] = [];

  switch (cardType) {
    case "total-cars":
      query = `
        SELECT b.id, b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue", b."plateNo", b_vb.name AS "carBrand", b_vm.name AS "carModel", b."dateFrom", b."dateTo", b."timeFrom", b."timeTo", b."parkPlace"
        FROM bookings b
        LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
        LEFT JOIN vehicle_brands b_vb ON b_vb.id = b."carBrandId"
        LEFT JOIN vehicle_models b_vm ON b_vm.id = b."carModelId"
        WHERE b.deleteflag = 0
          AND b."dateFrom" <= '${todayStr}'::date
          AND b."bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
        ORDER BY b."dateFrom" DESC
      `;
      break;
    case "today-check-ins":
      query = `
        SELECT b.id, b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue", b."plateNo", b_vb.name AS "carBrand", b_vm.name AS "carModel", b."dateFrom", b."dateTo", b."timeFrom", b."timeTo", NULL as "parkPlace"
        FROM bookings b
        LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
        LEFT JOIN vehicle_brands b_vb ON b_vb.id = b."carBrandId"
        LEFT JOIN vehicle_models b_vm ON b_vm.id = b."carModelId"
        WHERE b.deleteflag = 0
          AND ${todayCheckInCondition}
          AND b."bookingStatusId" = 'bookingStatus_created'
        ORDER BY b."timeFrom" ASC
      `;
      break;
    case "today-check-outs":
      query = `
        SELECT b.id, b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue", b."plateNo", b_vb.name AS "carBrand", b_vm.name AS "carModel", b."dateFrom", b."dateTo", b."timeFrom", b."timeTo", b."parkPlace"
        FROM bookings b
        LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
        LEFT JOIN vehicle_brands b_vb ON b_vb.id = b."carBrandId"
        LEFT JOIN vehicle_models b_vm ON b_vm.id = b."carModelId"
        WHERE b.deleteflag = 0
          AND ${todayCheckOutCondition}
          AND b."bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
        ORDER BY b."timeTo" ASC
      `;
      break;
    case "wash-today":
      query = `
        SELECT b.id, b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue", b."plateNo", b_vb.name AS "carBrand", b_vm.name AS "carModel", b."dateFrom", b."dateTo", b."timeFrom", b."timeTo", b."parkPlace"
        FROM bookings b
        LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
        LEFT JOIN vehicle_brands b_vb ON b_vb.id = b."carBrandId"
        LEFT JOIN vehicle_models b_vm ON b_vm.id = b."carModelId"
        WHERE b.deleteflag = 0
          AND ${todayCheckOutCondition}
          AND b."washService" = true
          AND b."bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
        ORDER BY b."timeTo" ASC
      `;
      break;
    case "wash-tomorrow":
      query = `
        SELECT b.id, b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue", b."plateNo", b_vb.name AS "carBrand", b_vm.name AS "carModel", b."dateFrom", b."dateTo", b."timeFrom", b."timeTo", b."parkPlace"
        FROM bookings b
        LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
        LEFT JOIN vehicle_brands b_vb ON b_vb.id = b."carBrandId"
        LEFT JOIN vehicle_models b_vm ON b_vm.id = b."carModelId"
        WHERE b.deleteflag = 0
          AND ${tomorrowCheckOutCondition}
          AND b."washService" = true
          AND b."bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked')
        ORDER BY b."timeTo" ASC
      `;
      break;
    case "period-received":
      return period ? getReceivedDetails(period) : [];
    case "period-pending":
      return period ? getPendingDetails(period) : [];
    default:
      return [];
  }

  const bookings = await prisma.$queryRawUnsafe<DetailBookingRow[]>(query, ...params);
  return bookings.map(toDetailItem);
}

function toDetailItem(b: DetailBookingRow): DashboardDetailItem {
  return {
    id: b.id,
    customerName: `${b.name || ""} ${b.surname || ""}`.trim(),
    phoneNumber: b.mobile || "",
    phoneCode: b.phoneCodeValue || null,
    plateNo: b.plateNo || "",
    vehicleModel: `${b.carBrand || ""} ${b.carModel || ""}`.trim(),
    checkIn: `${formatDisplayDate(new Date(b.dateFrom))} ${formatTime(b.timeFrom)}`,
    checkOut: b.dateTo ? `${formatDisplayDate(new Date(b.dateTo))} ${formatTime(b.timeTo)}` : '',
    parkPlace: b.parkPlace || undefined,
    bookingStatus: b.bookingStatus || undefined,
  };
}

/** The given bookings with what the detail lists show, keyed by booking id. */
async function getDetailRowsByIds(ids: string[]): Promise<Map<string, DetailBookingRow>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.$queryRawUnsafe<DetailBookingRow[]>(
    `SELECT b.id, b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue", b."plateNo", b_vb.name AS "carBrand", b_vm.name AS "carModel", b."dateFrom", b."dateTo", b."timeFrom", b."timeTo", b."parkPlace", bs.value AS "bookingStatus"
     FROM bookings b
     LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
     LEFT JOIN vehicle_brands b_vb ON b_vb.id = b."carBrandId"
     LEFT JOIN vehicle_models b_vm ON b_vm.id = b."carModelId"
     LEFT JOIN booking_statuses bs ON bs.id = b."bookingStatusId"
     WHERE b.id = ANY($1::uuid[])`,
    ids,
  );
  return new Map(rows.map((r) => [r.id, r]));
}

const STAGE_ORDER: PaymentStage[] = ["booking", "update", "checkin", "checkout"];

/** Received card: each booking paid in the period, with its payments by stage and method,
 *  listed in the order of its first payment. */
async function getReceivedDetails(period: { dateFrom: string; dateTo: string }): Promise<DashboardDetailItem[]> {
  const lines = await prisma.$queryRawUnsafe<
    { booking_id: string; stage: PaymentStage; method: ReceivedMethod; amount: string; first_date: string; first_at: Date }[]
  >(
    `WITH ${PERIOD_PAYMENTS_CTE}
     SELECT booking_id, stage, method, SUM(amount)::text AS amount,
            to_char(MIN(paid_local), 'YYYY-MM-DD') AS first_date, MIN(paid_local) AS first_at
     FROM received
     GROUP BY booking_id, stage, method`,
    period.dateFrom,
    period.dateTo,
  );

  const byBooking = new Map<string, { lines: PaymentLine[]; firstAt: number }>();
  for (const l of lines) {
    const entry = byBooking.get(l.booking_id) ?? { lines: [], firstAt: Infinity };
    entry.lines.push({ stage: l.stage, method: l.method, amount: round2(Number(l.amount)), date: l.first_date });
    entry.firstAt = Math.min(entry.firstAt, new Date(l.first_at).getTime());
    byBooking.set(l.booking_id, entry);
  }

  const rows = await getDetailRowsByIds([...byBooking.keys()]);
  return [...byBooking.entries()]
    .filter(([id]) => rows.has(id))
    .sort((a, b) => a[1].firstAt - b[1].firstAt)
    .map(([id, entry]) => {
      const paymentLines = entry.lines.sort(
        (a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) || a.method.localeCompare(b.method),
      );
      return {
        ...toDetailItem(rows.get(id)!),
        receivedAmount: round2(paymentLines.reduce((sum, l) => sum + l.amount, 0)),
        paymentLines,
      };
    });
}

/** Pending card: bookings checking out in the period that still owe money, by check-out. */
async function getPendingDetails(period: { dateFrom: string; dateTo: string }): Promise<DashboardDetailItem[]> {
  const owed = await prisma.$queryRawUnsafe<{ id: string; due: string; paid: string; waived: string }[]>(
    `WITH ${PERIOD_BALANCES_CTE}
     SELECT bal.id, bal.due::text AS due, bal.paid::text AS paid, bal.waived::text AS waived
     FROM balances bal
     JOIN bookings b ON b.id = bal.id
     WHERE NOT bal.no_price AND bal.due - bal.paid - bal.waived > ${OWED_THRESHOLD}
     ORDER BY b."dateTo" ASC, b."timeTo" ASC NULLS LAST`,
    period.dateFrom,
    period.dateTo,
  );
  const rows = await getDetailRowsByIds(owed.map((o) => o.id));
  return owed
    .filter((o) => rows.has(o.id))
    .map((o) => {
      const price = round2(Number(o.due));
      const paid = round2(Number(o.paid));
      const discount = round2(Number(o.waived));
      return { ...toDetailItem(rows.get(o.id)!), price, paid, discount, balance: round2(price - paid - discount) };
    });
}
