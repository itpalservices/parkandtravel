import { Component, DoCheck, OnDestroy, computed, inject, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { NgbActiveModal, NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { firstValueFrom, take } from 'rxjs';
import Swal from 'sweetalert2';
import { ApiService } from '../../../../core/services/api.service';
import { RoleService } from '../../../../core/services/role.service';
import { SettingsService } from '../../../../core/services/settings.service';
import { UserProfileService } from '../../../../core/services/user-profile.service';
import { BookingDetails } from '../../../../shared';
import { compressImageFile } from '../../../../shared/utils/image-compression.util';
import { BookingDetailsState } from '../booking-details/booking-details.state';
import { BookingDetailsFieldsComponent } from '../booking-details/booking-details-fields.component';

export interface CheckinPaymentInput {
  amount: number;
  paymentMethod: string;
  notes: string;
  isDiscount?: boolean;
  sendEmail?: boolean;
}

/** What the caller still has to do once the booking is checked in. */
export interface CheckInDetailsResult {
  /** The booking's email after the check-in (it may have been filled in there), for the receipts. */
  email: string | null;
  files: File[];
  checkinPayment: CheckinPaymentInput | null;
}

/**
 * Opens the "Check-In Details" popup (status Created -> Checked-In): the whole booking, editable with
 * the booking form's rules, plus the check-in details. On Submit the popup saves the booking and
 * checks it in (POST /bookings/:id/check-in, all or nothing) and resolves with what is left for the
 * caller: photos to upload and the check-in payment to record. Resolves null when cancelled.
 * The parking place is asked later, by the Parking Place modal (Checked-In -> Parked).
 */
export async function openCheckInDetailsModal(
  modalService: NgbModal,
  bookingId: string,
  isDriver: boolean,
): Promise<CheckInDetailsResult | null> {
  const ref = modalService.open(CheckInDetailsModalComponent, {
    size: 'xl',
    centered: true,
    scrollable: true,
    backdrop: 'static',
    windowClass: 'checkin-details-modal-window',
  });
  (ref.componentInstance as CheckInDetailsModalComponent).init(bookingId, isDriver);
  try {
    return (await ref.result) ?? null;
  } catch {
    return null; // dismissed
  }
}

type PaymentSection = 'none' | 'no-price' | 'paid' | 'fields';

interface PickedImage {
  file: File;
  url: string;
  signature: string;
}

@Component({
  selector: 'app-checkin-details-modal',
  standalone: true,
  imports: [ReactiveFormsModule, BookingDetailsFieldsComponent],
  providers: [BookingDetailsState],
  templateUrl: './checkin-details-modal.component.html',
  styleUrls: ['./checkin-details-modal.component.scss'],
})
export class CheckInDetailsModalComponent implements DoCheck, OnDestroy {
  /** Sanity ceiling before compression even starts (compression brings photos down to size). */
  private static readonly MAX_RAW_IMAGE_SIZE = 25 * 1024 * 1024;

  readonly activeModal = inject(NgbActiveModal);
  /** The booking's fields and their rules, shared with the booking form page. */
  readonly state = inject(BookingDetailsState);
  private readonly apiService = inject(ApiService);
  private readonly settingsService = inject(SettingsService);
  private readonly roleService = inject(RoleService);
  private readonly userProfileService = inject(UserProfileService);

  booking!: BookingDetails;
  isDriver = false;

  readonly loading = signal(true);
  /** The booking could not be loaded, or is no longer Created: nothing can be submitted. */
  readonly blocked = signal(false);
  readonly submitting = signal(false);
  readonly submitted = signal(false);
  readonly error = signal<string | null>(null);
  readonly images = signal<PickedImage[]>([]);
  readonly dragOver = signal(false);

  // Payment state, worked out from the live price (refreshPayment)
  readonly paymentSection = signal<PaymentSection>('none');
  readonly mandatory = signal(false);
  readonly paymentOpen = signal(false);
  prefilledAmount = 0;
  walleePaid = 0;
  checkinPaid = 0;
  paidDate = '';
  paidMessage = '';
  previousPaymentsInfo = '';
  remaining = 0;
  /** The price the payment section was last worked out for (undefined: not yet). */
  private paymentPrice: number | null | undefined = undefined;

  /** The check-in details; the booking's own fields are in state.bookingForm. */
  readonly form = new FormGroup({
    mileageKm: new FormControl<number | null>(null, [Validators.min(0)]),
    adults: new FormControl<number | null>(1, [Validators.required, Validators.min(1)]),
    keepKeys: new FormControl(false, { nonNullable: true }),
    parkingComments: new FormControl('', { nonNullable: true }),
  });

  readonly payment = new FormGroup({
    amount: new FormControl<number | null>(null),
    paymentMethod: new FormControl<'cash' | 'card' | 'complimentary'>('cash', { nonNullable: true }),
    discount: new FormControl<'yes' | 'no' | null>(null),
    sendEmail: new FormControl(false, { nonNullable: true }),
  });

  private readonly paymentValue = signal(this.payment.getRawValue());

  /** Amount below what is due (and not complimentary): ask whether the rest is a discount. */
  readonly showDiscountQuestion = computed(() => {
    const p = this.paymentValue();
    if (this.isDriver || p.paymentMethod === 'complimentary') return false;
    const amount = Number(p.amount);
    return p.amount !== null && !isNaN(amount) && amount < this.prefilledAmount - 0.001;
  });
  readonly isCash = computed(() => this.paymentValue().paymentMethod === 'cash');

  constructor() {
    this.payment.valueChanges.subscribe(() => {
      this.paymentValue.set(this.payment.getRawValue());
      if (!this.showDiscountQuestion() && this.payment.controls.discount.value !== null) {
        this.payment.controls.discount.setValue(null, { emitEvent: false });
      }
    });
  }

  ngOnDestroy(): void {
    this.images().forEach((img) => URL.revokeObjectURL(img.url));
  }

  /** The payment follows the booking's price: work it out again whenever the price changes. */
  ngDoCheck(): void {
    if (this.loading() || this.blocked()) return;
    if (this.state.payableFinalPrice !== this.paymentPrice) this.refreshPayment();
  }

  async init(bookingId: string, isDriver: boolean): Promise<void> {
    this.isDriver = isDriver;
    this.state.init('checkIn', bookingId);

    let booking: BookingDetails;
    try {
      await firstValueFrom(this.roleService.getUserRole().pipe(take(1)));
      this.state.start();
      booking = await firstValueFrom(this.apiService.get<BookingDetails>(`/bookings/${bookingId}`));
    } catch {
      this.blockWith('The booking could not be loaded. Please close this window and try again.');
      return;
    }
    if (booking.bookingStatusId !== 'bookingStatus_created') {
      this.blockWith(`This booking is ${booking.bookingStatus || 'no longer Created'} and cannot be checked in. Please reload the bookings.`);
      return;
    }
    this.booking = booking;
    this.state.setBooking(booking);
    this.form.patchValue({ adults: booking.adults || 1 });

    let mandatoryCheckInPayment = false;
    let exemptMandatoryPayment = false;
    let latestPaymentDate: string | null = null;
    try {
      const requests: Promise<any>[] = [
        firstValueFrom(this.settingsService.getSettings()),
        firstValueFrom(this.apiService.get<any>(`/bookings/${booking.id}/checkin-payment-info`)),
      ];
      if (booking.userId) {
        requests.push(firstValueFrom(this.apiService.get<any>(`/user/${booking.userId}/settings`)));
      }
      const [settingsResp, paymentInfoResp, userSettingsResp] = await Promise.all(requests);
      mandatoryCheckInPayment = settingsResp?.mandatoryCheckInPayment ?? false;
      latestPaymentDate = paymentInfoResp?.data?.latestPaymentDate ?? null;
      exemptMandatoryPayment = userSettingsResp?.data?.exemptMandatoryPayment ?? false;
    } catch {
      // proceed with defaults
    }
    // The mandatory toggle only binds drivers: admins always see check-in payment as optional,
    // since they have full discretion over amount/discount/complimentary.
    this.mandatory.set(isDriver && mandatoryCheckInPayment && !exemptMandatoryPayment);
    this.paidDate = latestPaymentDate ? new Date(latestPaymentDate).toLocaleDateString() : '';
    this.paymentOpen.set(this.mandatory());
    this.refreshPayment();
    this.loading.set(false);
  }

  private blockWith(message: string): void {
    this.error.set(message);
    this.blocked.set(true);
    this.loading.set(false);
  }

  /**
   * Works out the payment section from the booking's current price (it changes with the dates,
   * parking type, wash, delivery and the admin's manual discount) and what was already paid.
   * The amount is pre-filled again with what is now due.
   */
  private refreshPayment(): void {
    const finalPrice = this.state.payableFinalPrice;
    this.paymentPrice = finalPrice;
    const paidAmount = this.booking.paidAmount ?? 0;
    this.walleePaid = this.booking.walleePaidAmount ?? 0;
    this.checkinPaid = paidAmount - this.walleePaid;
    this.paidMessage = '';
    this.previousPaymentsInfo = '';
    this.remaining = 0;
    const at = this.paidDate ? ` at ${this.paidDate}` : '';

    if (finalPrice === null) {
      this.paymentSection.set('no-price');
      return;
    }
    if (paidAmount >= finalPrice) {
      if (this.walleePaid >= finalPrice) {
        this.paidMessage = `No payment required — booking was fully paid online (€${this.walleePaid.toFixed(2)}${at}).`;
      } else if (this.checkinPaid >= finalPrice) {
        this.paidMessage = `No payment required — booking was fully paid at check-in (€${this.checkinPaid.toFixed(2)}).`;
      } else {
        this.paidMessage = `No payment required — booking is fully paid (online: €${this.walleePaid.toFixed(2)}, check-in: €${this.checkinPaid.toFixed(2)}).`;
      }
      this.paymentSection.set('paid');
      return;
    }

    if (paidAmount > 0) {
      this.remaining = parseFloat((finalPrice - paidAmount).toFixed(2));
      this.prefilledAmount = this.remaining;
      const parts: string[] = [];
      if (this.walleePaid > 0) parts.push(`Paid online: €${this.walleePaid.toFixed(2)}${at}`);
      if (this.checkinPaid > 0) parts.push(`Paid at check-in: €${this.checkinPaid.toFixed(2)}`);
      this.previousPaymentsInfo = `${parts.join('. ')}. Remaining balance: €${this.remaining.toFixed(2)}.`;
    } else {
      this.prefilledAmount = finalPrice;
    }
    // Complimentary keeps its 0; otherwise the amount is what is now due.
    if (this.payment.controls.paymentMethod.value !== 'complimentary') {
      this.payment.controls.amount.setValue(parseFloat(this.prefilledAmount.toFixed(2)));
    }
    // Drivers collect exactly the pre-filled amount; only the payment method is theirs to choose.
    if (this.isDriver) this.payment.controls.amount.disable();
    if (this.mandatory()) this.paymentOpen.set(true);
    this.paymentSection.set('fields');
    this.paymentValue.set(this.payment.getRawValue());
  }

  /** The email receipts go to: the one on the booking, or the one just filled in. */
  get customerEmail(): string {
    return (this.state.bookingForm.getRawValue().email || '').trim() || this.booking?.email || '';
  }

  togglePayment(): void {
    if (!this.mandatory()) this.paymentOpen.update((open) => !open);
  }

  onPaymentMethodChange(): void {
    const amount = this.payment.controls.amount;
    const method = this.payment.controls.paymentMethod.value;
    if (method !== 'cash') this.payment.controls.sendEmail.setValue(false);
    if (this.isDriver) return;
    if (method === 'complimentary') {
      amount.setValue(0);
      amount.disable();
    } else {
      amount.enable();
      if (!Number(amount.value)) amount.setValue(parseFloat(this.prefilledAmount.toFixed(2)));
    }
  }

  // ---- Photos ----

  onFilesPicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (input.files) this.addImages(Array.from(input.files));
    input.value = '';
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(false);
    if (event.dataTransfer?.files) this.addImages(Array.from(event.dataTransfer.files));
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(true);
  }

  private addImages(files: File[]): void {
    for (const file of files) {
      const signature = `${file.name}_${file.size}_${file.lastModified}`;
      if (this.pendingSignatures.has(signature) || this.images().some((img) => img.signature === signature)) continue;
      if (file.size > CheckInDetailsModalComponent.MAX_RAW_IMAGE_SIZE) {
        this.warnImageSkipped(`${file.name} is too large and was skipped`);
        continue;
      }
      // Some devices report camera captures with no MIME type: let compression try to decode them.
      if (file.type && !file.type.startsWith('image/')) {
        this.warnImageSkipped(`${file.name} isn't a supported image and was skipped`);
        continue;
      }
      this.pendingSignatures.add(signature);
      compressImageFile(file).then((compressed) => {
        this.pendingSignatures.delete(signature);
        if (!compressed) {
          this.warnImageSkipped(`Could not process ${file.name} — unsupported photo format`);
          return;
        }
        this.images.update((list) => [...list, { file: compressed, url: URL.createObjectURL(compressed), signature }]);
      });
    }
  }
  private readonly pendingSignatures = new Set<string>();

  removeImage(image: PickedImage): void {
    URL.revokeObjectURL(image.url);
    this.images.update((list) => list.filter((img) => img !== image));
  }

  private warnImageSkipped(message: string): void {
    Swal.fire({ toast: true, position: 'top-end', icon: 'warning', title: message, showConfirmButton: false, timer: 4000, timerProgressBar: true });
  }

  // ---- Submit ----

  hasError(name: 'adults'): boolean {
    const control = this.form.controls[name];
    return control.invalid && (control.touched || this.submitted());
  }

  async submit(): Promise<void> {
    if (this.submitting() || this.loading() || this.blocked()) return;
    this.submitted.set(true);
    this.error.set(null);

    // The booking's fields: same rules as the booking form, plus the check-in ones.
    const bookingForm = this.state.bookingForm;
    if (bookingForm.invalid) {
      Object.keys(bookingForm.controls).forEach((key) => bookingForm.get(key)?.markAsTouched());
      return this.fail('Some booking details are missing or invalid. Please check the highlighted fields.');
    }
    if (this.state.checkingAvailability) return this.fail('Still checking availability, please try again in a moment');
    if (this.state.availabilityResult && !this.state.availabilityResult.available) {
      return this.fail(this.state.availabilityError || 'No parking spots available for the selected dates');
    }
    const bookingValue = bookingForm.getRawValue();
    if ((bookingValue.phone || '').trim() && !bookingValue.phoneCodeId) {
      return this.fail('Please select the phone country code');
    }

    const v = this.form.getRawValue();
    const adults = Number(v.adults);
    if (v.adults === null || isNaN(adults) || adults < 1) return this.fail('Adults is required (minimum 1)');

    const payment = this.readPayment();
    if (typeof payment === 'string') return this.fail(payment);

    const mileage = v.mileageKm === null || (v.mileageKm as unknown) === '' ? undefined : Math.trunc(Number(v.mileageKm));
    this.submitting.set(true);
    try {
      await firstValueFrom(
        this.apiService.post(`/bookings/${this.booking.id}/check-in`, {
          booking: this.state.buildBookingPayload(),
          checkIn: {
            mileageKm: mileage !== undefined && !isNaN(mileage) ? mileage : undefined,
            adults: Math.trunc(adults),
            keepKeys: v.keepKeys,
            parkingComments: v.parkingComments.trim() || undefined,
          },
          actorName: this.userProfileService.getDisplayName() || undefined,
        }),
      );
    } catch (err: any) {
      return this.fail(err?.error?.error || err?.error?.message || 'The booking could not be checked in. Please try again.');
    }

    const result: CheckInDetailsResult = {
      email: this.customerEmail || null,
      files: this.images().map((img) => img.file),
      checkinPayment: payment,
    };
    this.activeModal.close(result);
  }

  /** The check-in payment to record, null for none, or a validation message. */
  private readPayment(): CheckinPaymentInput | null | string {
    if (this.paymentSection() !== 'fields' || !this.paymentOpen()) return null;
    const p = this.payment.getRawValue();
    const amount = Number(p.amount ?? 0);
    const isComplimentary = p.paymentMethod === 'complimentary';
    if (this.mandatory() && (p.amount === null || isNaN(amount) || (amount <= 0 && !isComplimentary))) {
      return 'Check-in payment amount is required';
    }
    if (isNaN(amount) || amount < 0) return 'Enter a valid amount';
    let isDiscount = false;
    if (!isComplimentary && amount < this.prefilledAmount - 0.001) {
      if (!p.discount) return 'Please confirm whether the reduced amount is a discount';
      isDiscount = p.discount === 'yes';
    }
    if (!(amount > 0 || isComplimentary)) return null;

    const pmCap = p.paymentMethod.charAt(0).toUpperCase() + p.paymentMethod.slice(1);
    const noteParts: string[] = [];
    if (this.walleePaid > 0) noteParts.push(`Paid online: €${this.walleePaid.toFixed(2)}${this.paidDate ? ` at ${this.paidDate}` : ''}`);
    if (this.checkinPaid > 0) noteParts.push(`Previously collected at check-in: €${this.checkinPaid.toFixed(2)}`);
    const prevNote = noteParts.join('. ');
    const notes = prevNote
      ? `${prevNote}. Remaining balance collected at check-in: €${amount.toFixed(2)} (${pmCap}).`
      : `Full amount collected at check-in: €${amount.toFixed(2)} (${pmCap}).`;
    const sendEmail = p.paymentMethod === 'cash' && !!this.customerEmail && p.sendEmail;
    return { amount, paymentMethod: p.paymentMethod, notes, isDiscount, sendEmail };
  }

  private fail(message: string): void {
    this.error.set(message);
    this.submitting.set(false);
  }
}
