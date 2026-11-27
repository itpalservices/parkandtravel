import { prisma } from '../lib/prisma';

/**
 * Single source of truth for booking prices on the backend. Bookings, online payments and
 * receipts all price through here, so the amount charged and the amount on the receipt can't
 * drift apart. (The two Angular forms keep their own copy for display only.)
 */

export interface PriceSettings {
  priceUncovered: number | null;
  priceCovered: number | null;
  priceWash: number | null;
  deliveryFee: number | null;
  priceIncrementsCovered: number[] | null;
  priceIncrementsUncovered: number[] | null;
  mandatoryPrePayment: boolean;
}

export async function getPriceSettings(): Promise<PriceSettings> {
  const settings = await prisma.$queryRawUnsafe<{ id: string; value: string | null }[]>(
    `SELECT id, value FROM configuration_settings WHERE id IN ($1, $2, $3, $4, $5, $6, $7)`,
    'configurationSetting_priceUncovered',
    'configurationSetting_priceCovered',
    'configurationSetting_priceWash',
    'configurationSetting_deliveryFee',
    'configurationSetting_priceIncrementsCovered',
    'configurationSetting_priceIncrementsUncovered',
    'configurationSetting_mandatoryPrePayment'
  );

  const settingsMap = new Map<string, string | null>();
  settings.forEach((s) => settingsMap.set(s.id, s.value));

  const parseFloatOrNull = (value: string | null | undefined): number | null => {
    if (value === null || value === undefined || value === '') return null;
    const parsed = parseFloat(value);
    return isNaN(parsed) ? null : parsed;
  };

  const parseJsonArrayOrNull = (value: string | null | undefined): number[] | null => {
    if (value === null || value === undefined || value === '') return null;
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.every((v: any) => typeof v === 'number')) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  };

  const parseBoolean = (value: string | null | undefined): boolean => {
    if (value === null || value === undefined || value === '') return false;
    try { return JSON.parse(value) === true; } catch { return false; }
  };

  return {
    priceUncovered: parseFloatOrNull(settingsMap.get('configurationSetting_priceUncovered')),
    priceCovered: parseFloatOrNull(settingsMap.get('configurationSetting_priceCovered')),
    priceWash: parseFloatOrNull(settingsMap.get('configurationSetting_priceWash')),
    deliveryFee: parseFloatOrNull(settingsMap.get('configurationSetting_deliveryFee')),
    priceIncrementsCovered: parseJsonArrayOrNull(settingsMap.get('configurationSetting_priceIncrementsCovered')),
    priceIncrementsUncovered: parseJsonArrayOrNull(settingsMap.get('configurationSetting_priceIncrementsUncovered')),
    mandatoryPrePayment: parseBoolean(settingsMap.get('configurationSetting_mandatoryPrePayment')),
  };
}

/** Inclusive: every calendar date the car is parked counts (06→08 = 3 days, same day = 1). */
export function calculateDays(checkInDate: Date, checkOutDate: Date): number {
  const diffTime = checkOutDate.getTime() - checkInDate.getTime();
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
  return Math.max(diffDays + 1, 1);
}

/** Day 1 = base; day N (N ≥ 2) adds increments[N-2], reusing the last increment once they run out. */
export function calculateProgressivePrice(basePrice: number, days: number, increments: number[] | null): number {
  let price = basePrice;
  for (let day = 2; day <= days; day++) {
    const incrementIndex = day - 2;
    const increment = increments && increments.length > 0
      ? (incrementIndex < increments.length ? increments[incrementIndex] : increments[increments.length - 1])
      : 0;
    price += increment;
  }
  return price;
}

/** Late check-out fee: continues the increments from the day after the originally booked days. */
export function calculateExtraFeeProgressive(originalDays: number, extraDays: number, increments: number[] | null): number {
  if (!increments || increments.length === 0) return 0;
  let fee = 0;
  for (let i = 0; i < extraDays; i++) {
    const incrementIndex = originalDays + i - 1;
    const increment = incrementIndex < increments.length ? increments[incrementIndex] : increments[increments.length - 1];
    fee += increment;
  }
  return fee;
}

export function hasAirportDelivery(dropOffOption?: string | null): boolean {
  return dropOffOption === 'airport_pickup';
}

export function getParkingRates(
  ps: PriceSettings,
  parkingTypeId: string | null | undefined,
): { basePrice: number | null; increments: number[] | null } {
  if (parkingTypeId === 'parkingType_uncovered') {
    return { basePrice: ps.priceUncovered, increments: ps.priceIncrementsUncovered };
  }
  if (parkingTypeId === 'parkingType_covered') {
    return { basePrice: ps.priceCovered, increments: ps.priceIncrementsCovered };
  }
  return { basePrice: null, increments: null };
}

export interface PricingInput {
  dateFrom: Date;
  dateTo: Date | null;
  parkingTypeId: string | null | undefined;
  washService: boolean | null | undefined;
  dropOffOption: string | null | undefined;
}

export interface PriceBreakdown {
  days: number;
  parking: number;
  wash: number;
  delivery: number;
  /** parking + wash + delivery, before any customer discount or admin deduction. */
  subtotal: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Null when the price can't be known yet (no check-out date, or no base price configured). */
export function calculatePriceBreakdown(input: PricingInput, ps: PriceSettings): PriceBreakdown | null {
  if (!input.dateTo) return null;
  const { basePrice, increments } = getParkingRates(ps, input.parkingTypeId);
  if (basePrice === null) return null;

  const days = calculateDays(input.dateFrom, input.dateTo);
  const parking = round2(calculateProgressivePrice(basePrice, days, increments));
  const wash = input.washService && ps.priceWash !== null ? ps.priceWash : 0;
  const delivery = hasAirportDelivery(input.dropOffOption) && ps.deliveryFee !== null ? ps.deliveryFee : 0;
  return { days, parking, wash, delivery, subtotal: round2(parking + wash + delivery) };
}

/** Same rounding as the booking form: price × (1 − pct/100), to 2 decimals. */
export function applyDiscountPercentage(amount: number, discountPercentage: number | null | undefined): number {
  if (!discountPercentage || discountPercentage <= 0) return amount;
  return round2(amount * (1 - discountPercentage / 100));
}

/** What a receipt says was paid: its total minus its discount, rounded exactly as the PDF does. */
export function receiptPaidTotal(totalAmount: number, discountPercentage: number | null | undefined): number {
  const discountAmount = discountPercentage && discountPercentage > 0
    ? parseFloat((totalAmount * discountPercentage / 100).toFixed(2))
    : 0;
  return parseFloat((totalAmount - discountAmount).toFixed(2));
}
