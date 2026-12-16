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

/** Totals for a chosen period (plain calendar dates, any status except deleted bookings). */
export interface PeriodStats {
  checkIns: number;
  checkInsAmount: number;
  /** Check-ins counted above that have no final price yet (they add 0 to the amount). */
  checkInsWithoutPrice: number;
  checkOuts: number;
  checkOutsAmount: number;
  checkOutsWithoutPrice: number;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export async function getPeriodStats(dateFrom: string, dateTo: string): Promise<PeriodStats> {
  const rows = await prisma.$queryRawUnsafe<
    { kind: string; count: bigint; amount: string | null; without_price: bigint }[]
  >(
    `
    SELECT 'in' AS kind, COUNT(*) AS count,
           SUM(COALESCE("finalPrice", 0) + COALESCE("extraFee", 0)) AS amount,
           COUNT(*) FILTER (WHERE "finalPrice" IS NULL) AS without_price
    FROM bookings
    WHERE deleteflag = 0 AND "dateFrom" BETWEEN $1::date AND $2::date
    UNION ALL
    SELECT 'out', COUNT(*),
           SUM(COALESCE("finalPrice", 0) + COALESCE("extraFee", 0)),
           COUNT(*) FILTER (WHERE "finalPrice" IS NULL)
    FROM bookings
    WHERE deleteflag = 0 AND "dateTo" BETWEEN $1::date AND $2::date
    `,
    dateFrom,
    dateTo,
  );
  const get = (kind: string) => rows.find((r) => r.kind === kind);
  const checkIn = get("in");
  const checkOut = get("out");
  return {
    checkIns: Number(checkIn?.count || 0),
    checkInsAmount: Number(checkIn?.amount || 0),
    checkInsWithoutPrice: Number(checkIn?.without_price || 0),
    checkOuts: Number(checkOut?.count || 0),
    checkOutsAmount: Number(checkOut?.amount || 0),
    checkOutsWithoutPrice: Number(checkOut?.without_price || 0),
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
    case "period-check-ins":
    case "period-check-outs": {
      if (!period) return [];
      const column = cardType === "period-check-ins" ? '"dateFrom"' : '"dateTo"';
      const timeColumn = cardType === "period-check-ins" ? '"timeFrom"' : '"timeTo"';
      query = `
        SELECT b.id, b.name, b.surname, b.mobile, pc."phoneCode" as "phoneCodeValue", b."plateNo", b_vb.name AS "carBrand", b_vm.name AS "carModel", b."dateFrom", b."dateTo", b."timeFrom", b."timeTo", b."parkPlace", bs.value AS "bookingStatus"
        FROM bookings b
        LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
        LEFT JOIN vehicle_brands b_vb ON b_vb.id = b."carBrandId"
        LEFT JOIN vehicle_models b_vm ON b_vm.id = b."carModelId"
        LEFT JOIN booking_statuses bs ON bs.id = b."bookingStatusId"
        WHERE b.deleteflag = 0
          AND b.${column} BETWEEN $1::date AND $2::date
        ORDER BY b.${column} ASC, b.${timeColumn} ASC NULLS LAST
      `;
      params.push(period.dateFrom, period.dateTo);
      break;
    }
    default:
      return [];
  }

  const bookings = await prisma.$queryRawUnsafe<DetailBookingRow[]>(query, ...params);

  return bookings.map((b) => ({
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
  }));
}
