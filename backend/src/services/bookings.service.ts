import { prisma } from "../lib/prisma";
import { normalizePlate } from "../lib/plate";
import {
  getVehicleNames,
  validateVehicleIds,
  vehicleColumnsSql,
  vehicleJoinsSql,
  VehicleRequirements,
} from "./vehicles.service";
import {
  getDayEndMinutes,
  buildDateFromCondition,
  buildDateToCondition,
  buildBothDatesCondition,
  getNextDay,
  formatMinutesToTime,
} from "../utils/dayEnd.utils";
import { sendBookingConfirmationEmail, sendDocumentEmail } from "./email.service";
import { checkAvailability } from "./availability.service";
import { createReceipt, ReceiptLineInput } from "./receipt.service";
import { generateReceiptPdf, generateCheckinReceiptPdf, generateCheckinReceiptZpl, generateThermalReceiptZpl, generateBookingTagZpl, generateBookingTagPdf, ReceiptPdfData, CheckinReceiptData, BookingTagData } from "./pdf.service";
import { uploadPdfToS3, uploadCheckinReceiptToS3, getPresignedUrl } from "./upload.service";
import { PDFDocument } from "pdf-lib";
import {
  getPriceSettings,
  calculateDays,
  calculateProgressivePrice,
  calculateExtraFeeProgressive,
  hasAirportDelivery,
} from "./pricing.service";

async function getEmailDescription(): Promise<string | null> {
  const result = await prisma.$queryRawUnsafe<{ value: string | null }[]>(
    `SELECT value FROM configuration_settings WHERE id = $1`,
    'configurationSetting_emailDescription'
  );
  return result.length > 0 ? result[0].value : null;
}

interface GetBookingsParams {
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  page: number;
  limit: number;
  userId?: string;
  filterBy?: 'check-ins' | 'check-outs' | 'both';
  /** Admin/driver only: leave overstayed and unknown-checkout parked bookings out of this
   *  result set — they're shown instead in the dedicated overstayed table. */
  excludeOverstayed?: boolean;
  /** super_admin page: only completed, non-dismissed bookings whose receipt was never emailed or printed. */
  undeliveredReceiptsOnly?: boolean;
}

/** A checked-in or parked booking that either has no scheduled check-out yet, or whose check-out has
 *  already passed as of today — the set shown in the dedicated "overstayed" table. */
const OVERSTAYED_OR_UNKNOWN_CONDITION =
  `b."bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked') AND (b."dateTo" IS NULL OR b."dateTo" < CURRENT_DATE)`;

interface BookingResponse {
  id: string;
  bookingReference: string | null;
  name: string;
  surname: string;
  email: string | null;
  returnFlight: string | null;
  dateFrom: string;
  timeFrom: string | null;
  dateTo: string | null;
  timeTo: string | null;
  mobile: string | null;
  phoneCodeId: string | null;
  phoneCode?: string | null;
  plateNo: string | null;
  carBrand: string | null;
  carModel: string | null;
  carColor: string | null;
  carBrandId: string | null;
  carModelId: string | null;
  carColorId: string | null;
  parkingType: string | null;
  parkingTypeId: string | null;
  adults: number | null;
  washService: boolean;
  finalPrice: number | null;
  deductedAmount: number | null;
  discountPercentage: number | null;
  dropOffOption: string | null;
  pickUpOption: string | null;
  userId: string | null;
  bookingStatusId: string | null;
  bookingStatus: string | null;
  parkPlace: string | null;
  keepKeys: boolean | null;
  mileageKm: number | null;
  parkingComments: string | null;
  actualCheckIn: string | null;
  actualCheckOut: string | null;
  extraFee: number | null;
  deleteflag: number;
  walleePaidAmount: number;
  checkinPaidAmount: number;
  completionPaidAmount: number;
  /** Amount permanently waived off the price via a check-in discount/complimentary pair
   *  (negative 'discount'/'complimentary' rows in checkin_transactions). Already factored
   *  into paymentStatus below; exposed so the frontend's own remaining-balance math at
   *  checkout stays correct too. */
  waivedAmount: number;
  paidAmount: number;
  checkInBy: string | null;
  checkOutBy: string | null;
  paymentStatus: 'paid' | 'partial' | 'overpaid' | 'unpaid' | null;
  isPrepaid: boolean;
  walleePayment: { amount: number; createdAt: string } | null;
  estimated_arrival_time: string | null;
  thumbnailUrl: string | null;
}

function derivePaymentStatus(
  finalPrice: number | null,
  paidAmount: number
): 'paid' | 'partial' | 'overpaid' | 'unpaid' | null {
  if (finalPrice === null) return null;
  if (paidAmount === 0) return 'unpaid';
  if (paidAmount === finalPrice) return 'paid';
  if (paidAmount < finalPrice) return 'partial';
  return 'overpaid';
}

function formatDate(date: Date | null): string | null {
  if (!date) return null;
  return date.toISOString().split("T")[0];
}

function formatTime(time: Date | null): string | null {
  if (!time) return null;
  return time.toISOString().split("T")[1].substring(0, 8);
}

function isValidDateFormat(dateStr: string): boolean {
  const regex = /^\d{4}-\d{2}-\d{2}$/;
  if (!regex.test(dateStr)) return false;
  const date = new Date(dateStr);
  return !isNaN(date.getTime());
}

/**
 * Check-out may be on the same day as check-in, but then its time must be later than the check-in
 * time. Dates are "YYYY-MM-DD" and times "HH:mm" (or "HH:mm:ss"), so string comparison orders them.
 * Returns an error message, or null when the order is valid or there is nothing to compare.
 */
function getCheckOutOrderError(
  checkInDate?: string | null,
  checkInTime?: string | null,
  checkOutDate?: string | null,
  checkOutTime?: string | null,
): string | null {
  if (!checkInDate || !checkOutDate) return null;
  const inDate = checkInDate.substring(0, 10);
  const outDate = checkOutDate.substring(0, 10);
  if (outDate < inDate) return "Check-out date cannot be before the check-in date";
  if (outDate === inDate && checkInTime && checkOutTime && checkOutTime.substring(0, 5) <= checkInTime.substring(0, 5)) {
    return "Check-out time must be later than the check-in time on the same day";
  }
  return null;
}

function isDateInPast(dateStr: string): boolean {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const inputDate = new Date(dateStr);
  inputDate.setHours(0, 0, 0, 0);
  return inputDate < today;
}

function isValidUUID(str: string): boolean {
  const uuidRegex =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(str);
}

export async function getBookings(params: GetBookingsParams): Promise<{
  data: BookingResponse[];
  meta: { total: number; page: number };
}> {
  const { dateFrom, dateTo, search, page, limit, userId, filterBy = 'both', excludeOverstayed, undeliveredReceiptsOnly } = params;
  const dayEndMinutes = await getDayEndMinutes();

  const whereConditions: string[] = [
    `b.deleteflag = 0`,
  ];

  if (userId) {
    whereConditions.push(`b."userId" = '${userId}'`);
  }

  if (dateFrom && dateTo) {
    if (filterBy === 'check-ins') {
      whereConditions.push(buildDateFromCondition(dateFrom, dateTo, dayEndMinutes, "b"));
    } else if (filterBy === 'check-outs') {
      const dateToCondition = buildDateToCondition(dateFrom, dateTo, dayEndMinutes, "b");
      whereConditions.push(
        `(${dateToCondition} OR (b."actualCheckOut" IS NOT NULL AND b."actualCheckOut"::date >= '${dateFrom}'::date AND b."actualCheckOut"::date <= '${dateTo}'::date))`,
      );
    } else {
      whereConditions.push(buildBothDatesCondition(dateFrom, dateTo, dayEndMinutes, "b"));
    }
  } else if (dateFrom) {
    if (filterBy === 'check-ins') {
      whereConditions.push(
        `(b."dateFrom" >= '${dateFrom}'::date)`,
      );
    } else if (filterBy === 'check-outs') {
      whereConditions.push(
        `((b."dateTo" >= '${dateFrom}'::date) OR (b."actualCheckOut" IS NOT NULL AND b."actualCheckOut"::date >= '${dateFrom}'::date))`,
      );
    } else {
      whereConditions.push(
        `(b."dateFrom" >= '${dateFrom}'::date OR b."dateTo" >= '${dateFrom}'::date)`,
      );
    }
  } else if (dateTo) {
    if (dayEndMinutes > 0) {
      const extendedDate = getNextDay(dateTo);
      const timeLimit = formatMinutesToTime(dayEndMinutes);
      if (filterBy === 'check-ins') {
        whereConditions.push(
          `(b."dateFrom" < '${extendedDate}'::date OR (b."dateFrom" = '${extendedDate}'::date AND b."timeFrom" IS NOT NULL AND b."timeFrom" <= '${timeLimit}'::time))`,
        );
      } else if (filterBy === 'check-outs') {
        whereConditions.push(
          `((b."dateTo" < '${extendedDate}'::date OR (b."dateTo" = '${extendedDate}'::date AND b."timeTo" IS NOT NULL AND b."timeTo" <= '${timeLimit}'::time)) OR (b."actualCheckOut" IS NOT NULL AND b."actualCheckOut"::date <= '${dateTo}'::date))`,
        );
      } else {
        whereConditions.push(
          `((b."dateFrom" < '${extendedDate}'::date OR (b."dateFrom" = '${extendedDate}'::date AND b."timeFrom" IS NOT NULL AND b."timeFrom" <= '${timeLimit}'::time)) OR (b."dateTo" < '${extendedDate}'::date OR (b."dateTo" = '${extendedDate}'::date AND b."timeTo" IS NOT NULL AND b."timeTo" <= '${timeLimit}'::time)))`,
        );
      }
    } else {
      if (filterBy === 'check-ins') {
        whereConditions.push(
          `(b."dateFrom" <= '${dateTo}'::date)`,
        );
      } else if (filterBy === 'check-outs') {
        whereConditions.push(
          `((b."dateTo" <= '${dateTo}'::date) OR (b."actualCheckOut" IS NOT NULL AND b."actualCheckOut"::date <= '${dateTo}'::date))`,
        );
      } else {
        whereConditions.push(
          `(b."dateFrom" <= '${dateTo}'::date OR b."dateTo" <= '${dateTo}'::date)`,
        );
      }
    }
  }

  if (search) {
    const searchLower = search.toLowerCase().replace(/'/g, "''");
    whereConditions.push(
      `(LOWER(b.name) LIKE '%${searchLower}%' OR LOWER(b.surname) LIKE '%${searchLower}%' OR LOWER(b.email) LIKE '%${searchLower}%' OR LOWER(b."plateNo") LIKE '%${searchLower}%')`,
    );
  }

  let whereClause = whereConditions.join(" AND ");

  const userIdFilter = userId ? ` AND b."userId" = '${userId}'` : '';

  if (filterBy === 'both' && dateFrom) {
    whereClause += ` OR (b."bookingStatusId" IN ('bookingStatus_checkedIn', 'bookingStatus_parked') AND b."dateTo" < '${dateFrom}'::date AND b.deleteflag = 0${userIdFilter})`;
  }

  if (filterBy === 'both') {
    if (dateFrom && dateTo) {
      whereClause += ` OR (b."actualCheckOut" IS NOT NULL AND b."actualCheckOut"::date >= '${dateFrom}'::date AND b."actualCheckOut"::date <= '${dateTo}'::date AND b.deleteflag = 0${userIdFilter})`;
    } else if (dateFrom) {
      whereClause += ` OR (b."actualCheckOut" IS NOT NULL AND b."actualCheckOut"::date >= '${dateFrom}'::date AND b.deleteflag = 0${userIdFilter})`;
    } else if (dateTo) {
      whereClause += ` OR (b."actualCheckOut" IS NOT NULL AND b."actualCheckOut"::date <= '${dateTo}'::date AND b.deleteflag = 0${userIdFilter})`;
    }
  }

  if (excludeOverstayed) {
    whereClause = `(${whereClause}) AND NOT (${OVERSTAYED_OR_UNKNOWN_CONDITION})`;
  }

  if (undeliveredReceiptsOnly) {
    whereClause = `(${whereClause}) AND b."bookingStatusId" = 'bookingStatus_completed' AND b."emailSent" = false AND b."dismissFlag" = false`;
  }

  const countQuery = `SELECT COUNT(*) as count FROM bookings b WHERE ${whereClause}`;
  const countResult =
    await prisma.$queryRawUnsafe<{ count: bigint }[]>(countQuery);
  const total = Number(countResult[0].count);

  const offset = (page - 1) * limit;
  const dataQuery = `
    SELECT
      b.id,
      b.booking_reference as "bookingReference",
      b.name,
      b.surname,
      b.email,
      b."returnFlight",
      b."dateFrom",
      b."timeFrom",
      b."dateTo",
      b."timeTo",
      b.mobile,
      b."phoneCodeId",
      pc."phoneCode" as "phoneCodeValue",
      b."plateNo",
      ${vehicleColumnsSql("b")},
      b."parkingTypeId",
      pt.name as "parkingTypeName",
      b.adults,
      b."washService",
      b."finalPrice",
      b."deductedAmount",
      b."discountPercentage",
      b."dropOffOption",
      b."pickUpOption",
      b.deleteflag,
      b."userId",
      b."bookingStatusId",
      bs.value as "bookingStatusValue",
      b."parkPlace",
      b."keepKeys",
      b."mileageKm",
      b."parkingComments",
      b."actualCheckIn",
      b."actualCheckOut",
      b."extraFee",
      b."checkInBy",
      b."checkOutBy",
      COALESCE((SELECT SUM(wt.amount) FROM wallee_transactions wt WHERE wt."bookingId" = b.id), 0) as "walleePaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM checkin_transactions ct WHERE ct.booking_id = b.id), 0) as "checkinPaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM completion_transactions ct WHERE ct.booking_id = b.id), 0) as "completionPaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM checkin_transactions ct WHERE ct.booking_id = b.id AND ct.amount < 0 AND ct.payment_method IN ('discount', 'complimentary')), 0) as "checkinWaivedAmount",
      b."estimated_arrival_time",
      (SELECT url FROM booking_images bi WHERE bi."bookingId" = b.id ORDER BY bi.created_at ASC LIMIT 1) as "thumbnailUrl",
      CASE
        WHEN b."bookingStatusId" = 'bookingStatus_created'
          THEN b."dateFrom" + COALESCE(b."timeFrom", '00:00:00'::time)
        ELSE
          COALESCE(b."dateTo", b."dateFrom") + COALESCE(b."timeTo", '23:59:59'::time)
      END AS "sortingDatetime"
    FROM bookings b
    ${vehicleJoinsSql("b")}
    LEFT JOIN parking_types pt ON b."parkingTypeId" = pt.id
    LEFT JOIN booking_statuses bs ON b."bookingStatusId" = bs.id
    LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
    WHERE ${whereClause}
    ORDER BY "sortingDatetime" ASC
  `;

  const bookings = await prisma.$queryRawUnsafe<any[]>(dataQuery);

  const data: BookingResponse[] = bookings.map((b: any) => ({
    id: b.id,
    bookingReference: b.bookingReference || null,
    name: b.name,
    surname: b.surname,
    email: b.email,
    returnFlight: b.returnFlight,
    dateFrom: formatDate(b.dateFrom)!,
    timeFrom: formatTime(b.timeFrom),
    dateTo: formatDate(b.dateTo),
    timeTo: formatTime(b.timeTo),
    mobile: b.mobile,
    phoneCodeId: b.phoneCodeId || null,
    phoneCode: b.phoneCodeValue || null,
    plateNo: b.plateNo,
    carBrand: b.carBrand,
    carModel: b.carModel,
    carColor: b.carColor,
    carBrandId: b.carBrandId,
    carModelId: b.carModelId,
    carColorId: b.carColorId,
    parkingType: b.parkingTypeName,
    parkingTypeId: b.parkingTypeId || null,
    adults: b.adults,
    washService: b.washService ?? false,
    finalPrice: b.finalPrice !== null ? parseFloat(b.finalPrice) : null,
    deductedAmount: b.deductedAmount !== null ? parseFloat(b.deductedAmount) : null,
    discountPercentage: b.discountPercentage !== null ? parseFloat(b.discountPercentage) : null,
    dropOffOption: b.dropOffOption || null,
    pickUpOption: b.pickUpOption || null,
    userId: b.userId || null,
    bookingStatusId: b.bookingStatusId || null,
    bookingStatus: b.bookingStatusValue || null,
    parkPlace: b.parkPlace || null,
    keepKeys: b.keepKeys ?? null,
    mileageKm: b.mileageKm ?? null,
    parkingComments: b.parkingComments || null,
    actualCheckIn: b.actualCheckIn ? b.actualCheckIn.toISOString() : null,
    actualCheckOut: b.actualCheckOut ? b.actualCheckOut.toISOString() : null,
    extraFee: b.extraFee !== null ? parseFloat(b.extraFee) : null,
    deleteflag: b.deleteflag,
    walleePaidAmount: parseFloat(b.walleePaidAmount ?? '0'),
    checkinPaidAmount: parseFloat(b.checkinPaidAmount ?? '0'),
    completionPaidAmount: parseFloat(b.completionPaidAmount ?? '0'),
    waivedAmount: Math.abs(parseFloat(b.checkinWaivedAmount ?? '0')),
    paidAmount: parseFloat(b.walleePaidAmount ?? '0') + parseFloat(b.checkinPaidAmount ?? '0'),
    checkInBy: b.checkInBy,
    checkOutBy: b.checkOutBy,
    paymentStatus: derivePaymentStatus(
      b.finalPrice !== null ? parseFloat(b.finalPrice) - Math.abs(parseFloat(b.checkinWaivedAmount ?? '0')) : null,
      parseFloat(b.walleePaidAmount ?? '0') + parseFloat(b.checkinPaidAmount ?? '0')
    ),
    isPrepaid: parseFloat(b.walleePaidAmount ?? '0') > 0,
    walleePayment: null,
    estimated_arrival_time: b.estimated_arrival_time,
    thumbnailUrl: b.thumbnailUrl || null,
  }));

  return {
    data,
    meta: { total, page },
  };
}

/** Admin/driver only: parked bookings that are overstayed (check-out already passed) or
 *  whose check-out is still unknown. Deliberately ignores the date-range filter — these
 *  need attention regardless of whatever window the main table is currently scoped to. */
export async function getOverstayedBookings(): Promise<{ data: BookingResponse[] }> {
  const dataQuery = `
    SELECT
      b.id,
      b.booking_reference as "bookingReference",
      b.name,
      b.surname,
      b.email,
      b."returnFlight",
      b."dateFrom",
      b."timeFrom",
      b."dateTo",
      b."timeTo",
      b.mobile,
      b."phoneCodeId",
      pc."phoneCode" as "phoneCodeValue",
      b."plateNo",
      ${vehicleColumnsSql("b")},
      b."parkingTypeId",
      pt.name as "parkingTypeName",
      b.adults,
      b."washService",
      b."finalPrice",
      b."deductedAmount",
      b."discountPercentage",
      b."dropOffOption",
      b."pickUpOption",
      b.deleteflag,
      b."userId",
      b."bookingStatusId",
      bs.value as "bookingStatusValue",
      b."parkPlace",
      b."keepKeys",
      b."mileageKm",
      b."parkingComments",
      b."actualCheckIn",
      b."actualCheckOut",
      b."extraFee",
      b."checkInBy",
      b."checkOutBy",
      COALESCE((SELECT SUM(wt.amount) FROM wallee_transactions wt WHERE wt."bookingId" = b.id), 0) as "walleePaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM checkin_transactions ct WHERE ct.booking_id = b.id), 0) as "checkinPaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM completion_transactions ct WHERE ct.booking_id = b.id), 0) as "completionPaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM checkin_transactions ct WHERE ct.booking_id = b.id AND ct.amount < 0 AND ct.payment_method IN ('discount', 'complimentary')), 0) as "checkinWaivedAmount",
      b."estimated_arrival_time",
      (SELECT url FROM booking_images bi WHERE bi."bookingId" = b.id ORDER BY bi.created_at ASC LIMIT 1) as "thumbnailUrl",
      COALESCE(b."dateTo", b."dateFrom") + COALESCE(b."timeTo", '23:59:59'::time) AS "sortingDatetime"
    FROM bookings b
    ${vehicleJoinsSql("b")}
    LEFT JOIN parking_types pt ON b."parkingTypeId" = pt.id
    LEFT JOIN booking_statuses bs ON b."bookingStatusId" = bs.id
    LEFT JOIN phone_codes pc ON b."phoneCodeId" = pc.id
    WHERE b.deleteflag = 0 AND ${OVERSTAYED_OR_UNKNOWN_CONDITION}
    ORDER BY "sortingDatetime" ASC
  `;

  const bookings = await prisma.$queryRawUnsafe<any[]>(dataQuery);

  const data: BookingResponse[] = bookings.map((b: any) => ({
    id: b.id,
    bookingReference: b.bookingReference || null,
    name: b.name,
    surname: b.surname,
    email: b.email,
    returnFlight: b.returnFlight,
    dateFrom: formatDate(b.dateFrom)!,
    timeFrom: formatTime(b.timeFrom),
    dateTo: formatDate(b.dateTo),
    timeTo: formatTime(b.timeTo),
    mobile: b.mobile,
    phoneCodeId: b.phoneCodeId || null,
    phoneCode: b.phoneCodeValue || null,
    plateNo: b.plateNo,
    carBrand: b.carBrand,
    carModel: b.carModel,
    carColor: b.carColor,
    carBrandId: b.carBrandId,
    carModelId: b.carModelId,
    carColorId: b.carColorId,
    parkingType: b.parkingTypeName,
    parkingTypeId: b.parkingTypeId || null,
    adults: b.adults,
    washService: b.washService ?? false,
    finalPrice: b.finalPrice !== null ? parseFloat(b.finalPrice) : null,
    deductedAmount: b.deductedAmount !== null ? parseFloat(b.deductedAmount) : null,
    discountPercentage: b.discountPercentage !== null ? parseFloat(b.discountPercentage) : null,
    dropOffOption: b.dropOffOption || null,
    pickUpOption: b.pickUpOption || null,
    userId: b.userId || null,
    bookingStatusId: b.bookingStatusId || null,
    bookingStatus: b.bookingStatusValue || null,
    parkPlace: b.parkPlace || null,
    keepKeys: b.keepKeys ?? null,
    mileageKm: b.mileageKm ?? null,
    parkingComments: b.parkingComments || null,
    actualCheckIn: b.actualCheckIn ? b.actualCheckIn.toISOString() : null,
    actualCheckOut: b.actualCheckOut ? b.actualCheckOut.toISOString() : null,
    extraFee: b.extraFee !== null ? parseFloat(b.extraFee) : null,
    deleteflag: b.deleteflag,
    walleePaidAmount: parseFloat(b.walleePaidAmount ?? '0'),
    checkinPaidAmount: parseFloat(b.checkinPaidAmount ?? '0'),
    completionPaidAmount: parseFloat(b.completionPaidAmount ?? '0'),
    waivedAmount: Math.abs(parseFloat(b.checkinWaivedAmount ?? '0')),
    paidAmount: parseFloat(b.walleePaidAmount ?? '0') + parseFloat(b.checkinPaidAmount ?? '0'),
    checkInBy: b.checkInBy,
    checkOutBy: b.checkOutBy,
    paymentStatus: derivePaymentStatus(
      b.finalPrice !== null ? parseFloat(b.finalPrice) - Math.abs(parseFloat(b.checkinWaivedAmount ?? '0')) : null,
      parseFloat(b.walleePaidAmount ?? '0') + parseFloat(b.checkinPaidAmount ?? '0')
    ),
    isPrepaid: parseFloat(b.walleePaidAmount ?? '0') > 0,
    walleePayment: null,
    estimated_arrival_time: b.estimated_arrival_time,
    thumbnailUrl: b.thumbnailUrl || null,
  }));

  return { data };
}

export async function getBookingById(
  id: string,
): Promise<BookingResponse | null> {
  if (!isValidUUID(id)) return null;

  const bookings = await prisma.$queryRawUnsafe<any[]>(`
    SELECT
      b.id,
      b.booking_reference as "bookingReference",
      b.name,
      b.surname,
      b.email,
      b."returnFlight",
      b."dateFrom",
      b."timeFrom",
      b."dateTo",
      b."timeTo",
      b.mobile,
      b."phoneCodeId",
      b."plateNo",
      ${vehicleColumnsSql("b")},
      b."parkingTypeId",
      pt.name as "parkingTypeName",
      b.adults,
      b."washService",
      b."finalPrice",
      b."deductedAmount",
      b."discountPercentage",
      b."dropOffOption",
      b."pickUpOption",
      b."userId",
      b."bookingStatusId",
      bs.value as "bookingStatusValue",
      b."parkPlace",
      b."keepKeys",
      b."mileageKm",
      b."parkingComments",
      b."actualCheckIn",
      b."actualCheckOut",
      b."extraFee",
      b.deleteflag,
      b."checkInBy",
      b."checkOutBy",
      COALESCE((SELECT SUM(wt.amount) FROM wallee_transactions wt WHERE wt."bookingId" = b.id), 0) as "walleePaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM checkin_transactions ct WHERE ct.booking_id = b.id), 0) as "checkinPaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM completion_transactions ct WHERE ct.booking_id = b.id), 0) as "completionPaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM checkin_transactions ct WHERE ct.booking_id = b.id AND ct.amount < 0 AND ct.payment_method IN ('discount', 'complimentary')), 0) as "checkinWaivedAmount",
      (SELECT wt.amount FROM wallee_transactions wt WHERE wt."bookingId" = b.id ORDER BY wt."created_at" DESC LIMIT 1) as "walleeAmount",
      (SELECT wt."created_at" FROM wallee_transactions wt WHERE wt."bookingId" = b.id ORDER BY wt."created_at" DESC LIMIT 1) as "walleeCreatedAt",
      b.estimated_arrival_time,
      (SELECT url FROM booking_images bi WHERE bi."bookingId" = b.id ORDER BY bi.created_at ASC LIMIT 1) as "thumbnailUrl"
    FROM bookings b
    ${vehicleJoinsSql("b")}
    LEFT JOIN parking_types pt ON b."parkingTypeId" = pt.id
    LEFT JOIN booking_statuses bs ON b."bookingStatusId" = bs.id
    WHERE b.id = $1
  `, id);

  if (bookings.length === 0) return null;
  const b = bookings[0];

  return {
    id: b.id,
    bookingReference: b.bookingReference || null,
    name: b.name,
    surname: b.surname,
    email: b.email,
    returnFlight: b.returnFlight,
    dateFrom: formatDate(b.dateFrom)!,
    timeFrom: formatTime(b.timeFrom),
    dateTo: formatDate(b.dateTo),
    timeTo: formatTime(b.timeTo),
    mobile: b.mobile,
    phoneCodeId: b.phoneCodeId || null,
    plateNo: b.plateNo,
    carBrand: b.carBrand,
    carModel: b.carModel,
    carColor: b.carColor,
    carBrandId: b.carBrandId,
    carModelId: b.carModelId,
    carColorId: b.carColorId,
    parkingType: b.parkingTypeName || null,
    parkingTypeId: b.parkingTypeId || null,
    adults: b.adults,
    washService: b.washService ?? false,
    finalPrice: b.finalPrice !== null ? parseFloat(b.finalPrice) : null,
    deductedAmount: b.deductedAmount !== null ? parseFloat(b.deductedAmount) : null,
    discountPercentage: b.discountPercentage !== null ? parseFloat(b.discountPercentage) : null,
    dropOffOption: b.dropOffOption || null,
    pickUpOption: b.pickUpOption || null,
    userId: b.userId || null,
    bookingStatusId: b.bookingStatusId || null,
    bookingStatus: b.bookingStatusValue || null,
    parkPlace: b.parkPlace || null,
    keepKeys: b.keepKeys ?? null,
    mileageKm: b.mileageKm ?? null,
    parkingComments: b.parkingComments || null,
    actualCheckIn: b.actualCheckIn ? b.actualCheckIn.toISOString() : null,
    actualCheckOut: b.actualCheckOut ? b.actualCheckOut.toISOString() : null,
    extraFee: b.extraFee !== null ? parseFloat(b.extraFee) : null,
    deleteflag: b.deleteflag,
    checkInBy: b.checkInBy,
    checkOutBy: b.checkOutBy,
    walleePaidAmount: parseFloat(b.walleePaidAmount ?? '0'),
    checkinPaidAmount: parseFloat(b.checkinPaidAmount ?? '0'),
    completionPaidAmount: parseFloat(b.completionPaidAmount ?? '0'),
    waivedAmount: Math.abs(parseFloat(b.checkinWaivedAmount ?? '0')),
    paidAmount: parseFloat(b.walleePaidAmount ?? '0') + parseFloat(b.checkinPaidAmount ?? '0'),
    paymentStatus: derivePaymentStatus(
      b.finalPrice !== null ? parseFloat(b.finalPrice) - Math.abs(parseFloat(b.checkinWaivedAmount ?? '0')) : null,
      parseFloat(b.walleePaidAmount ?? '0') + parseFloat(b.checkinPaidAmount ?? '0')
    ),
    isPrepaid: parseFloat(b.walleePaidAmount ?? '0') > 0,
    walleePayment: b.walleeAmount
      ? { amount: parseFloat(b.walleeAmount), createdAt: (b.walleeCreatedAt as Date).toISOString() }
      : null,
    estimated_arrival_time: b.estimated_arrival_time,
    thumbnailUrl: b.thumbnailUrl || null,
  };
}

export async function softDeleteBooking(
  id: string,
): Promise<{ id: string; deleteflag: number } | null> {
  if (!isValidUUID(id)) return null;

  const booking = await prisma.booking.findUnique({
    where: { id },
  });

  if (!booking) return null;

  const updated = await prisma.booking.update({
    where: { id },
    data: { deleteflag: 1 },
  });

  return {
    id: updated.id,
    deleteflag: updated.deleteflag,
  };
}

interface CreateGuestBookingParams {
  fullName: string;
  email: string;
  phone: string;
  phoneCodeId?: string | null;
  licensePlate: string;
  /** Ids from the vehicle lists (validated here); all optional. */
  vehicleBrandId?: string | null;
  vehicleModelId?: string | null;
  vehicleColorId?: string | null;
  flightNumber?: string | null;
  checkInDate: string;
  checkInTime: string;
  checkOutDate?: string | null;
  checkOutTime?: string | null;
  parkingTypeId: string;
  washService?: boolean;
  dropOffOption?: string | null;
}

export interface CreateBookingParams extends CreateGuestBookingParams {
  userId?: string | null;
  finalPrice?: number | null;
  /** Admin-only manual discount, already baked into finalPrice by the caller — stored
   *  alongside it purely so the admin-only price display can show what was deducted. */
  deductedAmount?: number | null;
  discountPercentage?: number | null;
}

function parseTimeToDate(timeStr: string): Date {
  const [hours, minutes] = timeStr.split(":").map(Number);
  return new Date(Date.UTC(1970, 0, 1, hours, minutes, 0));
}


/** PT-YYMMDD-00000 — YYMMDD is the check-in date, the sequence never resets and never changes
 *  for a given booking (only the date portion is regenerated if check-in date is edited later). */
export function formatBookingReference(seq: number, checkInDate: Date): string {
  const yy = String(checkInDate.getUTCFullYear()).slice(-2);
  const mm = String(checkInDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(checkInDate.getUTCDate()).padStart(2, '0');
  return `PT-${yy}${mm}${dd}-${String(seq).padStart(5, '0')}`;
}

/**
 * The pick-up method always mirrors how the car was dropped off — there is no
 * independent choice for it (self_drive => self_pickup, airport_pickup => airport_delivery).
 */
export function derivePickUpOption(dropOffOption?: string | null): string | null {
  if (dropOffOption === 'self_drive') return 'self_pickup';
  if (dropOffOption === 'airport_pickup') return 'airport_delivery';
  return null;
}

export async function createGuestBooking(
  params: CreateGuestBookingParams,
): Promise<{ id: string; finalPrice: number | null }> {
  const vehicle = await validateVehicleIds({
    brandId: params.vehicleBrandId,
    modelId: params.vehicleModelId,
    colorId: params.vehicleColorId,
  });

  if (params.checkOutDate) {
    const availability = await checkAvailability(
      params.checkInDate,
      params.checkOutDate,
      params.parkingTypeId
    );

    if (!availability.available) {
      throw new Error(availability.message || "No parking spots available for the selected dates");
    }
  }

  const nameParts = params.fullName.trim().split(" ");
  const name = nameParts[0] || "";
  const surname = nameParts.slice(1).join(" ") || "";

  const checkInDate = new Date(params.checkInDate + "T12:00:00Z");
  const checkOutDate = params.checkOutDate ? new Date(params.checkOutDate + "T12:00:00Z") : null;
  const checkInTime = parseTimeToDate(params.checkInTime);
  const checkOutTime = params.checkOutTime ? parseTimeToDate(params.checkOutTime) : null;

  // Calculate final price
  let finalPrice: number | null = null;
  const priceSettings = await getPriceSettings();
  if (checkOutDate) {
    const days = calculateDays(checkInDate, checkOutDate);
    
    let basePrice: number | null = null;
    let increments: number[] | null = null;
    if (params.parkingTypeId === 'parkingType_uncovered') {
      basePrice = priceSettings.priceUncovered;
      increments = priceSettings.priceIncrementsUncovered;
    } else if (params.parkingTypeId === 'parkingType_covered') {
      basePrice = priceSettings.priceCovered;
      increments = priceSettings.priceIncrementsCovered;
    }

    if (basePrice !== null) {
      finalPrice = calculateProgressivePrice(basePrice, days, increments);
      if (params.washService && priceSettings.priceWash !== null) {
        finalPrice += priceSettings.priceWash;
      }
      if (hasAirportDelivery(params.dropOffOption) && priceSettings.deliveryFee !== null) {
        finalPrice += priceSettings.deliveryFee;
      }
    }
  }

  const pickUpOption = derivePickUpOption(params.dropOffOption);

  const booking = await prisma.booking.create({
    data: {
      name,
      surname,
      email: params.email,
      mobile: params.phone,
      phoneCodeId: params.phoneCodeId || null,
      plateNo: normalizePlate(params.licensePlate),
      ...vehicle,
      returnFlight: params.flightNumber || null,
      dateFrom: checkInDate,
      timeFrom: checkInTime,
      dateTo: checkOutDate,
      timeTo: checkOutTime,
      parkingTypeId: params.parkingTypeId,
      washService: params.washService || false,
      finalPrice: finalPrice,
      dropOffOption: params.dropOffOption || null,
      pickUpOption,
      deleteflag: 0,
    },
  });

  await prisma.booking.update({
    where: { id: booking.id },
    data: { bookingReference: formatBookingReference(booking.bookingSeq, booking.dateFrom) },
  });

  const parkingType = await prisma.parkingType.findUnique({
    where: { id: params.parkingTypeId },
    select: { name: true },
  });

  if (params.email) {
    console.log(`Sending guest booking confirmation email to: ${params.email}`);
    const vehicleNames = await getVehicleNames(vehicle);
    getEmailDescription().then((emailDescription) => {
      sendBookingConfirmationEmail({
        email: params.email,
        fullName: params.fullName,
        checkInDate: params.checkInDate,
        checkInTime: params.checkInTime,
        checkOutDate: params.checkOutDate || undefined,
        checkOutTime: params.checkOutTime || undefined,
        licensePlate: params.licensePlate,
        vehicleBrand: vehicleNames.brand ?? undefined,
        vehicleModel: vehicleNames.model ?? undefined,
        vehicleColor: vehicleNames.color ?? undefined,
        parkingType: parkingType?.name || params.parkingTypeId,
        washService: params.washService || false,
        flightNumber: params.flightNumber || undefined,
        dropOffOption: params.dropOffOption || undefined,
        pickUpOption: pickUpOption || undefined,
        finalPrice: finalPrice,
        emailDescription,
        paymentStatus: (!priceSettings.mandatoryPrePayment && finalPrice !== null) ? 'pending' : null,
      }).then((result) => {
        if (result.success) {
          console.log(`Email sent successfully to ${params.email}, messageId: ${result.messageId}`);
        } else {
          console.error(`Failed to send email to ${params.email}: ${result.error}`);
        }
      });
    }).catch((err) => {
      console.error("Failed to send guest booking confirmation email:", err);
    });
  }

  return { id: booking.id, finalPrice };
}

export async function createBooking(
  params: CreateBookingParams,
): Promise<{ id: string; finalPrice: number | null }> {
  const vehicle = await validateVehicleIds({
    brandId: params.vehicleBrandId,
    modelId: params.vehicleModelId,
    colorId: params.vehicleColorId,
  });

  if (params.checkOutDate) {
    const availability = await checkAvailability(
      params.checkInDate,
      params.checkOutDate,
      params.parkingTypeId
    );

    if (!availability.available) {
      throw new Error(availability.message || "No parking spots available for the selected dates");
    }
  }

  const nameParts = params.fullName.trim().split(" ");
  const name = nameParts[0] || "";
  const surname = nameParts.slice(1).join(" ") || "";

  const checkInDate = new Date(params.checkInDate + "T12:00:00Z");
  const checkOutDate = params.checkOutDate ? new Date(params.checkOutDate + "T12:00:00Z") : null;
  const checkInTime = parseTimeToDate(params.checkInTime);
  const checkOutTime = params.checkOutTime ? parseTimeToDate(params.checkOutTime) : null;

  let finalPrice: number | null = null;
  if (params.finalPrice !== undefined) {
    finalPrice = params.finalPrice;
  } else if (checkOutDate) {
    const days = calculateDays(checkInDate, checkOutDate);
    const priceSettings = await getPriceSettings();
    
    let basePrice: number | null = null;
    let increments: number[] | null = null;
    if (params.parkingTypeId === 'parkingType_uncovered') {
      basePrice = priceSettings.priceUncovered;
      increments = priceSettings.priceIncrementsUncovered;
    } else if (params.parkingTypeId === 'parkingType_covered') {
      basePrice = priceSettings.priceCovered;
      increments = priceSettings.priceIncrementsCovered;
    }

    if (basePrice !== null) {
      finalPrice = calculateProgressivePrice(basePrice, days, increments);
      if (params.washService && priceSettings.priceWash !== null) {
        finalPrice += priceSettings.priceWash;
      }
      if (hasAirportDelivery(params.dropOffOption) && priceSettings.deliveryFee !== null) {
        finalPrice += priceSettings.deliveryFee;
      }
    }

    if (params.discountPercentage && params.discountPercentage > 0 && finalPrice !== null) {
      finalPrice = Math.round(finalPrice * (1 - params.discountPercentage / 100) * 100) / 100;
    }
  }

  const pickUpOption = derivePickUpOption(params.dropOffOption);

  const booking = await prisma.booking.create({
    data: {
      userId: params.userId || null,
      name,
      surname,
      email: params.email,
      mobile: params.phone,
      phoneCodeId: params.phoneCodeId || null,
      plateNo: normalizePlate(params.licensePlate),
      ...vehicle,
      returnFlight: params.flightNumber || null,
      dateFrom: checkInDate,
      timeFrom: checkInTime,
      dateTo: checkOutDate,
      timeTo: checkOutTime,
      parkingTypeId: params.parkingTypeId,
      washService: params.washService || false,
      finalPrice: finalPrice,
      deductedAmount: params.deductedAmount ?? null,
      discountPercentage: params.discountPercentage ?? null,
      dropOffOption: params.dropOffOption || null,
      pickUpOption,
      deleteflag: 0,
    },
  });

  await prisma.booking.update({
    where: { id: booking.id },
    data: { bookingReference: formatBookingReference(booking.bookingSeq, booking.dateFrom) },
  });

  const parkingType = await prisma.parkingType.findUnique({
    where: { id: params.parkingTypeId },
    select: { name: true },
  });

  if (params.email) {
    console.log(`Sending booking confirmation email to: ${params.email}`);
    const vehicleNames = await getVehicleNames(vehicle);
    getEmailDescription().then((emailDescription) => {
      sendBookingConfirmationEmail({
        email: params.email,
        fullName: params.fullName,
        checkInDate: params.checkInDate,
        checkInTime: params.checkInTime,
        checkOutDate: params.checkOutDate || undefined,
        checkOutTime: params.checkOutTime || undefined,
        licensePlate: params.licensePlate,
        vehicleBrand: vehicleNames.brand ?? undefined,
        vehicleModel: vehicleNames.model ?? undefined,
        vehicleColor: vehicleNames.color ?? undefined,
        parkingType: parkingType?.name || params.parkingTypeId,
        washService: params.washService || false,
        flightNumber: params.flightNumber || undefined,
        dropOffOption: params.dropOffOption || undefined,
        pickUpOption: pickUpOption || undefined,
        finalPrice: finalPrice,
        emailDescription,
      }).then((result) => {
        if (result.success) {
          console.log(`Email sent successfully to ${params.email}, messageId: ${result.messageId}`);
        } else {
          console.error(`Failed to send email to ${params.email}: ${result.error}`);
        }
      });
    }).catch((err) => {
      console.error("Failed to send booking confirmation email:", err);
    });
  } else {
    console.log("No email provided, skipping confirmation email");
  }

  return { id: booking.id, finalPrice };
}

export interface UpdateBookingParams {
  fullName?: string;
  email?: string;
  phone?: string;
  phoneCodeId?: string | null;
  licensePlate?: string;
  /** Vehicle list ids: undefined = unchanged, null = cleared. */
  vehicleBrandId?: string | null;
  vehicleModelId?: string | null;
  vehicleColorId?: string | null;
  flightNumber?: string | null;
  checkInDate?: string;
  checkInTime?: string;
  checkOutDate?: string;
  checkOutTime?: string;
  parkingTypeId?: string;
  washService?: boolean;
  dropOffOption?: string | null;
  userId?: string | null;
  finalPrice?: number | null;
  deductedAmount?: number | null;
  discountPercentage?: number | null;
  isRegularUser?: boolean;
}

type VehicleIdParams = Pick<UpdateBookingParams, "vehicleBrandId" | "vehicleModelId" | "vehicleColorId">;

function hasVehicleChange(params: VehicleIdParams): boolean {
  return params.vehicleBrandId !== undefined || params.vehicleModelId !== undefined || params.vehicleColorId !== undefined;
}

/** The vehicle after an update: the sent ids, the stored ones for the fields not sent. */
function mergeVehicleIds(
  params: VehicleIdParams,
  existing: { carBrandId: string | null; carModelId: string | null; carColorId: string | null },
) {
  return {
    brandId: params.vehicleBrandId !== undefined ? params.vehicleBrandId : existing.carBrandId,
    modelId: params.vehicleModelId !== undefined ? params.vehicleModelId : existing.carModelId,
    colorId: params.vehicleColorId !== undefined ? params.vehicleColorId : existing.carColorId,
  };
}

/** A booking change that breaks a rule (e.g. no parking spot left): its message is for the user. */
export class BookingValidationError extends Error {}

type StoredBooking = NonNullable<Awaited<ReturnType<typeof prisma.booking.findUnique>>>;

/**
 * Checks a booking change and works out the columns to write: availability, vehicle ids, dates and
 * the price. Writes nothing. Shared by the booking update and the check-in.
 * `vehicleRequired`: vehicle fields that must be set after the change (checked even if none is sent).
 */
async function prepareBookingUpdate(
  existingBooking: StoredBooking,
  params: UpdateBookingParams,
  vehicleRequired?: VehicleRequirements,
) {
  const id = existingBooking.id;
  const checkInDateStr = params.checkInDate || existingBooking.dateFrom.toISOString().split("T")[0];
  const checkOutDateStr = params.checkOutDate !== undefined
    ? (params.checkOutDate || null)
    : (existingBooking.dateTo ? existingBooking.dateTo.toISOString().split("T")[0] : null);
  const parkingTypeIdForCheck = params.parkingTypeId || existingBooking.parkingTypeId;

  if (parkingTypeIdForCheck && checkOutDateStr) {
    const availability = await checkAvailability(
      checkInDateStr,
      checkOutDateStr,
      parkingTypeIdForCheck,
      id
    );

    if (!availability.available) {
      throw new BookingValidationError(availability.message || "No parking spots available for the selected dates");
    }
  }

  const updateData: Record<string, unknown> = {};

  if (params.fullName !== undefined) {
    const nameParts = params.fullName.trim().split(" ");
    updateData.name = nameParts[0] || "";
    updateData.surname = nameParts.slice(1).join(" ") || "";
  }

  if (params.email !== undefined) updateData.email = params.email;
  if (params.phone !== undefined) updateData.mobile = params.phone;
  if (params.phoneCodeId !== undefined) updateData.phoneCodeId = params.phoneCodeId || null;
  if (params.licensePlate !== undefined) updateData.plateNo = normalizePlate(params.licensePlate);
  if (hasVehicleChange(params) || vehicleRequired) {
    Object.assign(updateData, await validateVehicleIds(mergeVehicleIds(params, existingBooking), vehicleRequired));
  }
  if (params.flightNumber !== undefined) updateData.returnFlight = params.flightNumber;
  if (params.dropOffOption !== undefined) updateData.dropOffOption = params.dropOffOption;
  if (params.userId !== undefined) updateData.userId = params.userId;
  if (params.washService !== undefined) updateData.washService = params.washService;
  if (params.parkingTypeId !== undefined) updateData.parkingTypeId = params.parkingTypeId;
  if (params.deductedAmount !== undefined) updateData.deductedAmount = params.deductedAmount;
  if (params.discountPercentage !== undefined) updateData.discountPercentage = params.discountPercentage;

  if (params.checkInDate !== undefined) {
    updateData.dateFrom = new Date(params.checkInDate + "T12:00:00Z");
    updateData.bookingReference = formatBookingReference(existingBooking.bookingSeq, updateData.dateFrom as Date);
  }
  if (params.checkInTime !== undefined) {
    updateData.timeFrom = parseTimeToDate(params.checkInTime);
  }
  if (params.checkOutDate !== undefined) {
    updateData.dateTo = params.checkOutDate ? new Date(params.checkOutDate + "T12:00:00Z") : null;
  }
  if (params.checkOutTime !== undefined) {
    updateData.timeTo = params.checkOutTime ? parseTimeToDate(params.checkOutTime) : null;
  }

  const checkInDate = updateData.dateFrom as Date || existingBooking.dateFrom;
  const checkOutDate = (updateData.dateTo !== undefined ? updateData.dateTo : existingBooking.dateTo) as Date | null;
  const parkingTypeId = (updateData.parkingTypeId as string) || existingBooking.parkingTypeId;
  const washService = (updateData.washService as boolean) ?? existingBooking.washService;
  const dropOffOption = (params.dropOffOption !== undefined ? params.dropOffOption : existingBooking.dropOffOption) as string | null;
  const pickUpOption = derivePickUpOption(dropOffOption);
  updateData.pickUpOption = pickUpOption;

  let finalPrice: number | null = null;
  if (params.finalPrice !== undefined) {
    finalPrice = params.finalPrice;
  } else if (checkOutDate) {
    const days = calculateDays(checkInDate, checkOutDate);
    const priceSettings = await getPriceSettings();

    let basePrice: number | null = null;
    let increments: number[] | null = null;
    if (parkingTypeId === 'parkingType_uncovered') {
      basePrice = priceSettings.priceUncovered;
      increments = priceSettings.priceIncrementsUncovered;
    } else if (parkingTypeId === 'parkingType_covered') {
      basePrice = priceSettings.priceCovered;
      increments = priceSettings.priceIncrementsCovered;
    }

    if (basePrice !== null) {
      finalPrice = calculateProgressivePrice(basePrice, days, increments);
      if (washService && priceSettings.priceWash !== null) {
        finalPrice += priceSettings.priceWash;
      }
      if (hasAirportDelivery(dropOffOption) && priceSettings.deliveryFee !== null) {
        finalPrice += priceSettings.deliveryFee;
      }
    }
  }
  updateData.finalPrice = finalPrice;

  return { updateData, finalPrice, checkInDateStr, checkOutDateStr, parkingTypeId, washService };
}

export async function updateBooking(
  id: string,
  params: UpdateBookingParams,
): Promise<{ id: string; finalPrice: number | null; requiresPayment: boolean; differenceAmount: number } | null> {
  if (!isValidUUID(id)) return null;

  const existingBooking = await prisma.booking.findUnique({
    where: { id },
  });

  if (!existingBooking) return null;

  const { updateData, finalPrice, checkInDateStr, checkOutDateStr, parkingTypeId, washService } =
    await prepareBookingUpdate(existingBooking, params);

  const updatedBooking = await prisma.booking.update({
    where: { id },
    data: updateData,
  });

  const emailToSend = params.email || existingBooking.email;
  if (emailToSend) {
    const fullName = params.fullName || `${existingBooking.name} ${existingBooking.surname}`.trim();
    const checkInTime = params.checkInTime || (existingBooking.timeFrom ? existingBooking.timeFrom.toISOString().split("T")[1].substring(0, 5) : "12:00");
    const checkOutTime = params.checkOutTime !== undefined ? (params.checkOutTime || null) : (existingBooking.timeTo ? existingBooking.timeTo.toISOString().split("T")[1].substring(0, 5) : null);
    const licensePlate = params.licensePlate || existingBooking.plateNo || "";
    const vehicleNames = await getVehicleNames(updatedBooking);
    const flightNumber = params.flightNumber !== undefined ? params.flightNumber : existingBooking.returnFlight;
    const dropOffOption = params.dropOffOption !== undefined ? params.dropOffOption : existingBooking.dropOffOption;
    const pickUpOption = derivePickUpOption(dropOffOption);

    const parkingType = await prisma.parkingType.findUnique({
      where: { id: parkingTypeId || "" },
      select: { name: true },
    });

    console.log(`Sending booking update confirmation email to: ${emailToSend}`);
    getEmailDescription().then((emailDescription) => {
      sendBookingConfirmationEmail({
        email: emailToSend,
        fullName,
        checkInDate: checkInDateStr,
        checkInTime,
        checkOutDate: checkOutDateStr || undefined,
        checkOutTime: checkOutTime || undefined,
        licensePlate,
        vehicleBrand: vehicleNames.brand ?? undefined,
        vehicleModel: vehicleNames.model ?? undefined,
        vehicleColor: vehicleNames.color ?? undefined,
        parkingType: parkingType?.name || parkingTypeId || "",
        washService: washService || false,
        flightNumber: flightNumber || undefined,
        dropOffOption: dropOffOption || undefined,
        pickUpOption: pickUpOption || undefined,
        finalPrice,
        isUpdate: true,
        emailDescription,
      }).then((result) => {
        if (result.success) {
          console.log(`Update email sent successfully to ${emailToSend}, messageId: ${result.messageId}`);
        } else {
          console.error(`Failed to send update email to ${emailToSend}: ${result.error}`);
        }
      });
    }).catch((err) => {
      console.error("Failed to send booking update confirmation email:", err);
    });
  }

  let requiresPayment = false;
  let differenceAmount = 0;

  if (params.isRegularUser && finalPrice !== null && finalPrice > 0) {
    const paidResult = await prisma.$queryRawUnsafe<{ total: string }[]>(
      `SELECT COALESCE(SUM(amount), 0)::text as total FROM wallee_transactions WHERE "bookingId" = $1`,
      id
    );
    const paidAmount = parseFloat(paidResult[0]?.total ?? '0');
    if (paidAmount < finalPrice) {
      requiresPayment = true;
      differenceAmount = parseFloat((finalPrice - paidAmount).toFixed(2));
    }
  }

  return { id: updatedBooking.id, finalPrice, requiresPayment, differenceAmount };
}

export interface StageBookingUpdateParams {
  fullName?: string;
  email?: string;
  phone?: string;
  phoneCodeId?: string | null;
  licensePlate?: string;
  /** Vehicle list ids: undefined = unchanged, null = cleared. */
  vehicleBrandId?: string | null;
  vehicleModelId?: string | null;
  vehicleColorId?: string | null;
  flightNumber?: string | null;
  checkInDate?: string;
  checkInTime?: string;
  checkOutDate?: string;
  checkOutTime?: string;
  parkingTypeId?: string;
  washService?: boolean;
  dropOffOption?: string | null;
  userId?: string | null;
  finalPrice?: number | null;
  discountPercentage?: number | null;
}

export async function stageBookingUpdate(
  bookingId: string,
  params: StageBookingUpdateParams,
): Promise<{ requiresPayment: false } | { requiresPayment: true; pendingId: string; differenceAmount: number }> {
  if (!isValidUUID(bookingId)) throw new Error('Invalid booking ID');

  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.deleteflag !== 0) throw new Error('Booking not found');

  // Reject bad vehicle ids now, before the customer pays (updateBooking checks them again when applying).
  if (hasVehicleChange(params)) await validateVehicleIds(mergeVehicleIds(params, booking));

  let newFinalPrice = params.finalPrice ?? null;
  if (newFinalPrice === null || newFinalPrice <= 0) {
    return { requiresPayment: false };
  }

  const paidResult = await prisma.$queryRawUnsafe<{ total: string }[]>(
    `SELECT COALESCE(SUM(amount), 0)::text as total FROM wallee_transactions WHERE "bookingId" = $1`,
    bookingId
  );
  const paidAmount = parseFloat(paidResult[0]?.total ?? '0');
  const differenceAmount = parseFloat((newFinalPrice - paidAmount).toFixed(2));

  if (differenceAmount <= 0) {
    return { requiresPayment: false };
  }

  const formData = { bookingId, ...params, finalPrice: newFinalPrice, differenceAmount };

  const pending = await prisma.pendingBooking.create({
    data: {
      formData: formData as any,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });

  return { requiresPayment: true, pendingId: pending.id, differenceAmount };
}

export interface ParkingTypesResponse {
  parkingTypes: { id: string; name: string; pricePerDay: number | null; priceIncrements: number[] | null }[];
  washAvailable: boolean;
  washPrice: number | null;
  deliveryFee: number | null;
  mandatoryPrePayment: boolean;
  airportDeliveryEnabled: boolean;
  availableAfter: number;
  returnDetailsDefaultEnabled: boolean;
  defaultParkingTypeId: string | null;
}

export async function getParkingTypes(): Promise<ParkingTypesResponse> {
  const types = await prisma.parkingType.findMany({
    select: { id: true, name: true },
  });

  const settings = await prisma.$queryRawUnsafe<{ id: string; value: string | null }[]>(
    `SELECT id, value FROM configuration_settings WHERE id IN ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    'configurationSetting_availableUncovered',
    'configurationSetting_availableCovered',
    'configurationSetting_priceUncovered',
    'configurationSetting_priceCovered',
    'configurationSetting_priceWash',
    'configurationSetting_deliveryFee',
    'configurationSetting_priceIncrementsCovered',
    'configurationSetting_priceIncrementsUncovered',
    'configurationSetting_mandatoryPrePayment',
    'configurationSetting_delivery',
    'configurationSetting_availableAfter',
    'configurationSetting_returnDetailsDefault',
    'configurationSetting_defaultParkingType'
  );

  const settingsMap = new Map<string, string | null>();
  settings.forEach((s) => settingsMap.set(s.id, s.value));

  const availableUncovered = parseAvailability(settingsMap.get('configurationSetting_availableUncovered'));
  const availableCovered = parseAvailability(settingsMap.get('configurationSetting_availableCovered'));
  const priceUncovered = parsePrice(settingsMap.get('configurationSetting_priceUncovered'));
  const priceCovered = parsePrice(settingsMap.get('configurationSetting_priceCovered'));
  const priceWash = parsePrice(settingsMap.get('configurationSetting_priceWash'));
  const deliveryFee = parsePrice(settingsMap.get('configurationSetting_deliveryFee'));

  const parseJsonArray = (value: string | null | undefined): number[] | null => {
    if (value === null || value === undefined || value === '') return null;
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.every((v: any) => typeof v === 'number')) return parsed;
      return null;
    } catch { return null; }
  };
  const parseBooleanSetting = (value: string | null | undefined): boolean => {
    if (value === null || value === undefined || value === '') return false;
    try { return JSON.parse(value) === true; } catch { return false; }
  };

  const incrementsCovered = parseJsonArray(settingsMap.get('configurationSetting_priceIncrementsCovered'));
  const incrementsUncovered = parseJsonArray(settingsMap.get('configurationSetting_priceIncrementsUncovered'));
  const mandatoryPrePayment = parseBooleanSetting(settingsMap.get('configurationSetting_mandatoryPrePayment'));
  const deliveryRaw = settingsMap.get('configurationSetting_delivery');
  const airportDeliveryEnabled = deliveryRaw !== null && deliveryRaw !== undefined
    ? parseBooleanSetting(deliveryRaw)
    : true;
  const availableAfterRaw = settingsMap.get('configurationSetting_availableAfter');
  const availableAfter = (() => {
    if (availableAfterRaw === null || availableAfterRaw === undefined) return 0;
    const parsed = parseInt(availableAfterRaw, 10);
    return isNaN(parsed) || parsed < 0 ? 0 : parsed;
  })();
  const returnDetailsDefaultEnabled = parseBooleanSetting(settingsMap.get('configurationSetting_returnDetailsDefault'));

  const filteredTypes = types.filter((type) => {
    if (type.id === 'parkingType_uncovered') {
      return availableUncovered !== null && availableUncovered > 0;
    }
    if (type.id === 'parkingType_covered') {
      return availableCovered !== null && availableCovered > 0;
    }
    return true;
  });

  // Resolve the admin's preferred default parking type against live availability:
  // fall back to the first available type if the preference is unset or currently has 0 spots.
  const defaultParkingTypeRaw = settingsMap.get('configurationSetting_defaultParkingType');
  const preferredParkingType = defaultParkingTypeRaw === 'parkingType_covered' || defaultParkingTypeRaw === 'parkingType_uncovered'
    ? defaultParkingTypeRaw
    : 'parkingType_covered';
  const defaultParkingTypeId = filteredTypes.find((t) => t.id === preferredParkingType)?.id
    ?? filteredTypes[0]?.id
    ?? null;

  const parkingTypes = filteredTypes.map((type) => ({
    id: type.id,
    name: type.name,
    pricePerDay: type.id === 'parkingType_uncovered' ? priceUncovered : 
                 type.id === 'parkingType_covered' ? priceCovered : null,
    priceIncrements: type.id === 'parkingType_uncovered' ? incrementsUncovered :
                     type.id === 'parkingType_covered' ? incrementsCovered : null,
  }));

  return {
    parkingTypes,
    washAvailable: priceWash !== null,
    washPrice: priceWash,
    deliveryFee,
    mandatoryPrePayment,
    airportDeliveryEnabled,
    availableAfter,
    returnDetailsDefaultEnabled,
    defaultParkingTypeId,
  };
}

function parseAvailability(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? null : parsed;
}

function parsePrice(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = parseFloat(value);
  return isNaN(parsed) ? null : parsed;
}

export async function getPhoneCodes(): Promise<
  { id: string; isoCode: string; phoneCode: string }[]
> {
  const codes = await prisma.phoneCode.findMany({
    select: { id: true, isoCode: true, phoneCode: true },
    orderBy: { phoneCode: "asc" },
  });
  return codes;
}

export async function getBookingsByUserId(userId: string): Promise<BookingResponse[]> {
  const bookings = await prisma.$queryRawUnsafe<any[]>(`
    SELECT
      b.id,
      b.booking_reference as "bookingReference",
      b.name,
      b.surname,
      b.email,
      b."returnFlight",
      b."dateFrom",
      b."timeFrom",
      b."dateTo",
      b."timeTo",
      b.mobile,
      b."phoneCodeId",
      b."plateNo",
      ${vehicleColumnsSql("b")},
      b."parkingTypeId",
      pt.name as "parkingTypeName",
      b.adults,
      b."washService",
      b."finalPrice",
      b."deductedAmount",
      b."discountPercentage",
      b."dropOffOption",
      b."pickUpOption",
      b."userId",
      b."bookingStatusId",
      bs.value as "bookingStatusValue",
      b."parkPlace",
      b."keepKeys",
      b."mileageKm",
      b."parkingComments",
      b."actualCheckIn",
      b."actualCheckOut",
      b."extraFee",
      b.deleteflag,
      b."checkInBy",
      b."checkOutBy",
      COALESCE((SELECT SUM(wt.amount) FROM wallee_transactions wt WHERE wt."bookingId" = b.id), 0) as "walleePaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM checkin_transactions ct WHERE ct.booking_id = b.id), 0) as "checkinPaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM completion_transactions ct WHERE ct.booking_id = b.id), 0) as "completionPaidAmount",
      COALESCE((SELECT SUM(ct.amount) FROM checkin_transactions ct WHERE ct.booking_id = b.id AND ct.amount < 0 AND ct.payment_method IN ('discount', 'complimentary')), 0) as "checkinWaivedAmount",
      b.estimated_arrival_time,
      (SELECT url FROM booking_images bi WHERE bi."bookingId" = b.id ORDER BY bi.created_at ASC LIMIT 1) as "thumbnailUrl"
    FROM bookings b
    ${vehicleJoinsSql("b")}
    LEFT JOIN parking_types pt ON b."parkingTypeId" = pt.id
    LEFT JOIN booking_statuses bs ON b."bookingStatusId" = bs.id
    WHERE b."userId" = $1 AND b.deleteflag = 0
    ORDER BY b."dateFrom" DESC, COALESCE(b."timeFrom"::time, '00:00:00'::time) DESC
  `, userId);

  return bookings.map((b: any) => ({
    id: b.id,
    bookingReference: b.bookingReference || null,
    name: b.name,
    surname: b.surname,
    email: b.email,
    returnFlight: b.returnFlight,
    dateFrom: formatDate(b.dateFrom)!,
    timeFrom: formatTime(b.timeFrom),
    dateTo: formatDate(b.dateTo),
    timeTo: formatTime(b.timeTo),
    mobile: b.mobile,
    phoneCodeId: b.phoneCodeId || null,
    plateNo: b.plateNo,
    carBrand: b.carBrand,
    carModel: b.carModel,
    carColor: b.carColor,
    carBrandId: b.carBrandId,
    carModelId: b.carModelId,
    carColorId: b.carColorId,
    parkingType: b.parkingTypeName,
    parkingTypeId: b.parkingTypeId || null,
    adults: b.adults,
    washService: b.washService ?? false,
    finalPrice: b.finalPrice !== null ? parseFloat(b.finalPrice) : null,
    deductedAmount: b.deductedAmount !== null ? parseFloat(b.deductedAmount) : null,
    discountPercentage: b.discountPercentage !== null ? parseFloat(b.discountPercentage) : null,
    dropOffOption: b.dropOffOption || null,
    pickUpOption: b.pickUpOption || null,
    userId: b.userId || null,
    bookingStatusId: b.bookingStatusId || null,
    bookingStatus: b.bookingStatusValue || null,
    parkPlace: b.parkPlace || null,
    keepKeys: b.keepKeys ?? null,
    mileageKm: b.mileageKm ?? null,
    parkingComments: b.parkingComments || null,
    actualCheckIn: b.actualCheckIn ? b.actualCheckIn.toISOString() : null,
    actualCheckOut: b.actualCheckOut ? b.actualCheckOut.toISOString() : null,
    extraFee: b.extraFee !== null ? parseFloat(b.extraFee) : null,
    deleteflag: b.deleteflag,
    checkInBy: b.checkInBy,
    checkOutBy: b.checkOutBy,
    walleePaidAmount: parseFloat(b.walleePaidAmount ?? '0'),
    checkinPaidAmount: parseFloat(b.checkinPaidAmount ?? '0'),
    completionPaidAmount: parseFloat(b.completionPaidAmount ?? '0'),
    waivedAmount: Math.abs(parseFloat(b.checkinWaivedAmount ?? '0')),
    paidAmount: parseFloat(b.walleePaidAmount ?? '0') + parseFloat(b.checkinPaidAmount ?? '0'),
    paymentStatus: derivePaymentStatus(
      b.finalPrice !== null ? parseFloat(b.finalPrice) - Math.abs(parseFloat(b.checkinWaivedAmount ?? '0')) : null,
      parseFloat(b.walleePaidAmount ?? '0') + parseFloat(b.checkinPaidAmount ?? '0')
    ),
    isPrepaid: parseFloat(b.walleePaidAmount ?? '0') > 0,
    walleePayment: null,
    estimated_arrival_time: b.estimated_arrival_time,
    thumbnailUrl: b.thumbnailUrl || null,
  }));
}

interface ParkExtraFields {
  keepKeys?: boolean;
  mileageKm?: number;
  parkingComments?: string;
  plateNo?: string;
  /** Vehicle list ids, already checked with validateVehicleIds by the caller. */
  carBrandId?: string | null;
  carModelId?: string | null;
  carColorId?: string | null;
  adults?: number;
}

/**
 * Allowed status changes. Forward: Created -> Checked-In -> Parked -> Completed.
 * Back: Checked-In -> Created, Parked -> Checked-In (clears the place only), Parked -> Created.
 */
export const ALLOWED_STATUS_TRANSITIONS: Record<string, string[]> = {
  'bookingStatus_created': ['bookingStatus_checkedIn'],
  'bookingStatus_checkedIn': ['bookingStatus_parked', 'bookingStatus_created'],
  'bookingStatus_parked': ['bookingStatus_completed', 'bookingStatus_checkedIn', 'bookingStatus_created'],
  'bookingStatus_completed': [],
};

/** Statuses meaning the car is at the facility (checked in, maybe parked). */
export const AT_FACILITY_STATUSES = ['bookingStatus_checkedIn', 'bookingStatus_parked'];

export function isStatusTransitionAllowed(from: string | null | undefined, to: string): boolean {
  return !!from && (ALLOWED_STATUS_TRANSITIONS[from] ?? []).includes(to);
}

/** What staff record about the car at check-in, besides the booking's own fields. */
export interface CheckInFields {
  keepKeys?: boolean;
  mileageKm?: number;
  parkingComments?: string;
  adults?: number;
}

/** The booking was not Created when the check-in was written (e.g. someone else checked it in first). */
export class BookingStateError extends Error {}

/**
 * Check-in (Created -> Checked-In) with the booking's latest details, as one write: the booking's
 * changes (same checks as updateBooking, through prepareBookingUpdate), the status and the check-in
 * fields go in a single UPDATE that only applies while the booking is still Created, so a failure
 * leaves the booking untouched and two check-ins of the same booking cannot both succeed.
 * Unlike updateBooking it sends no "booking updated" email. The caller decides which booking fields
 * may change (e.g. the customer's name never does at check-in).
 */
export async function checkInBooking(
  id: string,
  booking: UpdateBookingParams,
  checkIn: CheckInFields,
  actorName?: string,
): Promise<{ id: string; finalPrice: number | null; actualCheckIn: string } | null> {
  if (!isValidUUID(id)) return null;

  const existingBooking = await prisma.booking.findUnique({ where: { id } });
  if (!existingBooking) return null;
  if (!isStatusTransitionAllowed(existingBooking.bookingStatusId, 'bookingStatus_checkedIn')) {
    throw new BookingStateError("Only a Created booking can be checked in");
  }

  // Every checked-in car must be identifiable: brand and color are required (the model is not).
  const { updateData, finalPrice } = await prepareBookingUpdate(existingBooking, booking, { brand: true, color: true });

  const actualCheckIn = new Date();
  const data: Record<string, unknown> = {
    ...updateData,
    bookingStatusId: 'bookingStatus_checkedIn',
    actualCheckIn,
    checkInBy: actorName || null,
  };
  if (checkIn.keepKeys !== undefined) data.keepKeys = checkIn.keepKeys;
  if (checkIn.mileageKm !== undefined) data.mileageKm = checkIn.mileageKm;
  if (checkIn.parkingComments !== undefined) data.parkingComments = checkIn.parkingComments;
  if (checkIn.adults !== undefined) data.adults = checkIn.adults;

  const result = await prisma.booking.updateMany({
    where: { id, bookingStatusId: 'bookingStatus_created' },
    data,
  });
  if (result.count === 0) {
    throw new BookingStateError("This booking was already checked in or changed by someone else. Please reload it.");
  }

  return { id, finalPrice, actualCheckIn: actualCheckIn.toISOString() };
}

/** Prisma relation write for an optional vehicle id (this update uses relation-style input). */
function vehicleRelation(id: string | null) {
  return id ? { connect: { id } } : { disconnect: true };
}

export async function updateBookingStatus(
  id: string,
  bookingStatusId: string,
  parkPlace?: string,
  applyExtraFee?: boolean,
  extraFields?: ParkExtraFields,
  actorName?: string,
  moveOccupantId?: string,
): Promise<{ id: string; bookingStatusId: string; bookingStatus: string; parkPlace?: string; actualCheckIn?: string; actualCheckOut?: string; extraFee?: number; movedToPickupBookingId?: string } | null> {
  if (!isValidUUID(id)) return null;

  const statusLabels: Record<string, string> = {
    'bookingStatus_created': 'Created',
    'bookingStatus_checkedIn': 'Checked-In',
    'bookingStatus_parked': 'Parked',
    'bookingStatus_completed': 'Completed',
  };

  if (!statusLabels[bookingStatusId]) {
    return null;
  }

  const existingBooking = await prisma.booking.findUnique({
    where: { id },
  });

  if (!existingBooking) return null;
  if (!isStatusTransitionAllowed(existingBooking.bookingStatusId, bookingStatusId)) return null;

  const updateData: Record<string, any> = {
    bookingStatus: { connect: { id: bookingStatusId } },
  };
  
  // Check-in captures the car's details; parking afterwards only adds the place.
  if (bookingStatusId === 'bookingStatus_parked' && parkPlace) {
    updateData.parkPlace = parkPlace;
  }

  if (bookingStatusId === 'bookingStatus_checkedIn' && existingBooking.bookingStatusId === 'bookingStatus_parked') {
    // Back from Parked: only the place is cleared, the check-in data stays.
    updateData.parkPlace = null;
  }

  if (bookingStatusId === 'bookingStatus_checkedIn' && existingBooking.bookingStatusId === 'bookingStatus_created') {
    updateData.actualCheckIn = new Date();
    updateData.checkInBy = actorName || null;
    if (extraFields) {
      if (extraFields.keepKeys !== undefined) updateData.keepKeys = extraFields.keepKeys;
      if (extraFields.mileageKm !== undefined) updateData.mileageKm = extraFields.mileageKm;
      if (extraFields.parkingComments !== undefined) updateData.parkingComments = extraFields.parkingComments;
      if (extraFields.plateNo !== undefined) updateData.plateNo = normalizePlate(extraFields.plateNo);
      if (extraFields.carBrandId !== undefined) updateData.carBrand = vehicleRelation(extraFields.carBrandId);
      if (extraFields.carModelId !== undefined) updateData.carModel = vehicleRelation(extraFields.carModelId);
      if (extraFields.carColorId !== undefined) updateData.carColor = vehicleRelation(extraFields.carColorId);
      if (extraFields.adults !== undefined) updateData.adults = extraFields.adults;
    }
  }

  if (bookingStatusId === 'bookingStatus_created') {
    updateData.parkPlace = null;
    updateData.actualCheckIn = null;
    updateData.keepKeys = null;
    updateData.mileageKm = null;
    updateData.parkingComments = null;
    updateData.checkInBy = null;
  }

  let calculatedExtraFee: number | undefined = undefined;
  let actualCheckOutDate: Date | undefined = undefined;

  if (bookingStatusId === 'bookingStatus_completed') {
    actualCheckOutDate = new Date();
    updateData.actualCheckOut = actualCheckOutDate;
    updateData.checkOutBy = actorName || null;

    const checkOutDate = existingBooking.dateTo ? new Date(existingBooking.dateTo) : null;
    if (checkOutDate) {
      checkOutDate.setHours(23, 59, 59, 999);
    }

    if (checkOutDate && actualCheckOutDate > checkOutDate && applyExtraFee === true) {
      const actualCheckOutDay = new Date(actualCheckOutDate);
      actualCheckOutDay.setHours(0, 0, 0, 0);
      const checkOutDay = new Date(existingBooking.dateTo!);
      checkOutDay.setHours(0, 0, 0, 0);

      const diffTime = actualCheckOutDay.getTime() - checkOutDay.getTime();
      const extraDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

      if (extraDays > 0 && existingBooking.parkingTypeId) {
        const priceSettings = await getPriceSettings();
        let increments: number[] | null = null;
        
        if (existingBooking.parkingTypeId === 'parkingType_uncovered') {
          increments = priceSettings.priceIncrementsUncovered;
        } else if (existingBooking.parkingTypeId === 'parkingType_covered') {
          increments = priceSettings.priceIncrementsCovered;
        }

        const checkInDate = existingBooking.dateFrom ? new Date(existingBooking.dateFrom) : null;
        if (checkInDate && checkOutDay) {
          const originalDays = calculateDays(checkInDate, checkOutDay);
          calculatedExtraFee = calculateExtraFeeProgressive(originalDays, extraDays, increments);
          updateData.extraFee = calculatedExtraFee;
        }
      }
    } else if (applyExtraFee === false) {
      updateData.extraFee = null;
    }
  }

  let movedToPickupBookingId: string | undefined;

  if (bookingStatusId === 'bookingStatus_created') {
    await prisma.$transaction([
      prisma.checkinTransaction.deleteMany({ where: { bookingId: id } }),
      prisma.booking.update({ where: { id }, data: updateData }),
    ]);
  } else if (bookingStatusId === 'bookingStatus_parked' && parkPlace) {
    // Parking at a place another Parked booking holds is refused, unless staff confirmed that car
    // (moveOccupantId) was moved to the pick-up area: it then gets PICKUP_AREA_PLACE and this car the
    // place, both in one transaction. The lock serialises parkings at the same place, so two staff
    // cannot park two cars there at once.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'parkPlace:' + parkPlace}))`;
      const occupant = await findParkPlaceOccupant(tx, parkPlace, id);
      if (occupant) {
        if (occupant.id !== moveOccupantId) throw new BookingStateError(PLACE_OCCUPIED_MESSAGE);
        const moved = await tx.booking.updateMany({
          where: { id: occupant.id, parkPlace, bookingStatusId: 'bookingStatus_parked' },
          data: { parkPlace: PICKUP_AREA_PLACE },
        });
        if (moved.count === 0) throw new BookingStateError(PLACE_OCCUPIED_MESSAGE);
        movedToPickupBookingId = occupant.id;
      }
      // Only while still Checked-In, so a second park of the same car cannot overwrite the first.
      const parked = await tx.booking.updateMany({
        where: { id, bookingStatusId: 'bookingStatus_checkedIn' },
        data: { bookingStatusId, parkPlace },
      });
      if (parked.count === 0) {
        throw new BookingStateError('This booking was already parked or changed by someone else. Please reload the list.');
      }
    });
  } else {
    await prisma.booking.update({
      where: { id },
      data: updateData,
    });
  }

  return {
    id,
    bookingStatusId,
    bookingStatus: statusLabels[bookingStatusId],
    parkPlace: parkPlace || undefined,
    actualCheckIn: updateData.actualCheckIn instanceof Date ? updateData.actualCheckIn.toISOString() : undefined,
    actualCheckOut: actualCheckOutDate?.toISOString(),
    extraFee: calculatedExtraFee,
    movedToPickupBookingId,
  };
}

/**
 * Updates only the free-text booking note (parkingComments), independent of status.
 * Deliberately separate from updateBookingStatus, which has status-transition side effects
 * (re-stamping actualCheckIn/actualCheckOut, recalculating extraFee, etc.) that would corrupt
 * real timestamps if reused just to edit a note on an already-parked or completed booking.
 */
export async function updateBookingNote(
  id: string,
  note: string | null,
): Promise<{ id: string; parkingComments: string | null } | null> {
  if (!isValidUUID(id)) return null;

  const existingBooking = await prisma.booking.findUnique({ where: { id } });
  if (!existingBooking) return null;

  const updated = await prisma.booking.update({
    where: { id },
    data: { parkingComments: note },
  });

  return { id: updated.id, parkingComments: updated.parkingComments };
}

interface UpdateParkedBookingParams {
  parkPlace?: string;
  washService?: boolean;
  flightNumber?: string | null;
  checkOutDate?: string | null;
  checkOutTime?: string | null;
  finalPrice?: number | null;
  deductedAmount?: number | null;
  discountPercentage?: number | null;
}

export async function updateParkedBooking(
  id: string,
  params: UpdateParkedBookingParams,
): Promise<{ id: string; parkPlace: string | null; pickUpOption: string | null; washService: boolean; finalPrice: number | null } | null> {
  if (!isValidUUID(id)) return null;

  const existingBooking = await prisma.booking.findUnique({
    where: { id },
  });

  if (!existingBooking) return null;

  if (!AT_FACILITY_STATUSES.includes(existingBooking.bookingStatusId ?? '')) {
    return null;
  }

  const updateData: Record<string, unknown> = {};

  // The place exists only once the car is parked. Taking over another car's place is only offered
  // when parking (Park popup), never here: an occupied place is refused.
  if (params.parkPlace !== undefined && existingBooking.bookingStatusId === 'bookingStatus_parked') {
    if (params.parkPlace && params.parkPlace !== existingBooking.parkPlace
        && await findParkPlaceOccupant(prisma, params.parkPlace, id)) {
      throw new BookingStateError(PLACE_OCCUPIED_MESSAGE);
    }
    updateData.parkPlace = params.parkPlace;
  }

  if (params.washService !== undefined) {
    updateData.washService = params.washService;
  }

  if (params.flightNumber !== undefined) {
    updateData.returnFlight = params.flightNumber;
  }

  if (params.checkOutDate !== undefined) {
    updateData.dateTo = params.checkOutDate ? new Date(params.checkOutDate + "T12:00:00Z") : null;
  }

  if (params.checkOutTime !== undefined) {
    updateData.timeTo = params.checkOutTime ? parseTimeToDate(params.checkOutTime) : null;
  }

  if (params.deductedAmount !== undefined) {
    updateData.deductedAmount = params.deductedAmount;
  }

  if (params.discountPercentage !== undefined) {
    updateData.discountPercentage = params.discountPercentage;
  }

  const checkInDate = existingBooking.dateFrom;
  const checkOutDate = (updateData.dateTo !== undefined ? updateData.dateTo : existingBooking.dateTo) as Date | null;
  const washService = (updateData.washService as boolean) ?? existingBooking.washService;
  // Drop-off is fixed once the car is parked; pick-up always mirrors it, not whatever was passed in.
  const dropOffOption = existingBooking.dropOffOption as string | null;
  const pickUpOption = derivePickUpOption(dropOffOption);
  updateData.pickUpOption = pickUpOption;

  let finalPrice: number | null = null;
  if (params.finalPrice !== undefined) {
    finalPrice = params.finalPrice;
  } else if (checkOutDate) {
    const parkingTypeId = existingBooking.parkingTypeId;
    const days = calculateDays(checkInDate, checkOutDate);
    const priceSettings = await getPriceSettings();

    let basePrice: number | null = null;
    let increments: number[] | null = null;
    if (parkingTypeId === 'parkingType_uncovered') {
      basePrice = priceSettings.priceUncovered;
      increments = priceSettings.priceIncrementsUncovered;
    } else if (parkingTypeId === 'parkingType_covered') {
      basePrice = priceSettings.priceCovered;
      increments = priceSettings.priceIncrementsCovered;
    }

    if (basePrice !== null) {
      finalPrice = calculateProgressivePrice(basePrice, days, increments);
      if (washService && priceSettings.priceWash !== null) {
        finalPrice += priceSettings.priceWash;
      }
      if (hasAirportDelivery(dropOffOption) && priceSettings.deliveryFee !== null) {
        finalPrice += priceSettings.deliveryFee;
      }
    }
  }
  updateData.finalPrice = finalPrice;

  const updatedBooking = await prisma.booking.update({
    where: { id },
    data: updateData,
  });

  const emailToSend = existingBooking.email;
  if (emailToSend) {
    const fullName = `${existingBooking.name} ${existingBooking.surname}`.trim();
    const checkInDate = existingBooking.dateFrom.toISOString().split("T")[0];
    const checkInTime = existingBooking.timeFrom
      ? existingBooking.timeFrom.toISOString().split("T")[1].substring(0, 5)
      : "12:00";
    const resolvedCheckOutDate = (updateData.dateTo !== undefined ? updateData.dateTo : existingBooking.dateTo) as Date | null;
    const checkOutDateStr = resolvedCheckOutDate ? resolvedCheckOutDate.toISOString().split("T")[0] : undefined;
    const resolvedCheckOutTime = (updateData.timeTo !== undefined ? updateData.timeTo : existingBooking.timeTo) as Date | null;
    const checkOutTimeStr = resolvedCheckOutTime
      ? resolvedCheckOutTime.toISOString().split("T")[1].substring(0, 5)
      : undefined;
    const resolvedFlightNumber = (updateData.returnFlight !== undefined ? updateData.returnFlight : existingBooking.returnFlight) as string | null;
    const resolvedPickUpOption = pickUpOption;

    const parkingType = existingBooking.parkingTypeId
      ? await prisma.parkingType.findUnique({
          where: { id: existingBooking.parkingTypeId },
          select: { name: true },
        })
      : null;

    const vehicleNames = await getVehicleNames(existingBooking);
    console.log(`Sending parked booking update email to: ${emailToSend}`);
    getEmailDescription().then((emailDescription) => {
      sendBookingConfirmationEmail({
        email: emailToSend,
        fullName,
        checkInDate,
        checkInTime,
        checkOutDate: checkOutDateStr,
        checkOutTime: checkOutTimeStr,
        licensePlate: existingBooking.plateNo || "",
        vehicleBrand: vehicleNames.brand ?? undefined,
        vehicleModel: vehicleNames.model ?? undefined,
        vehicleColor: vehicleNames.color ?? undefined,
        parkingType: parkingType?.name || existingBooking.parkingTypeId || "",
        washService: (updateData.washService as boolean) ?? existingBooking.washService,
        flightNumber: resolvedFlightNumber || undefined,
        dropOffOption: existingBooking.dropOffOption || undefined,
        pickUpOption: resolvedPickUpOption || undefined,
        finalPrice,
        isUpdate: true,
        emailDescription,
      }).then((result) => {
        if (result.success) {
          console.log(`Parked booking update email sent successfully to ${emailToSend}, messageId: ${result.messageId}`);
        } else {
          console.error(`Failed to send parked booking update email to ${emailToSend}: ${result.error}`);
        }
      });
    }).catch((err) => {
      console.error("Failed to send parked booking update email:", err);
    });
  }

  return {
    id: updatedBooking.id,
    parkPlace: updatedBooking.parkPlace,
    pickUpOption: updatedBooking.pickUpOption,
    washService: updatedBooking.washService,
    finalPrice: updatedBooking.finalPrice ? parseFloat(updatedBooking.finalPrice.toString()) : null,
  };
}

/**
 * The pick-up area. On the check-out day staff move a parked car from its place to the pick-up area;
 * its booking stays Parked with this place, so any number of cars can be there at once and it is
 * never "occupied".
 */
export const PICKUP_AREA_PLACE = 'A-000';

/** The Parked booking currently holding a place, as shown to staff before they take the place over. */
export interface ParkPlaceOccupant {
  id: string;
  fullName: string;
  plateNo: string | null;
  checkOutDate: string | null;
  checkOutTime: string | null;
}

type PrismaClientOrTx = Pick<typeof prisma, 'booking'>;

/** The Parked booking (other than excludeBookingId) holding parkPlace, if any. The pick-up area is never held. */
async function findParkPlaceOccupant(
  db: PrismaClientOrTx,
  parkPlace: string,
  excludeBookingId: string,
): Promise<ParkPlaceOccupant | null> {
  if (parkPlace === PICKUP_AREA_PLACE) return null;
  const occupant = await db.booking.findFirst({
    where: {
      parkPlace,
      bookingStatusId: 'bookingStatus_parked',
      id: { not: excludeBookingId },
      deleteflag: 0,
    },
    select: { id: true, name: true, surname: true, plateNo: true, dateTo: true, timeTo: true },
  });
  if (!occupant) return null;
  return {
    id: occupant.id,
    fullName: `${occupant.name ?? ''} ${occupant.surname ?? ''}`.trim(),
    plateNo: occupant.plateNo,
    checkOutDate: occupant.dateTo ? occupant.dateTo.toISOString().split('T')[0] : null,
    checkOutTime: occupant.timeTo ? occupant.timeTo.toISOString().split('T')[1].substring(0, 5) : null,
  };
}

export async function checkParkPlaceAvailability(
  parkPlace: string,
  excludeBookingId: string,
): Promise<{ available: boolean; occupant: ParkPlaceOccupant | null }> {
  const occupant = await findParkPlaceOccupant(prisma, parkPlace, excludeBookingId);
  return { available: !occupant, occupant };
}

const PLACE_OCCUPIED_MESSAGE = 'This parking place is already occupied by another vehicle';

/** A booking created without checkout details (dateTo null, price TBC) gets its checkout set to
 *  the moment it's actually checked out: dateTo = today, timeTo = now, and the price computed
 *  from check-in to today with the same rules as any other booking, including the customer
 *  discount and admin deduction stored on it. No extra fee can apply, since it isn't late. */
async function resolveTbcCheckout(booking: {
  dateFrom: Date;
  parkingTypeId: string | null;
  washService: boolean;
  dropOffOption: string | null;
  discountPercentage: unknown;
  deductedAmount: unknown;
}, now: Date): Promise<{ dateTo: Date; timeTo: Date; finalPrice: number | null }> {
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateTo = new Date(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T12:00:00Z`);
  const timeTo = parseTimeToDate(`${pad(now.getHours())}:${pad(now.getMinutes())}`);

  const priceSettings = await getPriceSettings();
  let basePrice: number | null = null;
  let increments: number[] | null = null;
  if (booking.parkingTypeId === 'parkingType_uncovered') {
    basePrice = priceSettings.priceUncovered;
    increments = priceSettings.priceIncrementsUncovered;
  } else if (booking.parkingTypeId === 'parkingType_covered') {
    basePrice = priceSettings.priceCovered;
    increments = priceSettings.priceIncrementsCovered;
  }
  if (basePrice === null) return { dateTo, timeTo, finalPrice: null };

  let price = calculateProgressivePrice(basePrice, calculateDays(booking.dateFrom, dateTo), increments);
  if (booking.washService && priceSettings.priceWash !== null) price += priceSettings.priceWash;
  if (hasAirportDelivery(booking.dropOffOption) && priceSettings.deliveryFee !== null) price += priceSettings.deliveryFee;

  const discountPercentage = Number(booking.discountPercentage ?? 0);
  if (discountPercentage > 0) price = Math.round(price * (1 - discountPercentage / 100) * 100) / 100;
  price = Math.max(0, Math.round((price - Number(booking.deductedAmount ?? 0)) * 100) / 100);

  return { dateTo, timeTo, finalPrice: price };
}

export async function estimateExtraFee(
  bookingId: string,
): Promise<{ extraFee: number; isLate: boolean; walleePaymentDate: string | null; tbcFinalPrice?: number | null } | null> {
  if (!isValidUUID(bookingId)) return null;

  const [booking, latestWallee] = await Promise.all([
    prisma.booking.findUnique({ where: { id: bookingId } }),
    prisma.walleeTransaction.findFirst({
      where: { bookingId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
  ]);
  if (!booking) return null;

  const walleePaymentDate = latestWallee?.createdAt
    ? (latestWallee.createdAt as Date).toISOString()
    : null;

  const checkOutDate = booking.dateTo ? new Date(booking.dateTo) : null;
  if (!checkOutDate) {
    const tbc = await resolveTbcCheckout(booking, new Date());
    return { extraFee: 0, isLate: false, walleePaymentDate, tbcFinalPrice: tbc.finalPrice };
  }

  checkOutDate.setHours(23, 59, 59, 999);
  const now = new Date();
  if (now <= checkOutDate) return { extraFee: 0, isLate: false, walleePaymentDate };

  const actualCheckOutDay = new Date(now);
  actualCheckOutDay.setHours(0, 0, 0, 0);
  const checkOutDay = new Date(booking.dateTo!);
  checkOutDay.setHours(0, 0, 0, 0);

  const diffTime = actualCheckOutDay.getTime() - checkOutDay.getTime();
  const extraDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

  if (extraDays <= 0 || !booking.parkingTypeId) return { extraFee: 0, isLate: true, walleePaymentDate };

  const priceSettings = await getPriceSettings();
  let increments: number[] | null = null;
  if (booking.parkingTypeId === 'parkingType_uncovered') {
    increments = priceSettings.priceIncrementsUncovered;
  } else if (booking.parkingTypeId === 'parkingType_covered') {
    increments = priceSettings.priceIncrementsCovered;
  }

  const checkInDate = booking.dateFrom ? new Date(booking.dateFrom) : null;
  if (!checkInDate) return { extraFee: 0, isLate: true, walleePaymentDate };

  const originalDays = calculateDays(checkInDate, checkOutDay);
  const calculatedExtraFee = calculateExtraFeeProgressive(originalDays, extraDays, increments);
  return { extraFee: calculatedExtraFee, isLate: true, walleePaymentDate };
}

/** Non-cash/card tags used on checkin_transactions/completion_transactions rows.
 *  'discount' and 'complimentary' rows permanently waive part of what's owed (see
 *  getBookingPaidBreakdown); 'fee_waived' rows are purely informational and never affect it. */
const WAIVER_PAYMENT_METHODS = ['discount', 'complimentary'];

/** Sums real money collected so far (Wallee + in-person, whatever their tag) and how much has
 *  been permanently waived off the price via a discount/complimentary pair (see the two negative
 *  tags above) — everything callers need to compute what's still due at check-in or checkout. */
async function getBookingPaidBreakdown(bookingId: string): Promise<{
  walleePaid: number;
  checkinPaid: number;
  completionPaid: number;
  waived: number;
}> {
  const [walleeResult, checkinResult, completionResult, waivedResult] = await Promise.all([
    prisma.$queryRawUnsafe<{ total: string }[]>(
      `SELECT COALESCE(SUM(amount), 0)::text as total FROM wallee_transactions WHERE "bookingId" = $1`,
      bookingId,
    ),
    prisma.$queryRawUnsafe<{ total: string }[]>(
      `SELECT COALESCE(SUM(amount), 0)::text as total FROM checkin_transactions WHERE booking_id = $1`,
      bookingId,
    ),
    prisma.$queryRawUnsafe<{ total: string }[]>(
      `SELECT COALESCE(SUM(amount), 0)::text as total FROM completion_transactions WHERE booking_id = $1`,
      bookingId,
    ),
    prisma.$queryRawUnsafe<{ total: string }[]>(
      `SELECT
        COALESCE((SELECT SUM(amount) FROM checkin_transactions WHERE booking_id = $1 AND amount < 0 AND payment_method = ANY($2)), 0)
        + COALESCE((SELECT SUM(amount) FROM completion_transactions WHERE booking_id = $1 AND amount < 0 AND payment_method = ANY($2)), 0)
        as total`,
      bookingId,
      WAIVER_PAYMENT_METHODS,
    ),
  ]);

  return {
    walleePaid: parseFloat(walleeResult[0]?.total ?? '0'),
    checkinPaid: parseFloat(checkinResult[0]?.total ?? '0'),
    completionPaid: parseFloat(completionResult[0]?.total ?? '0'),
    waived: Math.abs(parseFloat(waivedResult[0]?.total ?? '0')),
  };
}

/** super_admin "Hide": sets dismissFlag so the bookings leave the Undelivered Receipts list.
 *  Restricted to bookings that are actually on that list; nothing else about them changes. */
export async function dismissUndeliveredReceiptBookings(ids: string[]): Promise<{ updated: number; deleted: number }> {
  const validIds = ids.filter(isValidUUID);
  if (validIds.length === 0) return { updated: 0, deleted: 0 };

  return await prisma.$transaction(async (tx) => {
    // 1. Perform the initial update
    const updateResult = await tx.booking.updateMany({
      where: {
        id: { in: validIds },
        bookingStatusId: 'bookingStatus_completed',
        emailSent: false,
        dismissFlag: false,
        deleteflag: 0,
      },
      data: { dismissFlag: true },
    });

    // 2. Retrieve the IDs of the bookings where dismissFlag is now true
    // (Filtering by validIds ensures we only look at the batch we are currently processing)
    const bookingsToDelete = await tx.booking.findMany({
      where: {
        id: { in: validIds },
        dismissFlag: true,
        deleteflag: 0,
      },
      select: { id: true },
    });

    const targetIds = bookingsToDelete.map((b) => b.id);
    
    // If no bookings match, return early with the update count
    if (targetIds.length === 0) {
      return { updated: updateResult.count, deleted: 0 };
    }

    // 3. Delete dependent records from other tables first to avoid Foreign Key violations
    await tx.checkinTransaction.deleteMany({
      where: { bookingId: { in: targetIds } },
    });

    await tx.completionTransaction.deleteMany({
      where: { bookingId: { in: targetIds } },
    });

    await tx.bookingImage.deleteMany({
      where: { bookingId: { in: targetIds } },
    });

    // Receipts
    const linesToDelete = await tx.receiptHeader.findMany({
      where: {
        bookingId: { in: targetIds },
      },
      select: { id: true },
    });

    const linesIdsToDelete = linesToDelete.map((b) => b.id);
    
    await tx.receiptLine.deleteMany({
      where: { receiptId: { in: linesIdsToDelete } },
    });

    await tx.receiptHeader.deleteMany({
      where: { bookingId: { in: targetIds } },
    });

    // 4. Delete the actual booking records
    const deleteResult = await tx.booking.deleteMany({
      where: { id: { in: targetIds } },
    });

    return {
      updated: updateResult.count,
      deleted: deleteResult.count,
    };
  });
}

/** Sets bookings.emailSent: a receipt has reached the customer, either emailed as an attachment
 *  (call only after the mail provider accepted it), printed (reported by the frontend once the
 *  printer agent accepted the job) or downloaded by the customer themselves as a PDF.
 *  Never call it for emails/prints that carry no receipt. */
export async function markReceiptDelivered(bookingId: string): Promise<void> {
  await prisma.booking.update({ where: { id: bookingId }, data: { emailSent: true } })
    .catch((err) => console.error(`Failed to set emailSent for booking ${bookingId}:`, err));
}

/** Card payments are always emailed; cash only when the driver/admin ticked "Email receipt". */
function shouldEmailInPersonReceipt(paymentMethod: string, sendEmail?: boolean): boolean {
  return paymentMethod === 'card' || (paymentMethod === 'cash' && sendEmail === true);
}

async function createAndSendReceiptForInPersonPayment(
  bookingId: string,
  lineType: 'CHECKIN' | 'CHECKOUT',
  amount: number,
  sendEmail: boolean,
): Promise<string | null> {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return null;

  const lines: ReceiptLineInput[] = [{
    lineType,
    description: lineType === 'CHECKIN' ? 'Check-in payment' : 'Check-out payment',
    amount,
  }];

  const receipt = await createReceipt({ bookingId, lines })
    .catch((err) => { console.error('Failed to create receipt for in-person payment:', err); return null; });
  if (!receipt) return null;

  const receiptId = receipt.id;

  // Fire-and-forget: PDF generation, S3 upload, and email
  (async () => {
    let pdfBuffer: Buffer | undefined;
    try {
      pdfBuffer = await generateReceiptPdf({
        receiptNumber: receipt.receiptNumber,
        receiptDate: receipt.createdAt,
        bookingReference: booking.bookingReference || booking.id,
        customerName: `${booking.name} ${booking.surname}`.trim(),
        totalAmount: receipt.totalAmount,
        discount: null,
        lines: receipt.lines,
      });
      const s3Key = await uploadPdfToS3(bookingId, pdfBuffer, receipt.receiptNumber);
      await prisma.receiptHeader.update({ where: { id: receiptId }, data: { pdfKey: s3Key } });
    } catch (err) {
      console.error('Failed to generate/upload receipt PDF for in-person payment:', err);
      pdfBuffer = undefined;
    }

    if (sendEmail && booking.email) {
      const parkingType = await prisma.parkingType.findUnique({
        where: { id: booking.parkingTypeId || '' },
        select: { name: true },
      });
      const emailDescription = await getEmailDescription();
      const vehicleNames = await getVehicleNames(booking);
      const checkInDate = booking.dateFrom.toISOString().split('T')[0];
      const checkInTime = booking.timeFrom
        ? (booking.timeFrom as Date).toISOString().split('T')[1].substring(0, 5)
        : '00:00';
      const checkOutDate = booking.dateTo ? (booking.dateTo as Date).toISOString().split('T')[0] : undefined;
      const checkOutTime = booking.timeTo
        ? (booking.timeTo as Date).toISOString().split('T')[1].substring(0, 5)
        : undefined;

      sendBookingConfirmationEmail({
        email: booking.email,
        fullName: `${booking.name} ${booking.surname}`.trim(),
        checkInDate,
        checkInTime,
        checkOutDate,
        checkOutTime,
        licensePlate: booking.plateNo || '',
        vehicleBrand: vehicleNames.brand ?? undefined,
        vehicleModel: vehicleNames.model ?? undefined,
        vehicleColor: vehicleNames.color ?? undefined,
        parkingType: parkingType?.name || booking.parkingTypeId || '',
        washService: booking.washService || false,
        flightNumber: booking.returnFlight || undefined,
        dropOffOption: booking.dropOffOption || undefined,
        pickUpOption: booking.pickUpOption || undefined,
        finalPrice: amount,
        emailDescription,
        paymentStatus: 'paid',
        isPaymentConfirmation: true,
        receiptPdfBuffer: pdfBuffer,
      }).then(async (result) => {
        if (result.success && pdfBuffer) await markReceiptDelivered(bookingId);
      }).catch((err) => console.error('Failed to send in-person payment email:', err));
    }
  })().catch((err) => console.error('Failed to deliver receipt for in-person payment:', err));

  return receiptId;
}

export async function completeBooking(
  bookingId: string,
  params: {
    amount: number;
    paymentMethod: string;
    /** Admin confirmed the shortfall between the full remaining balance and `amount` is a
     *  discount. Unlike check-in, checkout has no later collection point, so a shortfall
     *  without this flag is rejected rather than silently deferred. */
    isDiscount?: boolean;
    /** Cash only: driver/admin opted to email the receipt. Card receipts are always emailed. */
    sendEmail?: boolean;
    applyExtraFee: boolean;
    actorUserId: string;
    actorName: string;
    notes?: string;
    shiftId?: number | null;
  },
): Promise<{ success: boolean; completionTransactionId: string; receiptId?: string } | null> {
  if (!isValidUUID(bookingId)) return null;

  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return null;
  if (booking.bookingStatusId !== 'bookingStatus_parked') {
    throw new Error('Only parked bookings can be completed.');
  }

  const estimate = await estimateExtraFee(bookingId);
  const estimatedFee = estimate?.extraFee ?? 0;
  const extraFeeToApply = (params.applyExtraFee && estimatedFee > 0) ? estimatedFee : null;

  // No checkout details yet (price TBC): checkout happens now, so price it now — never let a
  // missing price fall through as €0 owed.
  const tbcCheckout = booking.dateTo ? null : await resolveTbcCheckout(booking, new Date());
  if (tbcCheckout && tbcCheckout.finalPrice === null) {
    throw new Error('Cannot calculate the price for this booking — check its parking type and the price settings.');
  }
  const finalPrice = tbcCheckout ? tbcCheckout.finalPrice! : Number(booking.finalPrice ?? 0);

  const breakdown = await getBookingPaidBreakdown(bookingId);
  const rawDue = parseFloat((finalPrice + (extraFeeToApply ?? 0) - breakdown.waived
    - (breakdown.walleePaid + breakdown.checkinPaid + breakdown.completionPaid)).toFixed(2));
  const fullDue = Math.max(rawDue, 0);

  const isRefund = params.paymentMethod === 'refund';
  if (isRefund) {
    // Server re-derives the refund from the booking's own numbers — never trusts a client-supplied
    // amount — so a refund can only be recorded when the booking is genuinely overpaid.
    if (rawDue >= 0 || Math.abs(params.amount - rawDue) > 0.01) {
      throw new Error("Refund amount does not match this booking's actual overpayment.");
    }
  } else if (params.amount < fullDue && !params.isDiscount) {
    throw new Error('Amount must equal the full remaining balance, or be confirmed as a discount.');
  }
  const isActualDiscount = !isRefund && params.isDiscount && params.amount < fullDue;
  const discountAmount = isActualDiscount ? parseFloat((fullDue - params.amount).toFixed(2)) : 0;

  const result = await prisma.$transaction(async (tx) => {
    const updateData: Record<string, any> = {
      bookingStatus: { connect: { id: 'bookingStatus_completed' } },
      actualCheckOut: new Date(),
      checkOutBy: params.actorName || params.actorUserId,
      extraFee: extraFeeToApply,
    };
    if (tbcCheckout) {
      updateData.dateTo = tbcCheckout.dateTo;
      updateData.timeTo = tbcCheckout.timeTo;
      updateData.finalPrice = tbcCheckout.finalPrice;
    }

    await tx.booking.update({ where: { id: bookingId }, data: updateData });

    let completion;
    if (isRefund) {
      completion = await tx.completionTransaction.create({
        data: { bookingId, amount: params.amount, userId: params.actorUserId, paymentMethod: 'refund', notes: params.notes || `Refund issued at checkout: €${Math.abs(params.amount).toFixed(2)} (Cash).`, shiftId: params.shiftId ?? null },
      });
    } else if (isActualDiscount) {
      await tx.completionTransaction.create({
        data: { bookingId, amount: fullDue, userId: params.actorUserId, paymentMethod: params.paymentMethod, notes: `Full remaining balance due at checkout: €${fullDue.toFixed(2)}.`, shiftId: params.shiftId ?? null },
      });
      completion = await tx.completionTransaction.create({
        data: { bookingId, amount: -discountAmount, userId: params.actorUserId, paymentMethod: 'discount', notes: `Discount applied at checkout: -€${discountAmount.toFixed(2)}.`, shiftId: params.shiftId ?? null },
      });
    } else {
      completion = await tx.completionTransaction.create({
        data: {
          bookingId,
          amount: params.amount,
          userId: params.actorUserId,
          paymentMethod: params.paymentMethod,
          notes: params.notes || null,
          shiftId: params.shiftId ?? null,
        },
      });
    }

    if (!params.applyExtraFee && estimatedFee > 0) {
      await tx.completionTransaction.create({
        data: { bookingId, amount: estimatedFee, userId: params.actorUserId, paymentMethod: 'fee_waived', notes: `Extra fee that would normally apply: €${estimatedFee.toFixed(2)}.`, shiftId: params.shiftId ?? null },
      });
      await tx.completionTransaction.create({
        data: { bookingId, amount: -estimatedFee, userId: params.actorUserId, paymentMethod: 'fee_waived', notes: 'Extra fee waived at checkout.', shiftId: params.shiftId ?? null },
      });
    }

    return completion;
  });

  let receiptId: string | undefined;
  if (params.amount > 0) {
    receiptId = await createAndSendReceiptForInPersonPayment(bookingId, 'CHECKOUT', params.amount, shouldEmailInPersonReceipt(params.paymentMethod, params.sendEmail))
      .catch((err) => { console.error('Failed to process checkout receipt:', err); return null; }) ?? undefined;
  }

  return { success: true, completionTransactionId: result.id, receiptId };
}

export async function getCheckinPaymentInfo(
  bookingId: string,
): Promise<{ latestPaymentDate: string | null } | null> {
  if (!isValidUUID(bookingId)) return null;

  const latest = await prisma.walleeTransaction.findFirst({
    where: { bookingId },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });

  return {
    latestPaymentDate: latest?.createdAt
      ? (latest.createdAt as Date).toISOString()
      : null,
  };
}

export async function recordCheckinPayment(
  bookingId: string,
  params: {
    amount: number;
    paymentMethod: string;
    /** Admin confirmed the shortfall between the full due amount and `amount` is a discount,
     *  not a partial payment to defer to checkout. Ignored unless amount is actually short. */
    isDiscount?: boolean;
    /** Cash only: driver/admin opted to email the receipt. Card receipts are always emailed. */
    sendEmail?: boolean;
    actorUserId: string;
    notes?: string;
    shiftId?: number | null;
  },
): Promise<{ success: boolean; id: string; receiptId?: string } | null> {
  if (!isValidUUID(bookingId)) return null;

  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.deleteflag !== 0) return null;

  const breakdown = await getBookingPaidBreakdown(bookingId);
  const fullDue = Math.max(
    parseFloat((Number(booking.finalPrice ?? 0) - breakdown.waived
      - (breakdown.walleePaid + breakdown.checkinPaid + breakdown.completionPaid)).toFixed(2)),
    0,
  );

  let recordId: string;

  if (params.paymentMethod === 'complimentary') {
    const negative = await prisma.$transaction(async (tx) => {
      await tx.checkinTransaction.create({
        data: { bookingId, amount: fullDue, userId: params.actorUserId, paymentMethod: 'complimentary', notes: 'Complimentary', shiftId: params.shiftId ?? null },
      });
      return tx.checkinTransaction.create({
        data: { bookingId, amount: -fullDue, userId: params.actorUserId, paymentMethod: 'complimentary', notes: 'Complimentary', shiftId: params.shiftId ?? null },
      });
    });
    recordId = negative.id;
  } else if (params.isDiscount && params.amount < fullDue) {
    const discountAmount = parseFloat((fullDue - params.amount).toFixed(2));
    const discountRecord = await prisma.$transaction(async (tx) => {
      await tx.checkinTransaction.create({
        data: { bookingId, amount: fullDue, userId: params.actorUserId, paymentMethod: params.paymentMethod, notes: `Full amount due at check-in: €${fullDue.toFixed(2)}.`, shiftId: params.shiftId ?? null },
      });
      return tx.checkinTransaction.create({
        data: { bookingId, amount: -discountAmount, userId: params.actorUserId, paymentMethod: 'discount', notes: `Discount applied at check-in: -€${discountAmount.toFixed(2)}.`, shiftId: params.shiftId ?? null },
      });
    });
    recordId = discountRecord.id;
  } else {
    const record = await prisma.checkinTransaction.create({
      data: {
        bookingId,
        amount: params.amount,
        userId: params.actorUserId,
        paymentMethod: params.paymentMethod,
        notes: params.notes || null,
        shiftId: params.shiftId ?? null,
      },
    });
    recordId = record.id;
  }

  let receiptId: string | undefined;
  if (params.amount > 0) {
    receiptId = await createAndSendReceiptForInPersonPayment(bookingId, 'CHECKIN', params.amount, shouldEmailInPersonReceipt(params.paymentMethod, params.sendEmail))
      .catch((err) => { console.error('Failed to process check-in receipt:', err); return null; }) ?? undefined;
  }

  return { success: true, id: recordId, receiptId };
}

export async function generateAndStoreCheckinReceipt(bookingId: string): Promise<string | null> {
  if (!isValidUUID(bookingId)) return null;

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      walleeTransactions: true,
      checkinTransactions: true,
      carModel: { select: { name: true } },
    },
  });

  if (!booking || booking.deleteflag !== 0) return null;

  const walleePaid = booking.walleeTransactions.reduce((sum, t) => sum + Number(t.amount), 0);
  const checkinPaid = booking.checkinTransactions.reduce((sum, t) => sum + Number(t.amount), 0);
  const totalPrice = booking.finalPrice === null ? null : Number(booking.finalPrice);
  const checkInDateTime = booking.actualCheckIn ?? new Date();

  const data: CheckinReceiptData = {
    bookingReference: booking.bookingReference || booking.id,
    customerName: `${booking.name} ${booking.surname}`.trim(),
    checkInDateTime,
    scheduledCheckOut: booking.dateTo ?? null,
    licensePlate: booking.plateNo ?? null,
    carModel: booking.carModel?.name ?? null,
    adults: booking.adults ?? null,
    keepKeys: booking.keepKeys ?? null,
    mileageKm: booking.mileageKm ?? null,
    totalPrice,
    walleePaid,
    checkinPaid,
  };

  const pdfBuffer = await generateCheckinReceiptPdf(data);
  const key = await uploadCheckinReceiptToS3(bookingId, pdfBuffer, checkInDateTime);
  return getPresignedUrl(key, 900);
}

/** Every genuine in-person payment receipt for a booking, of the given type — real
 *  `receipts_header`/`receipts_lines` rows (`transaction_id` null identifies an in-person
 *  payment, as opposed to an online Wallee one), each created by
 *  `createAndSendReceiptForInPersonPayment` at the moment that payment was recorded.
 *  Returning the actual stored receipt (not a fabricated id) is what makes "Receipt No"
 *  on the printed/downloaded/emailed document match what's really in the database. */
async function buildInPersonPaymentReceiptsData(
  bookingId: string,
  lineType: 'CHECKIN' | 'CHECKOUT'
): Promise<ReceiptPdfData[]> {
  if (!isValidUUID(bookingId)) return [];

  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return [];

  const receipts = await prisma.receiptHeader.findMany({
    where: { bookingId, transactionId: null, lines: { some: { lineType } } },
    include: { lines: true },
    orderBy: { createdAt: 'asc' },
  });

  const customerName = `${booking.name} ${booking.surname}`.trim();

  return receipts.map((r) => ({
    receiptNumber: r.receiptNumber || r.id,
    receiptDate: r.createdAt,
    bookingReference: booking.bookingReference || booking.id,
    customerName,
    totalAmount: Number(r.totalAmount),
    discount: r.discount ?? null,
    lines: r.lines.map((l) => ({
      lineType: l.lineType as ReceiptLineInput['lineType'],
      description: l.description,
      amount: Number(l.amount),
    })),
  }));
}

/** Every genuine online (Wallee) payment for a booking, each as its own real, already-issued
 *  receipt — `receipts_header`/`receipts_lines` rows with `transaction_id` set (the discriminator
 *  that excludes in-person check-in/checkout receipts, which leave `transaction_id` null). A
 *  booking amended after its first online payment gets a *separate* receipt per payment, each
 *  with its own number, lines, and discount — so these are returned individually rather than
 *  merged into one synthetic document; callers print/email/download each one as-is. */
async function buildPrepaidReceiptsData(bookingId: string): Promise<ReceiptPdfData[]> {
  if (!isValidUUID(bookingId)) return [];

  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return [];

  const receipts = await prisma.receiptHeader.findMany({
    where: { bookingId, transactionId: { not: null } },
    include: { lines: true },
    orderBy: { createdAt: 'asc' },
  });

  const customerName = `${booking.name} ${booking.surname}`.trim();

  return receipts.map((r) => ({
    receiptNumber: r.receiptNumber || r.id,
    receiptDate: r.createdAt,
    bookingReference: booking.bookingReference || booking.id,
    customerName,
    totalAmount: Number(r.totalAmount),
    discount: r.discount ?? null,
    lines: r.lines.map((l) => ({
      lineType: l.lineType as ReceiptLineInput['lineType'],
      description: l.description,
      amount: Number(l.amount),
    })),
  }));
}

/** Binds several already-rendered PDFs into one multi-page document, page order preserved,
 *  content of each page untouched — used so a customer's single download click can't be
 *  silently defeated by the browser's popup blocker (which allows only one `window.open()`
 *  per click), without pretending the N receipts were ever one document. */
async function mergePdfBuffers(buffers: Buffer[]): Promise<Buffer> {
  const merged = await PDFDocument.create();
  for (const buf of buffers) {
    const doc = await PDFDocument.load(buf);
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    pages.forEach((page) => merged.addPage(page));
  }
  return Buffer.from(await merged.save());
}

/** Customer self-service download: every genuine pre-paid receipt for the booking, each
 *  page an unaltered render of that receipt's real data — merged into one file only so a
 *  single click reliably yields one download; a booking with one receipt just gets that
 *  one PDF back untouched. */
export async function getPrepaidPaymentPdf(bookingId: string): Promise<Buffer | null> {
  const receipts = await buildPrepaidReceiptsData(bookingId);
  if (receipts.length === 0) return null;

  const buffers = await Promise.all(receipts.map((r) => generateReceiptPdf(r)));
  return buffers.length === 1 ? buffers[0] : mergePdfBuffers(buffers);
}

async function buildCheckinReceiptData(bookingId: string): Promise<CheckinReceiptData | null> {
  if (!isValidUUID(bookingId)) return null;

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { walleeTransactions: true, checkinTransactions: true, carModel: { select: { name: true } } },
  });

  if (!booking || booking.deleteflag !== 0) return null;

  return {
    bookingReference: booking.bookingReference || booking.id,
    customerName: `${booking.name} ${booking.surname}`.trim(),
    checkInDateTime: booking.actualCheckIn ?? new Date(),
    scheduledCheckOut: booking.dateTo ?? null,
    licensePlate: booking.plateNo ?? null,
    carModel: booking.carModel?.name ?? null,
    adults: booking.adults ?? null,
    keepKeys: booking.keepKeys ?? null,
    mileageKm: booking.mileageKm ?? null,
    totalPrice: booking.finalPrice === null ? null : Number(booking.finalPrice),
    walleePaid: booking.walleeTransactions.reduce((sum, t) => sum + Number(t.amount), 0),
    checkinPaid: booking.checkinTransactions.reduce((sum, t) => sum + Number(t.amount), 0),
  };
}

async function buildBookingTagData(bookingId: string): Promise<BookingTagData | null> {
  if (!isValidUUID(bookingId)) return null;

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
  });

  if (!booking || booking.deleteflag !== 0) return null;
  // The tag shows the parking place, so it exists only once the car is parked.
  if (booking.bookingStatusId !== 'bookingStatus_parked' && booking.bookingStatusId !== 'bookingStatus_completed') return null;

  return {
    customerName: `${booking.name} ${booking.surname}`.trim(),
    plateNo: booking.plateNo ?? null,
    returnFlight: booking.returnFlight ?? null,
    dateTo: booking.dateTo ?? null,
    timeTo: booking.timeTo ?? null,
    actualCheckIn: booking.actualCheckIn ?? null,
    parkPlace: booking.parkPlace ?? null,
    adults: booking.adults ?? null,
    finalPrice: booking.finalPrice != null ? Number(booking.finalPrice) : null,
    keepKeys: booking.keepKeys ?? null,
    pickUpOption: booking.pickUpOption ?? null,
    mileageKm: booking.mileageKm ?? null,
  };
}

export async function generateCheckinPaymentZplForBooking(bookingId: string): Promise<string | null> {
  const receipts = await buildInPersonPaymentReceiptsData(bookingId, 'CHECKIN');
  if (receipts.length === 0) return null;
  const labels = await Promise.all(receipts.map((r) => generateThermalReceiptZpl(r)));
  return labels.join('');
}

export async function generateCompletionPaymentZplForBooking(bookingId: string): Promise<string | null> {
  const receipts = await buildInPersonPaymentReceiptsData(bookingId, 'CHECKOUT');
  if (receipts.length === 0) return null;
  const labels = await Promise.all(receipts.map((r) => generateThermalReceiptZpl(r)));
  return labels.join('');
}

/** Concatenates one ZPL label per genuine online payment into a single print job — a ZPL
 *  stream can hold multiple back-to-back ^XA...^XZ blocks, which the printer treats as
 *  separate labels, so this prints each receipt as its own physical slip in one go. */
export async function generatePrepaidPaymentZplForBooking(bookingId: string): Promise<string | null> {
  const receipts = await buildPrepaidReceiptsData(bookingId);
  if (receipts.length === 0) return null;
  const labels = await Promise.all(receipts.map((r) => generateThermalReceiptZpl(r)));
  return labels.join('');
}

export async function generateCheckinReceiptZplForBooking(bookingId: string): Promise<string | null> {
  const data = await buildCheckinReceiptData(bookingId);
  return data ? generateCheckinReceiptZpl(data) : null;
}

export async function generateBookingTagZplForBooking(bookingId: string): Promise<string | null> {
  const data = await buildBookingTagData(bookingId);
  return data ? generateBookingTagZpl(data) : null;
}

interface EmailDocumentResult {
  success: boolean;
  error?: string;
}

/** Direct PDF for self-service download (customer's own booking, or admin/driver) — same
 *  data + renderer the email flow above already uses, just returned instead of mailed.
 *  A4 format (same renderer the pre-paid receipt already used) — printing stays thermal
 *  via the separate /zpl routes below, which this doesn't touch. */
export async function getCheckinPaymentPdf(bookingId: string): Promise<Buffer | null> {
  const receipts = await buildInPersonPaymentReceiptsData(bookingId, 'CHECKIN');
  if (receipts.length === 0) return null;
  const buffers = await Promise.all(receipts.map((r) => generateReceiptPdf(r)));
  return buffers.length === 1 ? buffers[0] : mergePdfBuffers(buffers);
}

export async function getCompletionPaymentPdf(bookingId: string): Promise<Buffer | null> {
  const receipts = await buildInPersonPaymentReceiptsData(bookingId, 'CHECKOUT');
  if (receipts.length === 0) return null;
  const buffers = await Promise.all(receipts.map((r) => generateReceiptPdf(r)));
  return buffers.length === 1 ? buffers[0] : mergePdfBuffers(buffers);
}

export async function emailCheckinPaymentForBooking(bookingId: string, email: string): Promise<EmailDocumentResult> {
  const receipts = await buildInPersonPaymentReceiptsData(bookingId, 'CHECKIN');
  if (receipts.length === 0) return { success: false, error: "No check-in payment found for this booking" };

  const [firstBuffer, ...restBuffers] = await Promise.all(receipts.map((r) => generateReceiptPdf(r)));
  const multiple = receipts.length > 1;
  const result = await sendDocumentEmail({
    email,
    subject: multiple ? "Your Check-in Payment Receipts - Park & Travel" : "Your Check-in Payment Receipt - Park & Travel",
    bodyText: multiple
      ? `Please find attached your ${receipts.length} check-in payment receipts for booking ${receipts[0].customerName}.`
      : `Please find attached your check-in payment receipt for booking ${receipts[0].customerName}.`,
    pdfBuffer: firstBuffer,
    attachmentName: multiple ? "checkin-payment-receipt-1.pdf" : "checkin-payment-receipt.pdf",
    additionalAttachments: restBuffers.map((buffer, i) => ({ buffer, name: `checkin-payment-receipt-${i + 2}.pdf` })),
  });
  if (result.success) await markReceiptDelivered(bookingId);
  return result;
}

export async function emailCompletionPaymentForBooking(bookingId: string, email: string): Promise<EmailDocumentResult> {
  const receipts = await buildInPersonPaymentReceiptsData(bookingId, 'CHECKOUT');
  if (receipts.length === 0) return { success: false, error: "No checkout payment found for this booking" };

  const [firstBuffer, ...restBuffers] = await Promise.all(receipts.map((r) => generateReceiptPdf(r)));
  const multiple = receipts.length > 1;
  const result = await sendDocumentEmail({
    email,
    subject: multiple ? "Your Checkout Payment Receipts - Park & Travel" : "Your Checkout Payment Receipt - Park & Travel",
    bodyText: multiple
      ? `Please find attached your ${receipts.length} checkout payment receipts for booking ${receipts[0].customerName}.`
      : `Please find attached your checkout payment receipt for booking ${receipts[0].customerName}.`,
    pdfBuffer: firstBuffer,
    attachmentName: multiple ? "checkout-payment-receipt-1.pdf" : "checkout-payment-receipt.pdf",
    additionalAttachments: restBuffers.map((buffer, i) => ({ buffer, name: `checkout-payment-receipt-${i + 2}.pdf` })),
  });
  if (result.success) await markReceiptDelivered(bookingId);
  return result;
}

export async function emailPrepaidPaymentForBooking(bookingId: string, email: string): Promise<EmailDocumentResult> {
  const receipts = await buildPrepaidReceiptsData(bookingId);
  if (receipts.length === 0) return { success: false, error: "No pre-paid online payment found for this booking" };

  const [firstBuffer, ...restBuffers] = await Promise.all(receipts.map((r) => generateReceiptPdf(r)));
  const multiple = receipts.length > 1;

  const result = await sendDocumentEmail({
    email,
    subject: multiple ? "Your Pre-paid Receipts - Park & Travel" : "Your Pre-paid Receipt - Park & Travel",
    bodyText: multiple
      ? `Please find attached your ${receipts.length} pre-paid receipts for booking ${receipts[0].customerName}.`
      : `Please find attached your pre-paid receipt for booking ${receipts[0].customerName}.`,
    pdfBuffer: firstBuffer,
    attachmentName: multiple ? "prepaid-receipt-1.pdf" : "prepaid-receipt.pdf",
    additionalAttachments: restBuffers.map((buffer, i) => ({ buffer, name: `prepaid-receipt-${i + 2}.pdf` })),
  });
  if (result.success) await markReceiptDelivered(bookingId);
  return result;
}

export async function emailCheckinReceiptForBooking(bookingId: string, email: string): Promise<EmailDocumentResult> {
  const data = await buildCheckinReceiptData(bookingId);
  if (!data) return { success: false, error: "Booking not found" };

  const pdfBuffer = await generateCheckinReceiptPdf(data);
  return sendDocumentEmail({
    email,
    subject: "Your Check-in Receipt - Park & Travel",
    bodyText: `Please find attached your check-in receipt for booking ${data.customerName}.`,
    pdfBuffer,
    attachmentName: "checkin-receipt.pdf",
  });
}

export async function emailBookingTagForBooking(bookingId: string, email: string): Promise<EmailDocumentResult> {
  const data = await buildBookingTagData(bookingId);
  if (!data) return { success: false, error: "Booking not found" };

  const pdfBuffer = await generateBookingTagPdf(data);
  return sendDocumentEmail({
    email,
    subject: "Your Booking Tag - Park & Travel",
    bodyText: `Please find attached your booking tag for booking ${data.customerName}.`,
    pdfBuffer,
    attachmentName: "booking-tag.pdf",
  });
}

export { isValidDateFormat, isDateInPast, isValidUUID, getCheckOutOrderError };
