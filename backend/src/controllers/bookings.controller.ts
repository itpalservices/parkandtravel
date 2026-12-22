import { Request, Response } from "express";
import { validateVehicleIds, VehicleIds, VehicleValidationError } from "../services/vehicles.service";
import {
  getBookings,
  getOverstayedBookings,
  getBookingById,
  isStatusTransitionAllowed,
  AT_FACILITY_STATUSES,
  softDeleteBooking,
  isValidDateFormat,
  isDateInPast,
  isValidUUID,
  getCheckOutOrderError,
  createGuestBooking as createGuestBookingService,
  createBooking as createBookingService,
  updateBooking as updateBookingService,
  updateBookingStatus as updateBookingStatusService,
  checkInBooking as checkInBookingService,
  BookingStateError,
  BookingValidationError,
  updateBookingNote as updateBookingNoteService,
  stageBookingUpdate as stageBookingUpdateService,
  estimateExtraFee as estimateExtraFeeService,
  completeBooking as completeBookingService,
  getCheckinPaymentInfo as getCheckinPaymentInfoService,
  recordCheckinPayment as recordCheckinPaymentService,
  generateAndStoreCheckinReceipt as generateAndStoreCheckinReceiptService,
  generateCheckinReceiptZplForBooking,
  generateCheckinPaymentZplForBooking,
  generateCompletionPaymentZplForBooking,
  generatePrepaidPaymentZplForBooking,
  generateBookingTagZplForBooking,
  emailCheckinReceiptForBooking,
  emailCheckinPaymentForBooking,
  emailCompletionPaymentForBooking,
  emailPrepaidPaymentForBooking,
  markReceiptDelivered,
  emailBookingTagForBooking,
  getCheckinPaymentPdf,
  getCompletionPaymentPdf,
  getPrepaidPaymentPdf,
  dismissUndeliveredReceiptBookings,
} from "../services/bookings.service";
import { AuthUser } from "../middleware/auth.middleware";
import { getAvailableAfterDays, getDaysOff } from "../services/settings.service";
import { getDayOffError } from "../utils/daysOff.utils";
import { getUserDiscount } from "../services/auth0.service";
import { prisma } from "../lib/prisma";
import { updateShiftActivity, getOpenShiftId } from "../services/shifts.service";

/** The error for a check-in/check-out on a day off (dates the booking already has are accepted), or null. */
async function getBookingDayOffError(
  checkInDate: string | null | undefined,
  checkOutDate: string | null | undefined,
  existing?: { dateFrom?: string | null; dateTo?: string | null },
): Promise<string | null> {
  if (!checkInDate && !checkOutDate) return null;
  return getDayOffError(await getDaysOff(), checkInDate, checkOutDate, existing);
}

export async function listBookings(req: Request, res: Response): Promise<void> {
  try {
    const { dateFrom, dateTo, search, page, limit, filterBy } = req.query;

    const pageNum = parseInt(page as string, 10) || 1;
    const limitNum = parseInt(limit as string, 10) || 20;
    const filterByValue = (filterBy as string) || 'both';

    if (dateFrom !== undefined) {
      if (!isValidDateFormat(dateFrom as string)) {
        res.status(400).json({
          error: "dateFrom must be a valid date in YYYY-MM-DD format",
        });
        return;
      }
    }

    if (dateTo !== undefined) {
      if (!isValidDateFormat(dateTo as string)) {
        res
          .status(400)
          .json({ error: "dateTo must be a valid date in YYYY-MM-DD format" });
        return;
      }
    }

    if (dateFrom && dateTo) {
      const fromDate = new Date(dateFrom as string);
      const toDate = new Date(dateTo as string);
      if (fromDate > toDate) {
        res.status(400).json({ error: "dateFrom cannot be after dateTo" });
        return;
      }
    }

    const authUser = req.authUser as AuthUser | undefined;
    const isRegularUser = authUser?.role === "user";

    if (isRegularUser && !authUser?.email) {
      res.status(403).json({ error: "Email claim required for user access" });
      return;
    }

    const userId = isRegularUser ? authUser?.sub : undefined;

    // Admin/driver get overstayed and unknown-checkout parked bookings in a dedicated
    // table instead (see listOverstayedBookings); a customer's own single table is
    // unaffected and keeps including them exactly as before.
    const excludeOverstayed = !isRegularUser;

    const result = await getBookings({
      dateFrom: dateFrom as string | undefined,
      dateTo: dateTo as string | undefined,
      search: search as string | undefined,
      page: pageNum,
      limit: limitNum,
      userId,
      filterBy: filterByValue as 'check-ins' | 'check-outs' | 'both',
      excludeOverstayed,
    });

    res.json(result);
  } catch (error) {
    console.error("Error listing bookings:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

/** super_admin only: completed bookings with emailSent = false. Same date-range semantics as
 *  the bookings listing (filterBy 'both'); every other filter is applied client-side. */
export async function listUndeliveredReceiptBookings(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (authUser?.role !== "super_admin") {
      res.status(403).json({ error: "Super admin role required" });
      return;
    }

    const { dateFrom, dateTo } = req.query;
    if ((dateFrom !== undefined && !isValidDateFormat(dateFrom as string)) ||
        (dateTo !== undefined && !isValidDateFormat(dateTo as string))) {
      res.status(400).json({ error: "dateFrom/dateTo must be valid dates in YYYY-MM-DD format" });
      return;
    }
    if (dateFrom && dateTo && new Date(dateFrom as string) > new Date(dateTo as string)) {
      res.status(400).json({ error: "dateFrom cannot be after dateTo" });
      return;
    }

    const result = await getBookings({
      dateFrom: dateFrom as string | undefined,
      dateTo: dateTo as string | undefined,
      page: 1,
      limit: 20,
      filterBy: 'both',
      undeliveredReceiptsOnly: true,
    });
    res.json(result);
  } catch (error) {
    console.error("Error listing undelivered receipt bookings:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function dismissUndeliveredReceiptsHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (authUser?.role !== "super_admin") {
      res.status(403).json({ error: "Super admin role required" });
      return;
    }

    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === "string")) {
      res.status(400).json({ error: "ids must be a non-empty array of booking IDs" });
      return;
    }

    const dismissed = await dismissUndeliveredReceiptBookings(ids);
    res.json({ success: true, data: { dismissed } });
  } catch (error) {
    console.error("Error dismissing undelivered receipt bookings:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function listOverstayedBookings(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") {
      res.status(403).json({ error: "Admin or driver role required" });
      return;
    }

    const result = await getOverstayedBookings();
    res.json(result);
  } catch (error) {
    console.error("Error listing overstayed bookings:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function getBooking(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    if (!isValidUUID(id)) {
      res.status(400).json({ error: "Invalid booking ID format" });
      return;
    }

    const booking = await getBookingById(id);

    if (!booking) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    const authUser = req.authUser as AuthUser | undefined;
    const isRegularUser = authUser?.role === "user";

    if (isRegularUser) {
      if (!authUser?.email) {
        res.status(403).json({ error: "Email claim required for user access" });
        return;
      }
      if (booking.email?.toLowerCase() !== authUser.email.toLowerCase()) {
        res.status(403).json({ error: "Access denied" });
        return;
      }
    }

    res.json(booking);
  } catch (error) {
    console.error("Error getting booking:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function deleteBooking(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const { id } = req.params;

    if (!isValidUUID(id)) {
      res.status(400).json({ error: "Invalid booking ID format" });
      return;
    }

    const authUser = req.authUser as AuthUser | undefined;
    const isRegularUser = authUser?.role === "user";

    const booking = await getBookingById(id);
    if (!booking) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    if (isRegularUser) {
      if (!authUser?.email) {
        res.status(403).json({ error: "Email claim required for user access" });
        return;
      }
      if (booking.email?.toLowerCase() !== authUser.email.toLowerCase()) {
        res.status(403).json({ error: "Access denied" });
        return;
      }
    }

    if (booking.bookingStatusId !== 'bookingStatus_created') {
      res.status(400).json({ error: "Cannot delete booking. Only bookings with 'Created' status can be deleted." });
      return;
    }

    const result = await softDeleteBooking(id);

    if (!result) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error("Error deleting booking:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function createGuestBooking(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const {
      fullName,
      email,
      phone,
      phoneCodeId,
      licensePlate,
      vehicleBrandId,
      vehicleModelId,
      vehicleColorId,
      flightNumber,
      checkInDate,
      checkInTime,
      checkOutDate,
      checkOutTime,
      parkingTypeId,
      washService,
      dropOffOption,
    } = req.body;

    if (
      !fullName ||
      !phone ||
      !checkInDate ||
      !checkInTime ||
      !parkingTypeId ||
      !dropOffOption
    ) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    const checkOutOrderError = getCheckOutOrderError(checkInDate, checkInTime, checkOutDate, checkOutTime);
    if (checkOutOrderError) {
      res.status(400).json({ error: checkOutOrderError });
      return;
    }

    const dayOffError = await getBookingDayOffError(checkInDate, checkOutDate);
    if (dayOffError) {
      res.status(400).json({ error: dayOffError });
      return;
    }

    const availableAfterDays = await getAvailableAfterDays();
    const daysRequired = Math.max(1, availableAfterDays);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const minDate = new Date(today);
    minDate.setDate(minDate.getDate() + daysRequired);
    const minDateStr = minDate.toISOString().split('T')[0];
    if (checkInDate < minDateStr) {
      res.status(400).json({ error: `Bookings must be made at least ${daysRequired} day(s) in advance` });
      return;
    }

    const result = await createGuestBookingService({
      fullName,
      email,
      phone,
      phoneCodeId: phoneCodeId || null,
      licensePlate,
      vehicleBrandId: vehicleBrandId || null,
      vehicleModelId: vehicleModelId || null,
      vehicleColorId: vehicleColorId || null,
      flightNumber: flightNumber || null,
      checkInDate,
      checkInTime,
      checkOutDate: checkOutDate || null,
      checkOutTime: checkOutTime || null,
      parkingTypeId,
      washService: washService === true,
      dropOffOption: dropOffOption || null,
    });

    res.status(201).json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof VehicleValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error("Error creating guest booking:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function createBooking(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    
    const {
      fullName,
      email,
      phone,
      phoneCodeId,
      licensePlate,
      vehicleBrandId,
      vehicleModelId,
      vehicleColorId,
      flightNumber,
      checkInDate,
      checkInTime,
      checkOutDate,
      checkOutTime,
      parkingTypeId,
      washService,
      dropOffOption,
      userId: requestUserId,
      finalPrice: requestFinalPrice,
      deductedAmount: requestDeductedAmount,
      discountPercentage: requestDiscountPercentage,
    } = req.body;

    if (
      !fullName ||
      !phone ||
      !checkInDate ||
      !checkInTime ||
      !parkingTypeId ||
      !dropOffOption
    ) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    const checkOutOrderError = getCheckOutOrderError(checkInDate, checkInTime, checkOutDate, checkOutTime);
    if (checkOutOrderError) {
      res.status(400).json({ error: checkOutOrderError });
      return;
    }

    const dayOffError = await getBookingDayOffError(checkInDate, checkOutDate);
    if (dayOffError) {
      res.status(400).json({ error: dayOffError });
      return;
    }

    if (authUser?.role === "user") {
      const availableAfterDays = await getAvailableAfterDays();
      if (availableAfterDays > 0) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const minDate = new Date(today);
        minDate.setDate(minDate.getDate() + availableAfterDays);
        const minDateStr = minDate.toISOString().split('T')[0];
        if (checkInDate < minDateStr) {
          res.status(400).json({ error: `Bookings must be made at least ${availableAfterDays} day(s) in advance` });
          return;
        }
      }
    }

    const isAdmin = authUser?.role === "admin";
    
    let userId: string | null;
    if (isAdmin) {
      userId = requestUserId !== undefined ? requestUserId : null;
    } else {
      userId = authUser?.sub || null;
    }

    let discountPercentage: number | null = null;
    if (!isAdmin && userId) {
      try {
        discountPercentage = await getUserDiscount(userId);
      } catch (e) {}
    } else if (isAdmin && requestDiscountPercentage !== undefined && requestDiscountPercentage !== null) {
      discountPercentage = Number(requestDiscountPercentage);
    }

    const result = await createBookingService({
      fullName,
      email,
      phone,
      phoneCodeId: phoneCodeId || null,
      licensePlate,
      vehicleBrandId: vehicleBrandId || null,
      vehicleModelId: vehicleModelId || null,
      vehicleColorId: vehicleColorId || null,
      flightNumber: flightNumber || null,
      checkInDate,
      checkInTime,
      checkOutDate: checkOutDate || null,
      checkOutTime: checkOutTime || null,
      parkingTypeId,
      washService: washService === true,
      dropOffOption: dropOffOption || null,
      userId,
      ...(isAdmin && requestFinalPrice !== undefined && requestFinalPrice !== null
        ? { finalPrice: Number(requestFinalPrice) }
        : {}),
      ...(isAdmin && requestDeductedAmount !== undefined && requestDeductedAmount !== null
        ? { deductedAmount: Number(requestDeductedAmount) }
        : {}),
      discountPercentage: discountPercentage ?? undefined,
    });

    res.status(201).json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof VehicleValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error("Error creating booking:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function updateBooking(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    
    const { id } = req.params;

    if (!isValidUUID(id)) {
      res.status(400).json({ error: "Invalid booking ID format" });
      return;
    }

    const existingBooking = await getBookingById(id);
    if (!existingBooking) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    const isRegularUser = authUser?.role === 'user';
    const hasNoCheckOut = !existingBooking.dateTo;
    if (existingBooking.bookingStatusId !== 'bookingStatus_created' && !(isRegularUser && hasNoCheckOut)) {
      res.status(400).json({ error: "Cannot update booking. Only bookings with 'Created' status can be edited." });
      return;
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const existingCheckInDate = new Date(existingBooking.dateFrom);
    existingCheckInDate.setHours(0, 0, 0, 0);
    // Admins may edit (and set) past check-in dates; every other role is still blocked.
    if (authUser?.role !== "admin" && existingCheckInDate < today) {
      res.status(403).json({ message: "Cannot edit bookings with past check-in dates" });
      return;
    }

    const {
      fullName,
      email,
      phone,
      phoneCodeId,
      licensePlate,
      vehicleBrandId,
      vehicleModelId,
      vehicleColorId,
      flightNumber,
      checkInDate,
      checkInTime,
      checkOutDate,
      checkOutTime,
      parkingTypeId,
      washService,
      dropOffOption,
      userId: requestUserId,
      finalPrice,
      deductedAmount,
      discountPercentage,
    } = req.body;

    if (checkInDate && !isValidDateFormat(checkInDate)) {
      res.status(400).json({
        error: "checkInDate must be a valid date in YYYY-MM-DD format",
      });
      return;
    }

    if (checkOutDate && !isValidDateFormat(checkOutDate)) {
      res.status(400).json({
        error: "checkOutDate must be a valid date in YYYY-MM-DD format",
      });
      return;
    }

    // Same-day check-out is allowed as long as the check-out time is later than the check-in time.
    const checkOutOrderError = getCheckOutOrderError(checkInDate, checkInTime, checkOutDate, checkOutTime);
    if (checkOutOrderError) {
      res.status(400).json({ error: checkOutOrderError });
      return;
    }

    // A date the booking already has stays valid even if it has since been set as a day off.
    const dayOffError = await getBookingDayOffError(checkInDate, checkOutDate, existingBooking);
    if (dayOffError) {
      res.status(400).json({ error: dayOffError });
      return;
    }

    const isAdmin = authUser?.role === "admin";

    let userId: string | null | undefined;
    if (isAdmin && requestUserId !== undefined) {
      userId = requestUserId;
    }

    const result = await updateBookingService(id, {
      fullName,
      email,
      phone,
      phoneCodeId: phoneCodeId ?? undefined,
      licensePlate,
      vehicleBrandId,
      vehicleModelId,
      vehicleColorId,
      flightNumber,
      checkInDate,
      checkInTime,
      checkOutDate,
      checkOutTime,
      parkingTypeId,
      washService,
      dropOffOption,
      userId,
      finalPrice,
      deductedAmount: isAdmin && deductedAmount !== undefined && deductedAmount !== null
        ? Number(deductedAmount)
        : undefined,
      discountPercentage: isAdmin && discountPercentage !== undefined && discountPercentage !== null
        ? Number(discountPercentage)
        : undefined,
      isRegularUser,
    });

    if (!result) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof VehicleValidationError || error instanceof BookingValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error("Error updating booking:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function stageBookingUpdate(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const { id } = req.params;

    if (!isValidUUID(id)) {
      res.status(400).json({ error: "Invalid booking ID format" });
      return;
    }

    const {
      fullName,
      email,
      phone,
      phoneCodeId,
      licensePlate,
      vehicleBrandId,
      vehicleModelId,
      vehicleColorId,
      flightNumber,
      checkInDate,
      checkInTime,
      checkOutDate,
      checkOutTime,
      parkingTypeId,
      washService,
      dropOffOption,
      userId,
      finalPrice,
    } = req.body;

    const checkOutOrderError = getCheckOutOrderError(checkInDate, checkInTime, checkOutDate, checkOutTime);
    if (checkOutOrderError) {
      res.status(400).json({ error: checkOutOrderError });
      return;
    }

    // A date the booking already has stays valid even if it has since been set as a day off.
    if (checkInDate || checkOutDate) {
      const stored = await getBookingById(id);
      const dayOffError = await getBookingDayOffError(checkInDate, checkOutDate, stored ?? undefined);
      if (dayOffError) {
        res.status(400).json({ error: dayOffError });
        return;
      }
    }

    const authUser = req.authUser;
    const isAdmin = authUser?.role === 'admin' || authUser?.role === 'driver';
    const actingUserId = userId || authUser?.sub || null;

    let discountPercentage: number | null = null;
    if (!isAdmin && actingUserId) {
      try {
        discountPercentage = await getUserDiscount(actingUserId);
      } catch (e) {}
    }

    const result = await stageBookingUpdateService(id, {
      fullName,
      email,
      phone,
      phoneCodeId,
      licensePlate,
      vehicleBrandId,
      vehicleModelId,
      vehicleColorId,
      flightNumber,
      checkInDate,
      checkInTime,
      checkOutDate,
      checkOutTime,
      parkingTypeId,
      washService,
      dropOffOption,
      userId,
      finalPrice,
      discountPercentage,
    });

    res.json({ success: true, data: result });
  } catch (error: any) {
    if (error instanceof VehicleValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error("Error staging booking update:", error);
    res.status(500).json({ error: error.message || "Internal server error" });
  }
}

export async function checkParkPlaceAvailability(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const { parkPlace, excludeBookingId } = req.query as { parkPlace?: string; excludeBookingId?: string };
    if (!parkPlace || !excludeBookingId) {
      res.status(400).json({ error: 'parkPlace and excludeBookingId are required' });
      return;
    }
    const { checkParkPlaceAvailability: checkFn } = await import('../services/bookings.service');
    const result = await checkFn(parkPlace, excludeBookingId);
    res.json({ success: true, available: result.available, occupant: result.occupant });
  } catch (error) {
    console.error('Error checking park place availability:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function updateParkedBooking(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;

    const { id } = req.params;
    const { parkPlace, washService, flightNumber, checkOutDate, checkOutTime, finalPrice, deductedAmount, discountPercentage } = req.body;

    if (!isValidUUID(id)) {
      res.status(400).json({ error: "Invalid booking ID format" });
      return;
    }

    const existingBooking = await getBookingById(id);
    if (!existingBooking) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    if (!AT_FACILITY_STATUSES.includes(existingBooking.bookingStatusId ?? '')) {
      res.status(400).json({ error: "Only checked-in or parked bookings can be updated through this endpoint" });
      return;
    }

    const dayOffError = await getBookingDayOffError(null, checkOutDate, existingBooking);
    if (dayOffError) {
      res.status(400).json({ error: dayOffError });
      return;
    }

    const { updateParkedBooking: updateParkedBookingService } = await import("../services/bookings.service");
    const result = await updateParkedBookingService(id, { parkPlace, washService, flightNumber, checkOutDate, checkOutTime, finalPrice, deductedAmount, discountPercentage });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof BookingStateError) {
      res.status(409).json({ error: error.message });
      return;
    }
    console.error("Error updating parked booking:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function updateBookingNote(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") {
      res.status(403).json({ error: "Admin or driver role required" });
      return;
    }

    const { id } = req.params;
    if (!isValidUUID(id)) {
      res.status(400).json({ error: "Invalid booking ID format" });
      return;
    }

    const { parkingComments } = req.body;
    if (parkingComments !== null && parkingComments !== undefined && typeof parkingComments !== "string") {
      res.status(400).json({ error: "parkingComments must be a string or null" });
      return;
    }

    const trimmed = typeof parkingComments === "string" ? parkingComments.trim() : null;
    const result = await updateBookingNoteService(id, trimmed ? trimmed : null);
    if (!result) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    res.json({ success: true, data: result });
  } catch (error) {
    console.error("Error updating booking note:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function updateBookingStatus(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    
    if (authUser?.role === "user") {
      res.status(403).json({ message: "Regular users are not allowed to update booking status" });
      return;
    }

    const { id } = req.params;
    const { bookingStatusId, parkPlace, applyExtraFee, keepKeys, mileageKm, parkingComments, plateNo, carBrandId, carModelId, carColorId, adults, actorName, moveOccupantId } = req.body;

    if (!isValidUUID(id)) {
      res.status(400).json({ error: "Invalid booking ID format" });
      return;
    }

    // Parking only: the Parked booking staff confirmed was moved to the pick-up area, freeing parkPlace.
    if (moveOccupantId !== undefined && (bookingStatusId !== 'bookingStatus_parked' || typeof moveOccupantId !== 'string' || !isValidUUID(moveOccupantId))) {
      res.status(400).json({ error: "moveOccupantId is only valid when parking, as a booking ID" });
      return;
    }

    if (!bookingStatusId) {
      res.status(400).json({ error: "bookingStatusId is required" });
      return;
    }

    if (bookingStatusId === 'bookingStatus_parked' && !parkPlace) {
      res.status(400).json({ error: "parkPlace is required when changing status to Parked" });
      return;
    }

    const booking = await getBookingById(id);
    if (!booking) {
      res.status(404).json({ error: "Booking not found or invalid status" });
      return;
    }
    if (!isStatusTransitionAllowed(booking.bookingStatusId, bookingStatusId)) {
      res.status(400).json({ error: `A ${booking.bookingStatus || 'booking'} booking cannot be changed to this status` });
      return;
    }

    // Plate, brand and color are optional when booking, but every checked-in car must be identifiable:
    // each must come with the request or already be stored on the booking. The model stays optional.
    const isCheckIn = bookingStatusId === 'bookingStatus_checkedIn' && booking.bookingStatusId === 'bookingStatus_created';
    let vehicle: VehicleIds | undefined;
    if (isCheckIn) {
      const hasPlate = typeof plateNo === 'string' && plateNo.trim() !== '';
      if (!hasPlate && !booking.plateNo) {
        res.status(400).json({ error: "Plate number is required when checking in" });
        return;
      }
      const sent = carBrandId !== undefined || carModelId !== undefined || carColorId !== undefined;
      vehicle = await validateVehicleIds(
        {
          brandId: carBrandId !== undefined ? carBrandId : booking.carBrandId,
          modelId: carModelId !== undefined ? carModelId : booking.carModelId,
          colorId: carColorId !== undefined ? carColorId : booking.carColorId,
        },
        { brand: true, color: true },
      );
      if (!sent) vehicle = undefined; // nothing to change
    }

    const result = await updateBookingStatusService(id, bookingStatusId, parkPlace, applyExtraFee, {
      keepKeys,
      mileageKm,
      parkingComments,
      plateNo,
      ...(vehicle ?? {}),
      adults,
    }, actorName, moveOccupantId);

    if (!result) {
      res.status(404).json({ error: "Booking not found or invalid status" });
      return;
    }

    if (isCheckIn && authUser?.sub) {
      updateShiftActivity(authUser.sub);
    }

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof VehicleValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    if (error instanceof BookingStateError) {
      res.status(409).json({ error: error.message });
      return;
    }
    console.error("Error updating booking status:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

const isBlank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Check-in from the Check-In Details popup: the booking's latest details plus the check-in fields,
 * saved together (see checkInBooking). Body: { booking: same fields as PUT /bookings/:id,
 * checkIn: { mileageKm, keepKeys, parkingComments, adults }, actorName }.
 * Rules at check-in: admins and drivers, past check-in dates allowed for both; the customer's name
 * and linked account, the check-in date and time and the drop-off option never change; email and
 * phone can only be filled in when the booking has none.
 * The check-in payment is recorded afterwards, as before (POST /:id/checkin-payment).
 */
export async function checkInBookingHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") {
      res.status(403).json({ error: "Admin or driver role required" });
      return;
    }

    const { id } = req.params;
    if (!isValidUUID(id)) {
      res.status(400).json({ error: "Invalid booking ID format" });
      return;
    }

    const existing = await getBookingById(id);
    if (!existing) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    const b = (req.body?.booking ?? {}) as Record<string, any>;
    const c = (req.body?.checkIn ?? {}) as Record<string, any>;
    const actorName = typeof req.body?.actorName === "string" ? req.body.actorName : undefined;

    if (b.checkOutDate && !isValidDateFormat(b.checkOutDate)) {
      res.status(400).json({ error: "checkOutDate must be a valid date in YYYY-MM-DD format" });
      return;
    }
    // The check-in date, time and drop-off option don't change at check-in (the customer is here):
    // the check-out is checked against the stored check-in.
    const checkOutOrderError = getCheckOutOrderError(existing.dateFrom, existing.timeFrom, b.checkOutDate, b.checkOutTime);
    if (checkOutOrderError) {
      res.status(400).json({ error: checkOutOrderError });
      return;
    }

    const dayOffError = await getBookingDayOffError(null, b.checkOutDate, existing);
    if (dayOffError) {
      res.status(400).json({ error: dayOffError });
      return;
    }

    // The plate that will be stored must not be empty.
    const plate = b.licensePlate !== undefined ? b.licensePlate : existing.plateNo;
    if (isBlank(plate)) {
      res.status(400).json({ error: "Plate number is required when checking in" });
      return;
    }

    // Email / phone: only filled in when the booking has none (no customer search or linking).
    let email: string | undefined;
    if (isBlank(existing.email) && !isBlank(b.email)) {
      email = String(b.email).trim();
      if (!EMAIL_RE.test(email)) {
        res.status(400).json({ error: "Please enter a valid email address" });
        return;
      }
    }
    let phone: string | undefined;
    let phoneCodeId: string | null | undefined;
    if (isBlank(existing.mobile) && !isBlank(b.phone)) {
      phone = String(b.phone).trim();
      if (!/^[0-9]{6,15}$/.test(phone)) {
        res.status(400).json({ error: "Please enter a valid phone number (digits only)" });
        return;
      }
      phoneCodeId = b.phoneCodeId ?? undefined;
    }

    let mileageKm: number | undefined;
    if (!isBlank(c.mileageKm)) {
      mileageKm = Math.trunc(Number(c.mileageKm));
      if (isNaN(mileageKm) || mileageKm < 0) {
        res.status(400).json({ error: "Km must be a number of 0 or more" });
        return;
      }
    }
    let adults: number | undefined;
    if (!isBlank(c.adults)) {
      adults = Math.trunc(Number(c.adults));
      if (isNaN(adults) || adults < 1) {
        res.status(400).json({ error: "Adults is required (minimum 1)" });
        return;
      }
    }

    const isAdmin = authUser.role === "admin";
    const result = await checkInBookingService(
      id,
      {
        // Not fullName or userId: the customer and their account stay as they are.
        email,
        phone,
        phoneCodeId,
        licensePlate: b.licensePlate,
        vehicleBrandId: b.vehicleBrandId,
        vehicleModelId: b.vehicleModelId,
        vehicleColorId: b.vehicleColorId,
        flightNumber: b.flightNumber,
        // Not checkInDate, checkInTime or dropOffOption: they stay as booked.
        checkOutDate: b.checkOutDate,
        checkOutTime: b.checkOutTime,
        parkingTypeId: b.parkingTypeId,
        washService: b.washService,
        finalPrice: b.finalPrice,
        deductedAmount: isAdmin && !isBlank(b.deductedAmount) ? Number(b.deductedAmount) : undefined,
        discountPercentage: isAdmin && !isBlank(b.discountPercentage) ? Number(b.discountPercentage) : undefined,
      },
      {
        keepKeys: typeof c.keepKeys === "boolean" ? c.keepKeys : undefined,
        mileageKm,
        parkingComments: typeof c.parkingComments === "string" ? c.parkingComments : undefined,
        adults,
      },
      actorName,
    );

    if (!result) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    if (authUser.sub) {
      updateShiftActivity(authUser.sub);
    }

    res.json({ success: true, data: result });
  } catch (error) {
    if (error instanceof VehicleValidationError || error instanceof BookingValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    if (error instanceof BookingStateError) {
      res.status(409).json({ error: error.message });
      return;
    }
    console.error("Error checking in booking:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function getExtraFeeEstimate(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const result = await estimateExtraFeeService(id);
    if (!result) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }
    res.json({ data: result });
  } catch (error) {
    console.error("Error estimating extra fee:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function completeBookingHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;

    if (!authUser || authUser.role === "user") {
      res.status(403).json({ error: "Admin or driver role required" });
      return;
    }

    const { id } = req.params;
    const { amount, paymentMethod, isDiscount, sendEmail, applyExtraFee, notes, actorName } = req.body;

    if (amount === undefined || !paymentMethod) {
      res.status(400).json({ error: "amount and paymentMethod are required" });
      return;
    }

    if (isDiscount && authUser.role !== "admin") {
      res.status(403).json({ error: "Admin role required to apply a discount" });
      return;
    }

    const shiftId = authUser.sub ? await getOpenShiftId(authUser.sub) : null;

    const result = await completeBookingService(id, {
      amount: parseFloat(amount),
      paymentMethod,
      isDiscount: !!isDiscount,
      sendEmail: sendEmail === true,
      applyExtraFee: !!applyExtraFee,
      actorUserId: authUser.sub || '',
      actorName: actorName || authUser.email || '',
      notes,
      shiftId,
    });

    if (!result) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    if (authUser.sub) {
      updateShiftActivity(authUser.sub);
    }

    res.json({ success: true, data: result });
  } catch (error) {
    console.error("Error completing booking:", error);
    if (error instanceof Error && (error.message.startsWith("Amount must equal") || error.message.startsWith("Cannot calculate the price") || error.message.startsWith("Only parked bookings"))) {
      res.status(400).json({ error: error.message });
      return;
    }
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function getCheckinPaymentInfoHandler(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const result = await getCheckinPaymentInfoService(id);
    if (!result) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }
    res.json({ data: result });
  } catch (error) {
    console.error("Error fetching checkin payment info:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function recordCheckinPaymentHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;

    if (!authUser || authUser.role === "user") {
      res.status(403).json({ error: "Admin or driver role required" });
      return;
    }

    const { id } = req.params;
    const { amount, paymentMethod, isDiscount, sendEmail, notes, actorName } = req.body;

    if (amount === undefined || !paymentMethod) {
      res.status(400).json({ error: "amount and paymentMethod are required" });
      return;
    }

    if ((isDiscount || paymentMethod === 'complimentary') && authUser.role !== "admin") {
      res.status(403).json({ error: "Admin role required to apply a discount or complimentary check-in" });
      return;
    }

    const shiftId = authUser.sub ? await getOpenShiftId(authUser.sub) : null;

    const result = await recordCheckinPaymentService(id, {
      amount: parseFloat(amount),
      paymentMethod,
      isDiscount: !!isDiscount,
      sendEmail: sendEmail === true,
      actorUserId: authUser.sub || '',
      notes,
      shiftId,
    });

    if (!result) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    if (authUser.sub) {
      updateShiftActivity(authUser.sub);
    }

    res.json({ success: true, data: result });
  } catch (error) {
    console.error("Error recording checkin payment:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function generateCheckinReceiptHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") {
      res.status(403).json({ error: "Admin or driver role required" });
      return;
    }

    const { id } = req.params;
    const presignedUrl = await generateAndStoreCheckinReceiptService(id);

    if (!presignedUrl) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    res.json({ success: true, data: { presignedUrl } });
  } catch (error) {
    console.error("Error generating check-in receipt:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function generateCheckinPaymentZplHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const zpl = await generateCheckinPaymentZplForBooking(req.params.id);
    if (!zpl) { res.status(404).json({ error: "No check-in payment found for this booking" }); return; }
    res.set({ 'Content-Type': 'text/plain' });
    res.send(zpl);
  } catch (error) {
    console.error("Error generating check-in payment ZPL:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function generateCompletionPaymentZplHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const zpl = await generateCompletionPaymentZplForBooking(req.params.id);
    if (!zpl) { res.status(404).json({ error: "No completion payment found for this booking" }); return; }
    res.set({ 'Content-Type': 'text/plain' });
    res.send(zpl);
  } catch (error) {
    console.error("Error generating completion payment ZPL:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function generatePrepaidPaymentZplHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const zpl = await generatePrepaidPaymentZplForBooking(req.params.id);
    if (!zpl) { res.status(404).json({ error: "No pre-paid online payment found for this booking" }); return; }
    res.set({ 'Content-Type': 'text/plain' });
    res.send(zpl);
  } catch (error) {
    console.error("Error generating pre-paid payment ZPL:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function generateCheckinReceiptZplHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") {
      res.status(403).json({ error: "Admin or driver role required" });
      return;
    }

    const { id } = req.params;
    const zpl = await generateCheckinReceiptZplForBooking(id);

    if (!zpl) {
      res.status(404).json({ error: "Booking not found" });
      return;
    }

    res.set({ 'Content-Type': 'text/plain' });
    res.send(zpl);
  } catch (error) {
    console.error("Error generating check-in receipt ZPL:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function generateBookingTagZplHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const zpl = await generateBookingTagZplForBooking(req.params.id);
    if (!zpl) { res.status(404).json({ error: "Booking not found" }); return; }
    res.set({ 'Content-Type': 'text/plain' });
    res.send(zpl);
  } catch (error) {
    console.error("Error generating booking tag ZPL:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

/** Admin/driver can access any booking's receipt; a customer only their own.
 *  A customer opening one of the payment receipt PDFs counts as delivery (sets emailSent). */
async function canAccessBookingReceipt(bookingId: string, authUser: AuthUser | undefined): Promise<boolean> {
  if (!authUser) return false;
  if (authUser.role === "admin" || authUser.role === "driver") return true;
  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, select: { userId: true } });
  return !!booking && booking.userId === authUser.sub;
}

export async function getCheckinPaymentPdfHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!(await canAccessBookingReceipt(req.params.id, authUser))) {
      res.status(403).json({ error: "Not authorized to access this receipt" });
      return;
    }
    const pdfBuffer = await getCheckinPaymentPdf(req.params.id);
    if (!pdfBuffer) { res.status(404).json({ error: "No check-in payment found for this booking" }); return; }
    if (authUser?.role === "user") await markReceiptDelivered(req.params.id);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="checkin-payment-receipt.pdf"',
      "Content-Length": pdfBuffer.length,
    });
    res.send(pdfBuffer);
  } catch (error) {
    console.error("Error generating check-in payment PDF:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function getCompletionPaymentPdfHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!(await canAccessBookingReceipt(req.params.id, authUser))) {
      res.status(403).json({ error: "Not authorized to access this receipt" });
      return;
    }
    const pdfBuffer = await getCompletionPaymentPdf(req.params.id);
    if (!pdfBuffer) { res.status(404).json({ error: "No checkout payment found for this booking" }); return; }
    if (authUser?.role === "user") await markReceiptDelivered(req.params.id);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="checkout-payment-receipt.pdf"',
      "Content-Length": pdfBuffer.length,
    });
    res.send(pdfBuffer);
  } catch (error) {
    console.error("Error generating checkout payment PDF:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function getPrepaidPaymentPdfHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!(await canAccessBookingReceipt(req.params.id, authUser))) {
      res.status(403).json({ error: "Not authorized to access this receipt" });
      return;
    }
    const pdfBuffer = await getPrepaidPaymentPdf(req.params.id);
    if (!pdfBuffer) { res.status(404).json({ error: "No pre-paid online payment found for this booking" }); return; }
    if (authUser?.role === "user") await markReceiptDelivered(req.params.id);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="prepaid-receipt.pdf"',
      "Content-Length": pdfBuffer.length,
    });
    res.send(pdfBuffer);
  } catch (error) {
    console.error("Error generating pre-paid receipt PDF:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function getValidatedEmail(req: Request, res: Response): string | null {
  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
  if (!email || !EMAIL_REGEX.test(email)) {
    res.status(400).json({ error: "A valid email address is required" });
    return null;
  }
  return email;
}

export async function emailCheckinReceiptHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const email = getValidatedEmail(req, res);
    if (!email) return;
    const result = await emailCheckinReceiptForBooking(req.params.id, email);
    if (!result.success) { res.status(404).json({ error: result.error }); return; }
    res.json({ success: true });
  } catch (error) {
    console.error("Error emailing check-in receipt:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function emailCheckinPaymentHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const email = getValidatedEmail(req, res);
    if (!email) return;
    const result = await emailCheckinPaymentForBooking(req.params.id, email);
    if (!result.success) { res.status(404).json({ error: result.error }); return; }
    res.json({ success: true });
  } catch (error) {
    console.error("Error emailing check-in payment receipt:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function emailCompletionPaymentHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const email = getValidatedEmail(req, res);
    if (!email) return;
    const result = await emailCompletionPaymentForBooking(req.params.id, email);
    if (!result.success) { res.status(404).json({ error: result.error }); return; }
    res.json({ success: true });
  } catch (error) {
    console.error("Error emailing checkout payment receipt:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function emailPrepaidPaymentHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const email = getValidatedEmail(req, res);
    if (!email) return;
    const result = await emailPrepaidPaymentForBooking(req.params.id, email);
    if (!result.success) { res.status(404).json({ error: result.error }); return; }
    res.json({ success: true });
  } catch (error) {
    console.error("Error emailing pre-paid receipt:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function emailBookingTagHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const email = getValidatedEmail(req, res);
    if (!email) return;
    const result = await emailBookingTagForBooking(req.params.id, email);
    if (!result.success) { res.status(404).json({ error: result.error }); return; }
    res.json({ success: true });
  } catch (error) {
    console.error("Error emailing booking tag:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

/** Called by the frontend after the Zebra printer agent accepted a receipt print job — the
 *  backend only generates the ZPL, so it can't know on its own whether printing succeeded. */
export async function markReceiptPrintedHandler(req: Request, res: Response): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;
    if (!authUser || authUser.role === "user") { res.status(403).json({ error: "Admin or driver role required" }); return; }
    const { id } = req.params;
    if (!isValidUUID(id)) { res.status(400).json({ error: "Invalid booking ID format" }); return; }
    await markReceiptDelivered(id);
    res.json({ success: true });
  } catch (error) {
    console.error("Error marking receipt as printed:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}
