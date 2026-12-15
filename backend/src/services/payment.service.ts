import { prisma } from '../lib/prisma';
import { normalizePlate } from '../lib/plate';
import { getVehicleNames, resolveLegacyVehicleText, validateVehicleIds, VehicleIds } from './vehicles.service';
import {
  createWalleeTransaction,
  buildPaymentPageUrl,
  getWalleeTransactionById,
  searchWalleeTransactionsByMerchantRef,
} from './wallee.service';
import { sendBookingConfirmationEmail } from './email.service';
import { createReceipt, ReceiptLineInput } from './receipt.service';
import { generateReceiptPdf } from './pdf.service';
import { uploadPdfToS3 } from './upload.service';
import { derivePickUpOption, formatBookingReference, markReceiptDelivered, getCheckOutOrderError } from './bookings.service';
import {
  getPriceSettings,
  calculateDays,
  calculatePriceBreakdown,
  applyDiscountPercentage,
  receiptPaidTotal,
  PriceSettings,
} from './pricing.service';

const WALLEE_SUCCESS_STATES = ['AUTHORIZED', 'FULFILL', 'COMPLETED'];
const WALLEE_FAILED_STATES = ['FAILED', 'VOIDED', 'DECLINE', 'DECLINED'];

function getAppDomain(): string {
  if (process.env.PARK_AND_FLY_DOMAIN) {
    return process.env.PARK_AND_FLY_DOMAIN;
  }
  if (process.env.PARK_AND_FLY_DOMAIN) {
    return `https://${process.env.PARK_AND_FLY_DOMAIN}`;
  }
  return 'http://localhost:4200';
}

async function getEmailDescription(): Promise<string | null> {
  const result = await prisma.$queryRawUnsafe<{ value: string | null }[]>(
    `SELECT value FROM configuration_settings WHERE id = $1`,
    'configurationSetting_emailDescription'
  );
  return result[0]?.value ?? null;
}

function parseTimeToDate(t: string): Date {
  const [h, min] = t.split(':').map(Number);
  return new Date(Date.UTC(1970, 0, 1, h, min, 0));
}

function parseName(fullName: string): { name: string; surname: string } {
  const parts = fullName.trim().split(/\s+/);
  const surname = parts.length > 1 ? parts.pop()! : parts[0];
  const name = parts.join(' ') || surname;
  return { name, surname };
}

interface GuestFormData {
  fullName: string;
  email: string;
  phone: string;
  phoneCodeId?: string | null;
  licensePlate: string;
  /** Vehicle list ids. Pending rows saved before the vehicle lists existed have the old text
   *  fields (vehicleBrand / vehicleModel / vehicleColor) instead: see vehicleIdsFromForm. */
  vehicleBrandId?: string | null;
  vehicleModelId?: string | null;
  vehicleColorId?: string | null;
  vehicleBrand?: string | null;
  vehicleModel?: string | null;
  vehicleColor?: string | null;
  flightNumber?: string | null;
  checkInDate: string;
  checkInTime: string;
  checkOutDate?: string | null;
  checkOutTime?: string | null;
  parkingTypeId: string;
  washService?: boolean;
  dropOffOption?: string | null;
}

interface AuthPendingFormData {
  fullName: string;
  email: string;
  phone: string;
  phoneCodeId?: string | null;
  licensePlate: string;
  /** Vehicle list ids. Pending rows saved before the vehicle lists existed have the old text
   *  fields (vehicleBrand / vehicleModel / vehicleColor) instead: see vehicleIdsFromForm. */
  vehicleBrandId?: string | null;
  vehicleModelId?: string | null;
  vehicleColorId?: string | null;
  vehicleBrand?: string | null;
  vehicleModel?: string | null;
  vehicleColor?: string | null;
  flightNumber?: string | null;
  checkInDate: string;
  checkInTime: string;
  checkOutDate?: string | null;
  checkOutTime?: string | null;
  parkingTypeId: string;
  washService?: boolean;
  dropOffOption?: string | null;
  userId?: string | null;
  finalPrice: number;
  discountPercentage?: number | null;
}

type VehicleFormFields = Pick<
  GuestFormData,
  'vehicleBrandId' | 'vehicleModelId' | 'vehicleColorId' | 'vehicleBrand' | 'vehicleModel' | 'vehicleColor'
>;

function hasVehicleIdFields(formData: VehicleFormFields): boolean {
  return formData.vehicleBrandId !== undefined || formData.vehicleModelId !== undefined || formData.vehicleColorId !== undefined;
}

/**
 * Vehicle ids to store for a paid pending booking. The ids were validated when the payment started;
 * if a list entry has disappeared since, it is dropped rather than failing a booking that is already
 * paid. Old pending rows with text values are matched by exact name.
 */
async function vehicleIdsFromForm(formData: VehicleFormFields): Promise<VehicleIds> {
  if (hasVehicleIdFields(formData)) {
    try {
      return await validateVehicleIds({
        brandId: formData.vehicleBrandId,
        modelId: formData.vehicleModelId,
        colorId: formData.vehicleColorId,
      });
    } catch (err) {
      console.error('Pending booking has invalid vehicle ids; storing the booking without them:', err);
      return { carBrandId: null, carModelId: null, carColorId: null };
    }
  }
  return resolveLegacyVehicleText(formData.vehicleBrand, formData.vehicleModel, formData.vehicleColor);
}

/** Checks the vehicle ids before the customer is sent to pay (throws VehicleValidationError). */
async function validateFormVehicle(formData: VehicleFormFields): Promise<VehicleIds> {
  return validateVehicleIds({
    brandId: formData.vehicleBrandId,
    modelId: formData.vehicleModelId,
    colorId: formData.vehicleColorId,
  });
}

/** Guest forms send bare dates ("2026-11-27"); pin them to midday UTC like every other booking. */
function toBookingDate(dateStr: string): Date {
  return new Date(dateStr.slice(0, 10) + 'T12:00:00Z');
}

/** Server-side price for a new booking (before any customer discount). Null when it can't be priced yet. */
function calculateFinalPrice(
  formData: Pick<GuestFormData, 'checkInDate' | 'checkOutDate' | 'parkingTypeId' | 'washService' | 'dropOffOption'>,
  priceSettings: PriceSettings,
): number | null {
  if (!formData.checkOutDate) return null;
  const breakdown = calculatePriceBreakdown(
    {
      dateFrom: toBookingDate(formData.checkInDate),
      dateTo: toBookingDate(formData.checkOutDate),
      parkingTypeId: formData.parkingTypeId,
      washService: formData.washService,
      dropOffOption: formData.dropOffOption,
    },
    priceSettings,
  );
  return breakdown ? breakdown.subtotal : null;
}

interface BookingPricingState {
  dateFrom: Date;
  dateTo: Date | null;
  parkingTypeId: string | null;
  washService: boolean;
  dropOffOption: string | null;
}

function parkingAmount(state: BookingPricingState, ps: PriceSettings): number {
  return calculatePriceBreakdown(state, ps)?.parking ?? 0;
}

export function buildLinesForNewBooking(state: BookingPricingState, ps: PriceSettings): ReceiptLineInput[] {
  const lines: ReceiptLineInput[] = [];
  const breakdown = calculatePriceBreakdown(state, ps);
  if (!breakdown) return lines;

  if (breakdown.parking > 0) {
    lines.push({
      lineType: 'GUARDING',
      description: `Parking for ${breakdown.days} day${breakdown.days !== 1 ? 's' : ''}`,
      amount: breakdown.parking,
    });
  }
  if (breakdown.wash > 0) {
    lines.push({ lineType: 'WASHING', description: 'Car wash service', amount: breakdown.wash });
  }
  if (breakdown.delivery > 0) {
    lines.push({ lineType: 'DELIVERY', description: 'Airport delivery', amount: breakdown.delivery });
  }
  return lines;
}

function buildLinesForBookingUpdate(
  oldState: BookingPricingState,
  newState: BookingPricingState,
  ps: PriceSettings,
  alreadyChargedTypes: Set<string>,
): ReceiptLineInput[] {
  const lines: ReceiptLineInput[] = [];

  const guardingDiff = parseFloat((parkingAmount(newState, ps) - parkingAmount(oldState, ps)).toFixed(2));
  if (guardingDiff > 0 && newState.dateTo) {
    const days = calculateDays(newState.dateFrom, newState.dateTo);
    lines.push({
      lineType: 'GUARDING',
      description: `Additional parking (${days} day${days !== 1 ? 's' : ''} total)`,
      amount: guardingDiff,
    });
  }

  const newBreakdown = calculatePriceBreakdown(newState, ps);
  if (!alreadyChargedTypes.has('WASHING') && newBreakdown && newBreakdown.wash > 0) {
    lines.push({ lineType: 'WASHING', description: 'Car wash service', amount: newBreakdown.wash });
  }
  if (!alreadyChargedTypes.has('DELIVERY') && newBreakdown && newBreakdown.delivery > 0) {
    lines.push({ lineType: 'DELIVERY', description: 'Airport delivery', amount: newBreakdown.delivery });
  }

  return lines;
}

/** Safety net: a receipt must state exactly what the payment provider charged. Never blocks —
 *  the customer has already paid — but leaves a loud trace so it can be repaired. */
function checkReceiptMatchesCharge(
  receipt: { receiptNumber: string; totalAmount: number; discount: number | null } | null,
  chargedAmount: number | null | undefined,
  context: string,
): void {
  if (!receipt || chargedAmount === null || chargedAmount === undefined) return;
  const paid = receiptPaidTotal(receipt.totalAmount, receipt.discount);
  if (Math.abs(paid - chargedAmount) > 0.01) {
    console.error(
      `RECEIPT MISMATCH (${context}): receipt ${receipt.receiptNumber} shows €${paid.toFixed(2)} ` +
      `but €${Number(chargedAmount).toFixed(2)} was charged`,
    );
  }
}

async function createBookingFromPending(
  pending: { id: string; wlTransactionId: bigint | null; formData: any },
  wlTransactionId: number
): Promise<string> {
  const formData = pending.formData as GuestFormData & { processedBookingId?: string; chargedAmount?: number };

  if (formData.processedBookingId) {
    return formData.processedBookingId;
  }

  const { name, surname } = parseName(formData.fullName);
  const vehicle = await vehicleIdsFromForm(formData);
  const checkInDate = new Date(formData.checkInDate);
  const checkOutDate = formData.checkOutDate ? new Date(formData.checkOutDate) : null;
  const checkInTime = formData.checkInTime ? parseTimeToDate(formData.checkInTime) : null;
  const checkOutTime = formData.checkOutTime ? parseTimeToDate(formData.checkOutTime) : null;

  const priceSettings = await getPriceSettings();
  // The amount the payment was actually created with (stored at initiate time). Older pending
  // rows don't have it, so fall back to recalculating.
  const finalPrice = typeof formData.chargedAmount === 'number'
    ? formData.chargedAmount
    : calculateFinalPrice(formData, priceSettings);

  const booking = await prisma.booking.create({
    data: {
      name,
      surname,
      email: formData.email,
      mobile: formData.phone,
      phoneCodeId: formData.phoneCodeId || null,
      plateNo: normalizePlate(formData.licensePlate),
      ...vehicle,
      returnFlight: formData.flightNumber || null,
      dateFrom: checkInDate,
      timeFrom: checkInTime,
      dateTo: checkOutDate,
      timeTo: checkOutTime,
      parkingTypeId: formData.parkingTypeId,
      washService: formData.washService || false,
      finalPrice: finalPrice,
      dropOffOption: formData.dropOffOption || null,
      pickUpOption: derivePickUpOption(formData.dropOffOption),
      deleteflag: 0,
    },
  });

  const bookingReference = formatBookingReference(booking.bookingSeq, booking.dateFrom);
  await prisma.booking.update({
    where: { id: booking.id },
    data: { bookingReference },
  });

  let pdfBuffer: Buffer | undefined;

  if (finalPrice !== null) {
    await prisma.walleeTransaction.create({
      data: {
        id: BigInt(wlTransactionId),
        amount: finalPrice,
        bookingId: booking.id,
      },
    }).catch((err) => console.error('Failed to record wallee_transaction for pending booking:', err));

    const receiptLines = buildLinesForNewBooking(
      {
        dateFrom: checkInDate,
        dateTo: checkOutDate,
        parkingTypeId: formData.parkingTypeId,
        washService: formData.washService || false,
        dropOffOption: formData.dropOffOption || null,
      },
      priceSettings,
    );

    const receipt = await createReceipt({ bookingId: booking.id, transactionId: wlTransactionId, lines: receiptLines })
      .catch((err) => { console.error('Failed to create receipt for pending booking:', err); return null; });
    checkReceiptMatchesCharge(receipt, finalPrice, `guest booking ${booking.id}`);

    if (receipt) {
      try {
        pdfBuffer = await generateReceiptPdf({
          receiptNumber: receipt.receiptNumber,
          receiptDate: receipt.createdAt,
          bookingReference,
          customerName: `${name} ${surname}`.trim(),
          totalAmount: receipt.totalAmount,
          discount: receipt.discount,
          lines: receipt.lines,
        });
        const s3Key = await uploadPdfToS3(booking.id, pdfBuffer, receipt.receiptNumber);
        await prisma.receiptHeader.update({ where: { id: receipt.id }, data: { pdfKey: s3Key } });
      } catch (err) {
        console.error('Failed to generate/upload receipt PDF for pending booking:', err);
        pdfBuffer = undefined;
      }
    }
  }

  const updatedFormData = { ...formData, processedBookingId: booking.id };
  await prisma.pendingBooking.update({
    where: { id: pending.id },
    data: { formData: updatedFormData },
  });

  const parkingType = await prisma.parkingType.findUnique({
    where: { id: formData.parkingTypeId },
    select: { name: true },
  });

  if (formData.email) {
    const emailDescription = await getEmailDescription();
    const vehicleNames = await getVehicleNames(vehicle);
    sendBookingConfirmationEmail({
      email: formData.email,
      fullName: formData.fullName,
      checkInDate: formData.checkInDate,
      checkInTime: formData.checkInTime,
      checkOutDate: formData.checkOutDate || undefined,
      checkOutTime: formData.checkOutTime || undefined,
      licensePlate: formData.licensePlate,
      vehicleBrand: vehicleNames.brand ?? undefined,
      vehicleModel: vehicleNames.model ?? undefined,
      vehicleColor: vehicleNames.color ?? undefined,
      parkingType: parkingType?.name || formData.parkingTypeId,
      washService: formData.washService || false,
      flightNumber: formData.flightNumber || undefined,
      dropOffOption: formData.dropOffOption || undefined,
      pickUpOption: derivePickUpOption(formData.dropOffOption) || undefined,
      finalPrice,
      emailDescription,
      paymentStatus: 'paid',
      receiptPdfBuffer: pdfBuffer,
    }).then(async (result) => {
      if (result.success && pdfBuffer) await markReceiptDelivered(booking.id);
    }).catch((err) => console.error('Failed to send payment confirmation email:', err));
  }

  return booking.id;
}

async function createBookingFromAuthPending(
  pending: { id: string; wlTransactionId: bigint | null; formData: any },
  wlTransactionId: number
): Promise<string> {
  const formData = pending.formData as AuthPendingFormData & { processedBookingId?: string };

  if (formData.processedBookingId) {
    return formData.processedBookingId;
  }

  const { name, surname } = parseName(formData.fullName);
  const vehicle = await vehicleIdsFromForm(formData);
  const checkInDate = new Date(formData.checkInDate + 'T12:00:00Z');
  const checkOutDate = formData.checkOutDate ? new Date(formData.checkOutDate + 'T12:00:00Z') : null;
  const checkInTime = formData.checkInTime ? parseTimeToDate(formData.checkInTime) : null;
  const checkOutTime = formData.checkOutTime ? parseTimeToDate(formData.checkOutTime) : null;
  const finalPrice = formData.finalPrice;

  const booking = await prisma.booking.create({
    data: {
      userId: formData.userId || null,
      name,
      surname,
      email: formData.email,
      mobile: formData.phone,
      phoneCodeId: formData.phoneCodeId || null,
      plateNo: normalizePlate(formData.licensePlate),
      ...vehicle,
      returnFlight: formData.flightNumber || null,
      dateFrom: checkInDate,
      timeFrom: checkInTime,
      dateTo: checkOutDate,
      timeTo: checkOutTime,
      parkingTypeId: formData.parkingTypeId,
      washService: formData.washService || false,
      finalPrice,
      discountPercentage: formData.discountPercentage ?? null,
      dropOffOption: formData.dropOffOption || null,
      pickUpOption: derivePickUpOption(formData.dropOffOption),
      deleteflag: 0,
    },
  });

  const authBookingReference = formatBookingReference(booking.bookingSeq, booking.dateFrom);
  await prisma.booking.update({
    where: { id: booking.id },
    data: { bookingReference: authBookingReference },
  });

  await prisma.walleeTransaction.create({
    data: {
      id: BigInt(wlTransactionId),
      amount: finalPrice,
      bookingId: booking.id,
    },
  }).catch((err) => console.error('Failed to record wallee_transaction for auth_pending booking:', err));

  const authPriceSettings = await getPriceSettings();
  const authReceiptLines = buildLinesForNewBooking(
    {
      dateFrom: checkInDate,
      dateTo: checkOutDate,
      parkingTypeId: formData.parkingTypeId,
      washService: formData.washService || false,
      dropOffOption: formData.dropOffOption || null,
    },
    authPriceSettings,
  );

  let authPdfBuffer: Buffer | undefined;
  const authReceipt = await createReceipt({ bookingId: booking.id, transactionId: wlTransactionId, lines: authReceiptLines, discountPercentage: formData.discountPercentage ?? null })
    .catch((err) => { console.error('Failed to create receipt for auth_pending booking:', err); return null; });
  checkReceiptMatchesCharge(authReceipt, finalPrice, `auth booking ${booking.id}`);

  if (authReceipt) {
    try {
      authPdfBuffer = await generateReceiptPdf({
        receiptNumber: authReceipt.receiptNumber,
        receiptDate: authReceipt.createdAt,
        bookingReference: authBookingReference,
        customerName: `${name} ${surname}`.trim(),
        totalAmount: authReceipt.totalAmount,
        discount: authReceipt.discount,
        lines: authReceipt.lines,
      });
      const s3Key = await uploadPdfToS3(booking.id, authPdfBuffer, authReceipt.receiptNumber);
      await prisma.receiptHeader.update({ where: { id: authReceipt.id }, data: { pdfKey: s3Key } });
    } catch (err) {
      console.error('Failed to generate/upload receipt PDF for auth_pending booking:', err);
      authPdfBuffer = undefined;
    }
  }

  const updatedFormData = { ...formData, processedBookingId: booking.id };
  await prisma.pendingBooking.update({
    where: { id: pending.id },
    data: { formData: updatedFormData },
  });

  const parkingType = await prisma.parkingType.findUnique({
    where: { id: formData.parkingTypeId },
    select: { name: true },
  });

  if (formData.email) {
    const emailDescription = await getEmailDescription();
    const vehicleNames = await getVehicleNames(vehicle);
    sendBookingConfirmationEmail({
      email: formData.email,
      fullName: formData.fullName,
      checkInDate: formData.checkInDate,
      checkInTime: formData.checkInTime,
      checkOutDate: formData.checkOutDate || undefined,
      checkOutTime: formData.checkOutTime || undefined,
      licensePlate: formData.licensePlate,
      vehicleBrand: vehicleNames.brand ?? undefined,
      vehicleModel: vehicleNames.model ?? undefined,
      vehicleColor: vehicleNames.color ?? undefined,
      parkingType: parkingType?.name || formData.parkingTypeId,
      washService: formData.washService || false,
      flightNumber: formData.flightNumber || undefined,
      dropOffOption: formData.dropOffOption || undefined,
      pickUpOption: derivePickUpOption(formData.dropOffOption) || undefined,
      finalPrice,
      emailDescription,
      paymentStatus: 'paid',
      receiptPdfBuffer: authPdfBuffer,
    }).then(async (result) => {
      if (result.success && authPdfBuffer) await markReceiptDelivered(booking.id);
    }).catch((err) => console.error('Failed to send auth_pending booking confirmation email:', err));
  }

  return booking.id;
}

export async function initiatePaymentForPending(formData: GuestFormData): Promise<{ paymentUrl: string }> {
  const checkOutOrderError = getCheckOutOrderError(formData.checkInDate, formData.checkInTime, formData.checkOutDate, formData.checkOutTime);
  if (checkOutOrderError) throw new Error(checkOutOrderError);

  const priceSettings = await getPriceSettings();
  const vehicle = await validateFormVehicle(formData);
  const finalPrice = calculateFinalPrice(formData, priceSettings);

  if (finalPrice === null) {
    throw new Error('Cannot process payment without return date and calculated price. Please fill in the return details.');
  }

  const pending = await prisma.pendingBooking.create({
    data: {
      // chargedAmount: what the payment is created with, so the booking and receipt use it too.
      formData: { ...formData, chargedAmount: finalPrice } as any,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });

  const domain = getAppDomain();
  const merchantReference = `pending_${pending.id}`;

  const transactionId = await createWalleeTransaction({
    merchantReference,
    amount: finalPrice,
    currency: 'EUR',
    customerEmail: formData.email,
    fullName: formData.fullName,
    description: 'Parking Reservation - Park & Travel',
    successUrl: `${domain}/payment/success?ref=${merchantReference}`,
    failedUrl: `${domain}/payment/failed?ref=${merchantReference}`,
    plateNo: normalizePlate(formData.licensePlate) ?? undefined,
    carBrand: (await getVehicleNames(vehicle)).brand ?? undefined,
  });

  await prisma.pendingBooking.update({
    where: { id: pending.id },
    data: { wlTransactionId: BigInt(transactionId) },
  });

  const paymentUrl = await buildPaymentPageUrl(transactionId);
  return { paymentUrl };
}

export async function initiatePaymentForAuthPending(formData: AuthPendingFormData, userId: string): Promise<{ paymentUrl: string }> {
  const checkOutOrderError = getCheckOutOrderError(formData.checkInDate, formData.checkInTime, formData.checkOutDate, formData.checkOutTime);
  if (checkOutOrderError) throw new Error(checkOutOrderError);

  // Price on the server (the caller has already set discountPercentage from the user's profile)
  // instead of charging whatever amount the browser sent.
  const priceSettings = await getPriceSettings();
  const vehicle = await validateFormVehicle(formData);
  const subtotal = calculateFinalPrice(formData, priceSettings);
  const finalPrice = subtotal !== null ? applyDiscountPercentage(subtotal, formData.discountPercentage) : null;
  if (!finalPrice || finalPrice <= 0) {
    throw new Error('Cannot process payment without a calculated price.');
  }
  if (typeof formData.finalPrice === 'number' && Math.abs(formData.finalPrice - finalPrice) > 0.01) {
    console.warn(
      `initiatePaymentForAuthPending: form price €${formData.finalPrice} differs from server price €${finalPrice}; charging server price`,
    );
  }

  const dataWithUser = { ...formData, finalPrice, userId };

  const pending = await prisma.pendingBooking.create({
    data: {
      formData: dataWithUser as any,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });

  const domain = getAppDomain();
  const merchantReference = `auth_pending_${pending.id}`;

  const transactionId = await createWalleeTransaction({
    merchantReference,
    amount: finalPrice,
    currency: 'EUR',
    customerEmail: formData.email || undefined,
    fullName: formData.fullName,
    description: 'Parking Reservation - Park & Travel',
    successUrl: `${domain}/payment/success?ref=${merchantReference}&source=auth_pending`,
    failedUrl: `${domain}/payment/failed?ref=${merchantReference}&source=auth_pending`,
    plateNo: normalizePlate(formData.licensePlate) ?? undefined,
    carBrand: (await getVehicleNames(vehicle)).brand ?? undefined,
  });

  await prisma.pendingBooking.update({
    where: { id: pending.id },
    data: { wlTransactionId: BigInt(transactionId) },
  });

  const paymentUrl = await buildPaymentPageUrl(transactionId);
  return { paymentUrl };
}

export async function initiatePaymentForBooking(bookingId: string, source?: string, customAmount?: number): Promise<{ paymentUrl: string }> {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw new Error('Booking not found');
  if (booking.deleteflag !== 0) throw new Error('Booking not found');

  const finalPrice = booking.finalPrice ? Number(booking.finalPrice) : null;
  if (finalPrice === null && customAmount === undefined) {
    throw new Error('Cannot process payment: no price calculated for this booking.');
  }

  const amount = customAmount !== undefined ? customAmount : finalPrice!;

  const domain = getAppDomain();
  const merchantReference = `booking_${bookingId}`;

  const transactionId = await createWalleeTransaction({
    merchantReference,
    amount,
    currency: 'EUR',
    customerEmail: booking.email || undefined,
    fullName: `${booking.name} ${booking.surname}`.trim(),
    description: 'Parking Reservation - Park & Travel',
    successUrl: `${domain}/payment/success?ref=${merchantReference}${source ? `&source=${source}` : ''}`,
    failedUrl: `${domain}/payment/failed?ref=${merchantReference}${source ? `&source=${source}` : ''}`,
    plateNo: booking.plateNo || undefined,
    carBrand: (await getVehicleNames(booking)).brand ?? undefined,
  });

  await prisma.booking.update({
    where: { id: bookingId },
    data: { pendingWlTransactionId: BigInt(transactionId) },
  });

  const paymentUrl = await buildPaymentPageUrl(transactionId);
  return { paymentUrl };
}

export async function initiatePaymentForPendingUpdate(pendingId: string, amount: number): Promise<{ paymentUrl: string }> {
  const pending = await prisma.pendingBooking.findUnique({ where: { id: pendingId } });
  if (!pending) throw new Error('Pending update not found');

  const formData = pending.formData as any;
  const bookingId = formData.bookingId as string;

  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw new Error('Booking not found');

  const domain = getAppDomain();
  const merchantReference = `update_${pendingId}`;

  const transactionId = await createWalleeTransaction({
    merchantReference,
    amount,
    currency: 'EUR',
    customerEmail: formData.email || booking.email || undefined,
    fullName: formData.fullName || `${booking.name} ${booking.surname}`.trim(),
    description: 'Parking Reservation Update - Park & Travel',
    successUrl: `${domain}/payment/success?ref=${merchantReference}&source=auth_update`,
    failedUrl: `${domain}/payment/failed?ref=${merchantReference}&source=auth_update`,
    plateNo: normalizePlate(formData.licensePlate) ?? booking.plateNo ?? undefined,
    carBrand:
      (await getVehicleNames(formData.vehicleBrandId !== undefined ? { carBrandId: formData.vehicleBrandId } : booking)).brand ??
      undefined,
  });

  await prisma.pendingBooking.update({
    where: { id: pendingId },
    data: { wlTransactionId: BigInt(transactionId) },
  });

  const paymentUrl = await buildPaymentPageUrl(transactionId);
  return { paymentUrl };
}

async function applyPendingBookingUpdate(pending: { id: string; formData: any }, wlTransactionId: number): Promise<string> {
  const formData = pending.formData as any;
  const bookingId = formData.bookingId as string;
  const differenceAmount = formData.differenceAmount as number;
  const newFinalPrice = formData.finalPrice as number | null;

  if (formData.processedBookingId) {
    return formData.processedBookingId;
  }

  const oldBooking = await prisma.booking.findUnique({ where: { id: bookingId } });

  const updateData: Record<string, unknown> = {};
  if (formData.fullName !== undefined) {
    const parts = String(formData.fullName).trim().split(' ');
    updateData.name = parts[0] || '';
    updateData.surname = parts.slice(1).join(' ') || '';
  }
  if (formData.email !== undefined) updateData.email = formData.email;
  if (formData.phone !== undefined) updateData.mobile = formData.phone;
  if (formData.phoneCodeId !== undefined) updateData.phoneCodeId = formData.phoneCodeId;
  if (formData.licensePlate !== undefined) updateData.plateNo = normalizePlate(formData.licensePlate);
  if (hasVehicleIdFields(formData)) {
    const merged = {
      vehicleBrandId: formData.vehicleBrandId !== undefined ? formData.vehicleBrandId : oldBooking?.carBrandId ?? null,
      vehicleModelId: formData.vehicleModelId !== undefined ? formData.vehicleModelId : oldBooking?.carModelId ?? null,
      vehicleColorId: formData.vehicleColorId !== undefined ? formData.vehicleColorId : oldBooking?.carColorId ?? null,
    };
    Object.assign(updateData, await vehicleIdsFromForm(merged));
  } else if (formData.vehicleBrand !== undefined || formData.vehicleModel !== undefined || formData.vehicleColor !== undefined) {
    // Staged before the vehicle lists existed (text values).
    Object.assign(updateData, await vehicleIdsFromForm(formData));
  }
  if (formData.flightNumber !== undefined) updateData.returnFlight = formData.flightNumber;
  const resolvedDropOffOption = formData.dropOffOption !== undefined
    ? formData.dropOffOption
    : (oldBooking?.dropOffOption as string | null | undefined) ?? null;
  if (formData.dropOffOption !== undefined) updateData.dropOffOption = formData.dropOffOption;
  updateData.pickUpOption = derivePickUpOption(resolvedDropOffOption);
  if (formData.washService !== undefined) updateData.washService = formData.washService;
  if (formData.parkingTypeId !== undefined) updateData.parkingTypeId = formData.parkingTypeId;
  if (formData.discountPercentage !== undefined) updateData.discountPercentage = formData.discountPercentage;
  if (formData.checkInDate !== undefined) {
    updateData.dateFrom = new Date(formData.checkInDate + 'T12:00:00Z');
    if (oldBooking) {
      updateData.bookingReference = formatBookingReference(oldBooking.bookingSeq, updateData.dateFrom as Date);
    }
  }
  if (formData.checkInTime !== undefined) updateData.timeFrom = parseTimeToDate(formData.checkInTime);
  if (formData.checkOutDate !== undefined) updateData.dateTo = formData.checkOutDate ? new Date(formData.checkOutDate + 'T12:00:00Z') : null;
  if (formData.checkOutTime !== undefined) updateData.timeTo = formData.checkOutTime ? parseTimeToDate(formData.checkOutTime) : null;
  if (newFinalPrice !== undefined) updateData.finalPrice = newFinalPrice;

  await prisma.booking.update({ where: { id: bookingId }, data: updateData });

  const existing = await prisma.walleeTransaction.findUnique({ where: { id: BigInt(wlTransactionId) } });
  if (!existing) {
    await prisma.walleeTransaction.create({
      data: {
        id: BigInt(wlTransactionId),
        amount: differenceAmount,
        bookingId,
      },
    }).catch((err) => console.error('Failed to record wallee_transaction for pending update:', err));

    if (oldBooking) {
      const updatePriceSettings = await getPriceSettings();

      const existingReceiptLines = await prisma.receiptLine.findMany({
        where: { receipt: { bookingId } },
        select: { lineType: true },
      });
      const alreadyChargedTypes = new Set(existingReceiptLines.map((l) => l.lineType));

      const oldState: BookingPricingState = {
        dateFrom: oldBooking.dateFrom,
        dateTo: oldBooking.dateTo,
        parkingTypeId: oldBooking.parkingTypeId,
        washService: oldBooking.washService,
        dropOffOption: oldBooking.dropOffOption as string | null,
      };
      const newState: BookingPricingState = {
        dateFrom: formData.checkInDate ? new Date(formData.checkInDate + 'T12:00:00Z') : oldBooking.dateFrom,
        dateTo: formData.checkOutDate !== undefined
          ? (formData.checkOutDate ? new Date(formData.checkOutDate + 'T12:00:00Z') : null)
          : oldBooking.dateTo,
        parkingTypeId: formData.parkingTypeId ?? oldBooking.parkingTypeId,
        washService: formData.washService !== undefined ? formData.washService : oldBooking.washService,
        dropOffOption: resolvedDropOffOption,
      };
      const updateReceiptLines = buildLinesForBookingUpdate(oldState, newState, updatePriceSettings, alreadyChargedTypes);

      const updateReceipt = await createReceipt({ bookingId, transactionId: wlTransactionId, lines: updateReceiptLines, discountPercentage: formData.discountPercentage ?? null })
        .catch((err) => { console.error('Failed to create receipt for pending update:', err); return null; });
      checkReceiptMatchesCharge(updateReceipt, differenceAmount, `booking update ${bookingId}`);

      if (updateReceipt) {
        try {
          const updatedBookingForPdf = await prisma.booking.findUnique({ where: { id: bookingId }, select: { name: true, surname: true, bookingReference: true } });
          const customerName = updatedBookingForPdf
            ? `${updatedBookingForPdf.name} ${updatedBookingForPdf.surname}`.trim()
            : bookingId;
          const updatePdfBuffer = await generateReceiptPdf({
            receiptNumber: updateReceipt.receiptNumber,
            receiptDate: updateReceipt.createdAt,
            bookingReference: updatedBookingForPdf?.bookingReference || bookingId,
            customerName,
            totalAmount: updateReceipt.totalAmount,
            discount: updateReceipt.discount,
            lines: updateReceipt.lines,
          });
          const s3Key = await uploadPdfToS3(bookingId, updatePdfBuffer, updateReceipt.receiptNumber);
          await prisma.receiptHeader.update({ where: { id: updateReceipt.id }, data: { pdfKey: s3Key } });
          await sendPaidConfirmationEmailForBooking(bookingId, updatePdfBuffer);
          return bookingId;
        } catch (err) {
          console.error('Failed to generate/upload receipt PDF for pending update:', err);
        }
      }
    }
  }

  await sendPaidConfirmationEmailForBooking(bookingId);

  await prisma.pendingBooking.update({
    where: { id: pending.id },
    data: { formData: { ...formData, processedBookingId: bookingId } },
  }).catch(() => {});

  return bookingId;
}

async function handlePendingPaymentSuccess(merchantReference: string, wlTransactionId: number): Promise<void> {
  const pendingId = merchantReference.replace('pending_', '');
  const pending = await prisma.pendingBooking.findUnique({ where: { id: pendingId } });
  if (!pending) {
    console.log(`Webhook: pending booking ${pendingId} not found (already processed)`);
    return;
  }

  try {
    await createBookingFromPending(pending, wlTransactionId);
    console.log(`Webhook: booking created from pending ${pendingId}`);
  } catch (err) {
    console.error(`Webhook: error creating booking from pending ${pendingId}:`, err);
  }
}

async function handlePendingUpdatePaymentSuccess(merchantReference: string, wlTransactionId: number): Promise<void> {
  const pendingId = merchantReference.replace('update_', '');
  const pending = await prisma.pendingBooking.findUnique({ where: { id: pendingId } });
  if (!pending) {
    console.log(`Webhook: pending update ${pendingId} not found (already processed)`);
    return;
  }

  try {
    const bookingId = await applyPendingBookingUpdate(pending, wlTransactionId);
    console.log(`Webhook: booking ${bookingId} updated from pending update ${pendingId}`);
  } catch (err) {
    console.error(`Webhook: error applying pending update ${pendingId}:`, err);
  }
}

/**
 * Builds and stores the receipt (+ PDF) for a full payment against an *already-existing*
 * booking — the "pay for an existing booking" flow (merchantReference starting with
 * "booking_"), reached whenever a customer isn't required to pay upfront (e.g. exempt from
 * mandatory pre-payment) and pays afterward instead. Unlike the auth-pending flow, this path
 * previously never created a receipt at all, so "Download Pre-paid Receipt" had nothing to
 * find and the confirmation email went out with no attachment.
 *
 * Returns the rendered PDF buffer so the confirmation email can attach it; returns undefined
 * (logging the error) if receipt/PDF generation fails — the payment itself is already recorded
 * by the caller either way, so a receipt hiccup must never block the confirmation email.
 */
async function createReceiptForBookingPayment(
  booking: {
    id: string;
    bookingReference: string | null;
    name: string;
    surname: string;
    dateFrom: Date;
    dateTo: Date | null;
    parkingTypeId: string | null;
    washService: boolean;
    dropOffOption: string | null;
    discountPercentage: unknown;
  },
  transactionId: number,
  chargedAmount?: number | null,
): Promise<Buffer | undefined> {
  try {
    const priceSettings = await getPriceSettings();
    const lines = buildLinesForNewBooking(
      {
        dateFrom: booking.dateFrom,
        dateTo: booking.dateTo,
        parkingTypeId: booking.parkingTypeId,
        washService: booking.washService,
        dropOffOption: booking.dropOffOption,
      },
      priceSettings,
    );

    const discountPercentage = booking.discountPercentage !== null && booking.discountPercentage !== undefined
      ? Number(booking.discountPercentage)
      : null;

    const receipt = await createReceipt({ bookingId: booking.id, transactionId, lines, discountPercentage });
    if (!receipt) return undefined;
    checkReceiptMatchesCharge(receipt, chargedAmount, `booking payment ${booking.id}`);

    const pdfBuffer = await generateReceiptPdf({
      receiptNumber: receipt.receiptNumber,
      receiptDate: receipt.createdAt,
      bookingReference: booking.bookingReference || booking.id,
      customerName: `${booking.name} ${booking.surname}`.trim(),
      totalAmount: receipt.totalAmount,
      discount: receipt.discount,
      lines: receipt.lines,
    });
    const s3Key = await uploadPdfToS3(booking.id, pdfBuffer, receipt.receiptNumber);
    await prisma.receiptHeader.update({ where: { id: receipt.id }, data: { pdfKey: s3Key } });
    return pdfBuffer;
  } catch (err) {
    console.error(`Failed to create receipt for booking payment ${booking.id}:`, err);
    return undefined;
  }
}

async function sendPaidConfirmationEmailForBooking(bookingId: string, receiptPdfBuffer?: Buffer): Promise<void> {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || !booking.email) return;

  const parkingType = await prisma.parkingType.findUnique({
    where: { id: booking.parkingTypeId || '' },
    select: { name: true },
  });
  const emailDescription = await getEmailDescription();

  const checkInDate = booking.dateFrom.toISOString().split('T')[0];
  const checkInTime = booking.timeFrom
    ? booking.timeFrom.toISOString().split('T')[1].substring(0, 5)
    : '00:00';
  const checkOutDate = booking.dateTo ? booking.dateTo.toISOString().split('T')[0] : undefined;
  const checkOutTime = booking.timeTo
    ? booking.timeTo.toISOString().split('T')[1].substring(0, 5)
    : undefined;

  if (!booking.email) return;
  const vehicleNames = await getVehicleNames(booking);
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
    finalPrice: booking.finalPrice ? Number(booking.finalPrice) : null,
    emailDescription,
    paymentStatus: 'paid',
    isPaymentConfirmation: true,
    receiptPdfBuffer,
  }).then(async (result) => {
    if (result.success && receiptPdfBuffer) await markReceiptDelivered(bookingId);
  }).catch((err) => console.error('Failed to send paid confirmation email:', err));
}

async function handleAuthPendingPaymentSuccess(merchantReference: string, wlTransactionId: number): Promise<void> {
  const pendingId = merchantReference.replace('auth_pending_', '');
  const pending = await prisma.pendingBooking.findUnique({ where: { id: pendingId } });
  if (!pending) {
    console.log(`Webhook: auth_pending booking ${pendingId} not found (already processed)`);
    return;
  }

  try {
    const bookingId = await createBookingFromAuthPending(pending, wlTransactionId);
    console.log(`Webhook: booking ${bookingId} created from auth_pending ${pendingId}`);
  } catch (err) {
    console.error(`Webhook: error creating booking from auth_pending ${pendingId}:`, err);
  }
}

async function handleBookingPaymentSuccess(merchantReference: string, wlTransactionId: number): Promise<void> {
  const bookingId = merchantReference.replace('booking_', '');

  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) {
    console.log(`Webhook: booking ${bookingId} not found`);
    return;
  }

  const existing = await prisma.walleeTransaction.findUnique({ where: { id: BigInt(wlTransactionId) } });
  if (existing) {
    console.log(`Webhook: wallee transaction ${wlTransactionId} already recorded, skipping`);
    return;
  }

  const amount = booking.finalPrice ? Number(booking.finalPrice) : 0;
  await prisma.walleeTransaction.create({
    data: {
      id: BigInt(wlTransactionId),
      amount,
      bookingId,
    },
  });
  console.log(`Webhook: wallee_transaction ${wlTransactionId} recorded for booking ${bookingId}`);

  const pdfBuffer = await createReceiptForBookingPayment(booking, wlTransactionId, amount);
  await sendPaidConfirmationEmailForBooking(bookingId, pdfBuffer);
}

export async function handleWalleeWebhook(body: any): Promise<void> {
  const entityId = body.entityId || body.entity_id || body.id;
  if (!entityId) {
    console.log('Webhook: no entityId in body:', JSON.stringify(body));
    return;
  }

  console.log(`Webhook received for entity ${entityId}`);

  const transaction = await getWalleeTransactionById(Number(entityId));
  const state: string = transaction.state;
  const merchantReference: string = transaction.merchantReference || '';

  console.log(`Webhook: transaction ${entityId} state=${state} ref=${merchantReference}`);

  if (WALLEE_SUCCESS_STATES.includes(state)) {
    if (merchantReference.startsWith('auth_pending_')) {
      await handleAuthPendingPaymentSuccess(merchantReference, Number(entityId));
    } else if (merchantReference.startsWith('pending_')) {
      await handlePendingPaymentSuccess(merchantReference, Number(entityId));
    } else if (merchantReference.startsWith('update_')) {
      await handlePendingUpdatePaymentSuccess(merchantReference, Number(entityId));
    } else if (merchantReference.startsWith('booking_')) {
      await handleBookingPaymentSuccess(merchantReference, Number(entityId));
    }
  }
}

export async function verifyAndFinalizePayment(ref: string): Promise<{
  status: 'success' | 'failed' | 'pending';
  bookingId?: string;
  message?: string;
}> {
  if (ref.startsWith('auth_pending_')) {
    const pendingId = ref.replace('auth_pending_', '');
    const pending = await prisma.pendingBooking.findUnique({ where: { id: pendingId } });

    if (!pending) {
      return { status: 'failed', message: 'Booking session not found or expired.' };
    }

    const formData = pending.formData as any;
    if (formData.processedBookingId) {
      await prisma.pendingBooking.delete({ where: { id: pendingId } }).catch(() => {});
      return { status: 'success', bookingId: formData.processedBookingId };
    }

    if (!pending.wlTransactionId) {
      return { status: 'pending', message: 'Payment not yet initiated.' };
    }

    let transaction: any;
    try {
      transaction = await getWalleeTransactionById(Number(pending.wlTransactionId));
    } catch (err) {
      console.error(`verify auth_pending: failed to fetch Wallee transaction:`, err);
      return { status: 'pending', message: 'Could not verify payment status. Please try again.' };
    }

    const state: string = transaction.state;

    if (WALLEE_SUCCESS_STATES.includes(state)) {
      const bookingId = await createBookingFromAuthPending(pending, Number(pending.wlTransactionId));
      await prisma.pendingBooking.delete({ where: { id: pendingId } }).catch(() => {});
      return { status: 'success', bookingId };
    } else if (WALLEE_FAILED_STATES.includes(state)) {
      return { status: 'failed', message: 'Payment was declined. Your booking was not created.' };
    } else {
      return { status: 'pending', message: 'Payment is still processing. Please wait.' };
    }
  } else if (ref.startsWith('update_')) {
    const pendingId = ref.replace('update_', '');
    const pending = await prisma.pendingBooking.findUnique({ where: { id: pendingId } });

    if (!pending) {
      return { status: 'failed', message: 'Update session not found or expired.' };
    }

    const formData = pending.formData as any;
    if (formData.processedBookingId) {
      await prisma.pendingBooking.delete({ where: { id: pendingId } }).catch(() => {});
      return { status: 'success', bookingId: formData.processedBookingId };
    }

    if (!pending.wlTransactionId) {
      return { status: 'pending', message: 'Payment not yet initiated.' };
    }

    let transaction: any;
    try {
      transaction = await getWalleeTransactionById(Number(pending.wlTransactionId));
    } catch (err) {
      console.error(`verify update: failed to fetch Wallee transaction:`, err);
      return { status: 'pending', message: 'Could not verify payment status. Please try again.' };
    }

    const state: string = transaction.state;

    if (WALLEE_SUCCESS_STATES.includes(state)) {
      const bookingId = await applyPendingBookingUpdate(pending, Number(pending.wlTransactionId));
      await prisma.pendingBooking.delete({ where: { id: pendingId } }).catch(() => {});
      return { status: 'success', bookingId };
    } else if (WALLEE_FAILED_STATES.includes(state)) {
      return { status: 'failed', message: 'Payment was declined. Please try again.' };
    } else {
      return { status: 'pending', message: 'Payment is still processing. Please wait.' };
    }
  } else if (ref.startsWith('pending_')) {
    const pendingId = ref.replace('pending_', '');
    const pending = await prisma.pendingBooking.findUnique({ where: { id: pendingId } });

    if (!pending) {
      return { status: 'failed', message: 'Reservation session not found or expired.' };
    }

    const formData = pending.formData as any;
    if (formData.processedBookingId) {
      await prisma.pendingBooking.delete({ where: { id: pendingId } }).catch(() => {});
      return { status: 'success', bookingId: formData.processedBookingId };
    }

    if (!pending.wlTransactionId) {
      return { status: 'pending', message: 'Payment not yet initiated.' };
    }

    const transaction = await getWalleeTransactionById(Number(pending.wlTransactionId));
    const state: string = transaction.state;

    if (WALLEE_SUCCESS_STATES.includes(state)) {
      const bookingId = await createBookingFromPending(pending, Number(pending.wlTransactionId));
      await prisma.pendingBooking.delete({ where: { id: pendingId } }).catch(() => {});
      return { status: 'success', bookingId };
    } else if (WALLEE_FAILED_STATES.includes(state)) {
      return { status: 'failed', message: 'Payment was declined. Please try again.' };
    } else {
      return { status: 'pending', message: 'Payment is still processing. Please wait.' };
    }
  } else if (ref.startsWith('booking_')) {
    const bookingId = ref.replace('booking_', '');
    const booking = await prisma.booking.findUnique({ where: { id: bookingId } });

    if (!booking || booking.deleteflag !== 0) {
      return { status: 'failed', message: 'Booking not found.' };
    }

    const finalPrice = booking.finalPrice ? Number(booking.finalPrice) : null;

    const paidResult = await prisma.$queryRawUnsafe<{ total: string }[]>(
      `SELECT COALESCE(SUM(amount), 0)::text as total FROM wallee_transactions WHERE "bookingId" = $1`,
      bookingId
    );
    const paidAmount = parseFloat(paidResult[0]?.total ?? '0');

    if (finalPrice !== null && paidAmount >= finalPrice) {
      return { status: 'success', bookingId };
    }

    const wlTxId = booking.pendingWlTransactionId;
    if (!wlTxId) {
      console.log(`verify: no pendingWlTransactionId on booking ${bookingId}`);
      return { status: 'pending', message: 'Payment not yet initiated.' };
    }

    let transaction: any;
    try {
      transaction = await getWalleeTransactionById(Number(wlTxId));
    } catch (err) {
      console.error(`verify: failed to fetch Wallee transaction ${wlTxId}:`, err);
      return { status: 'pending', message: 'Could not verify payment status. Please try again.' };
    }

    const state: string = transaction.state;
    console.log(`verify: booking ${bookingId} wlTxId=${wlTxId} state=${state}`);

    if (WALLEE_SUCCESS_STATES.includes(state)) {
      const existing = await prisma.walleeTransaction.findUnique({ where: { id: BigInt(wlTxId) } });
      if (!existing) {
        const amount = transaction.authorizationAmount
          ? Number(transaction.authorizationAmount)
          : (finalPrice ?? 0);
        await prisma.walleeTransaction.create({
          data: { id: BigInt(wlTxId), amount, bookingId },
        }).catch((err) => console.error('Failed to record wallee_transaction on verify:', err));

        const pdfBuffer = await createReceiptForBookingPayment(booking, Number(wlTxId), amount);
        await sendPaidConfirmationEmailForBooking(bookingId, pdfBuffer);
      }
      return { status: 'success', bookingId };
    }

    if (WALLEE_FAILED_STATES.includes(state)) {
      return { status: 'failed', message: 'Payment was declined. Please try again.' };
    }

    return { status: 'pending', message: 'Payment is still processing. Please wait.' };
  }

  return { status: 'failed', message: 'Invalid payment reference.' };
}
