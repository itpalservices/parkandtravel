import { Request, Response } from "express";
import {
  getSettings,
  updateSettings,
  isGuestFormEnabled,
  getTimeFormat,
  getDaysOff,
  countActiveBookingsOnDaysOff,
  parseTimeFormat,
  ConfigurationSettings,
  PARKING_TYPE_IDS,
} from "../services/settings.service";
import { AuthUser } from "../middleware/auth.middleware";
import { normalizeDaysOff } from "../utils/daysOff.utils";

export async function getPublicSettingsHandler(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const [showGuestForm, timeFormat, daysOff] = await Promise.all([isGuestFormEnabled(), getTimeFormat(), getDaysOff()]);
    res.json({ showGuestForm, timeFormat, daysOff });
  } catch (error) {
    console.error("Error getting public settings:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export async function getSettingsHandler(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;

    // Read-only access: drivers need mandatoryCheckInPayment/mandatoryPayment for the
    // check-in flow (see bookings-list/booking-form components). Only updateSettingsHandler
    // (below) remains admin-only.
    if (authUser?.role !== "admin" && authUser?.role !== "driver") {
      res.status(403).json({ error: "Admin or driver access required" });
      return;
    }

    const settings = await getSettings();
    res.json(settings);
  } catch (error) {
    console.error("Error getting settings:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

function isValidNonNegativeInteger(value: any): boolean {
  if (value === null || value === undefined) return true;
  const num = Number(value);
  return Number.isInteger(num) && num >= 0;
}

function isValidNonNegativeNumber(value: any): boolean {
  if (value === null || value === undefined) return true;
  const num = Number(value);
  return !isNaN(num) && num >= 0;
}

export async function updateSettingsHandler(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const authUser = req.authUser as AuthUser | undefined;

    if (authUser?.role !== "admin") {
      res.status(403).json({ error: "Admin access required" });
      return;
    }

    const data: Partial<ConfigurationSettings> = req.body;

    const availableUncovered = data.availableUncovered;
    const availableCovered = data.availableCovered;

    if (
      (availableUncovered === null || availableUncovered === undefined) &&
      (availableCovered === null || availableCovered === undefined)
    ) {
      res.status(400).json({
        error:
          "At least one of available uncovered or available covered must be provided",
      });
      return;
    }

    if (!isValidNonNegativeInteger(availableUncovered)) {
      res.status(400).json({
        error: "Available uncovered spaces must be a non-negative integer",
      });
      return;
    }

    if (!isValidNonNegativeInteger(availableCovered)) {
      res.status(400).json({
        error: "Available covered spaces must be a non-negative integer",
      });
      return;
    }

    if (!isValidNonNegativeNumber(data.priceUncovered)) {
      res.status(400).json({
        error: "Price uncovered must be a non-negative number",
      });
      return;
    }

    if (!isValidNonNegativeNumber(data.priceCovered)) {
      res.status(400).json({
        error: "Price covered must be a non-negative number",
      });
      return;
    }

    if (!isValidNonNegativeNumber(data.priceWash)) {
      res.status(400).json({
        error: "Price wash must be a non-negative number",
      });
      return;
    }

    if (data.daysOff !== undefined && !Array.isArray(data.daysOff)) {
      res.status(400).json({ error: "Days off must be a list" });
      return;
    }

    if (
      data.defaultParkingType !== undefined &&
      !PARKING_TYPE_IDS.includes(data.defaultParkingType as any)
    ) {
      res.status(400).json({
        error: "Default parking type must be one of: " + PARKING_TYPE_IDS.join(", "),
      });
      return;
    }

    const validatedData: Partial<ConfigurationSettings> = {
      availableUncovered: availableUncovered !== null && availableUncovered !== undefined
        ? Math.floor(Number(availableUncovered))
        : null,
      availableCovered: availableCovered !== null && availableCovered !== undefined
        ? Math.floor(Number(availableCovered))
        : null,
      priceUncovered: null,
      priceCovered: null,
      priceWash: data.priceWash !== null && data.priceWash !== undefined
        ? Number(data.priceWash)
        : null,
      dayEnd: data.dayEnd !== null && data.dayEnd !== undefined
        ? Math.floor(Number(data.dayEnd))
        : null,
      deliveryFee: data.deliveryFee !== null && data.deliveryFee !== undefined
        ? Number(data.deliveryFee)
        : null,
      tax: data.tax !== null && data.tax !== undefined
        ? Number(data.tax)
        : null,
      emailDescription: data.emailDescription !== null && data.emailDescription !== undefined
        ? String(data.emailDescription)
        : null,
      priceIncrementsCovered: undefined,
      priceIncrementsUncovered: undefined,
      mandatoryPayment: data.mandatoryPayment,
      mandatoryCheckInPayment: data.mandatoryCheckInPayment,
      airportDelivery: data.airportDelivery !== undefined ? Boolean(data.airportDelivery) : true,
      availableAfter: data.availableAfter !== null && data.availableAfter !== undefined
        ? Math.max(0, Math.floor(Number(data.availableAfter)))
        : 0,
      returnDetailsDefault: data.returnDetailsDefault !== undefined ? Boolean(data.returnDetailsDefault) : false,
      defaultParkingType: data.defaultParkingType,
      showGuestForm: data.showGuestForm !== undefined ? Boolean(data.showGuestForm) : true,
      // Left unchanged when not sent.
      timeFormat: data.timeFormat !== undefined ? parseTimeFormat(data.timeFormat) : undefined,
      // Left unchanged when not sent.
      daysOff: data.daysOff !== undefined ? normalizeDaysOff(data.daysOff) : undefined,
    };

    if (validatedData.availableUncovered && validatedData.availableUncovered > 0) {
      validatedData.priceUncovered = data.priceUncovered !== null && data.priceUncovered !== undefined
        ? Number(data.priceUncovered)
        : null;
      if (data.priceIncrementsUncovered !== undefined) {
        validatedData.priceIncrementsUncovered = Array.isArray(data.priceIncrementsUncovered)
          ? data.priceIncrementsUncovered.map(Number)
          : null;
      }
    }

    if (validatedData.availableCovered && validatedData.availableCovered > 0) {
      validatedData.priceCovered = data.priceCovered !== null && data.priceCovered !== undefined
        ? Number(data.priceCovered)
        : null;
      if (data.priceIncrementsCovered !== undefined) {
        validatedData.priceIncrementsCovered = Array.isArray(data.priceIncrementsCovered)
          ? data.priceIncrementsCovered.map(Number)
          : null;
      }
    }

    // Days off added by this save: existing active bookings on them stay valid, but the admin is told.
    const previousDaysOff = validatedData.daysOff !== undefined ? await getDaysOff() : [];
    const settings = await updateSettings(validatedData);
    const previousDates = new Set(previousDaysOff.map((d) => d.date));
    const addedDaysOff = validatedData.daysOff !== undefined
      ? settings.daysOff.filter((d) => !previousDates.has(d.date))
      : [];
    const daysOffConflicts = await countActiveBookingsOnDaysOff(addedDaysOff);
    res.json({ ...settings, daysOffConflicts });
  } catch (error) {
    console.error("Error updating settings:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}
