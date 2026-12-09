import { NgbDateStruct } from '@ng-bootstrap/ng-bootstrap';

/** Validation error key set on the check-out time control; map it to a message in the template. */
export const CHECK_OUT_NOT_AFTER_CHECK_IN = 'checkOutNotAfterCheckIn';

/**
 * Check-out may be on the same day as check-in, but then its time must be later than the check-in
 * time. Returns true when that rule is broken. Missing values are not judged here (other validators
 * handle "required"). Times are "HH:mm" (or "HH:mm:ss"), so a string comparison orders them.
 */
export function isSameDayCheckOutNotAfterCheckIn(
  checkInDate: NgbDateStruct | null | undefined,
  checkInTime: string | null | undefined,
  checkOutDate: NgbDateStruct | null | undefined,
  checkOutTime: string | null | undefined,
): boolean {
  if (!checkInDate || !checkOutDate || !checkInTime || !checkOutTime) return false;
  const sameDay =
    checkInDate.year === checkOutDate.year &&
    checkInDate.month === checkOutDate.month &&
    checkInDate.day === checkOutDate.day;
  return sameDay && checkOutTime.substring(0, 5) <= checkInTime.substring(0, 5);
}
