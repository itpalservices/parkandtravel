import { Component, OnDestroy, computed, inject, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { NgbActiveModal, NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { firstValueFrom } from 'rxjs';
import Swal from 'sweetalert2';
import { ApiService } from '../../../../core/services/api.service';
import { SettingsService } from '../../../../core/services/settings.service';
import { VehicleSelectComponent } from '../../../../shared/components/vehicle-select/vehicle-select.component';
import { UppercaseInputDirective } from '../../../../shared/directives/uppercase-input.directive';
import { ParkExtraFields } from '../../../../shared/models/booking.model';
import { compressImageFile } from '../../../../shared/utils/image-compression.util';

/** What the modal needs to know about the booking being checked in. */
export interface CheckInDetailsBooking {
  id: string;
  userId?: string | null;
  email?: string | null;
  finalPrice?: number | null;
  paidAmount?: number | null;
  walleePaidAmount?: number | null;
  plateNo?: string | null;
  carBrandId?: string | null;
  carModelId?: string | null;
  carColorId?: string | null;
  adults?: number | null;
}

export interface CheckinPaymentInput {
  amount: number;
  paymentMethod: string;
  notes: string;
  isDiscount?: boolean;
  sendEmail?: boolean;
}

export interface CheckInDetailsResult {
  extraFields: ParkExtraFields;
  files: File[];
  checkinPayment: CheckinPaymentInput | null;
}

/**
 * Opens the "Check-In Details" modal (status Created -> Checked-In). Resolves with what was entered,
 * or null when it was cancelled. The caller does the status update, payment and photo upload.
 * The parking place is asked later, by the Parking Place modal (Checked-In -> Parked).
 */
export async function openCheckInDetailsModal(
  modalService: NgbModal,
  booking: CheckInDetailsBooking,
  isDriver: boolean,
): Promise<CheckInDetailsResult | null> {
  const ref = modalService.open(CheckInDetailsModalComponent, {
    centered: true,
    scrollable: true,
    backdrop: 'static',
    windowClass: 'checkin-details-modal-window',
  });
  (ref.componentInstance as CheckInDetailsModalComponent).init(booking, isDriver);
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
  imports: [ReactiveFormsModule, VehicleSelectComponent, UppercaseInputDirective],
  templateUrl: './checkin-details-modal.component.html',
  styleUrls: ['./checkin-details-modal.component.scss'],
})
export class CheckInDetailsModalComponent implements OnDestroy {
  /** Sanity ceiling before compression even starts (compression brings photos down to size). */
  private static readonly MAX_RAW_IMAGE_SIZE = 25 * 1024 * 1024;

  readonly activeModal = inject(NgbActiveModal);
  private readonly apiService = inject(ApiService);
  private readonly settingsService = inject(SettingsService);

  booking!: CheckInDetailsBooking;
  isDriver = false;

  readonly loading = signal(true);
  readonly submitting = signal(false);
  readonly submitted = signal(false);
  readonly error = signal<string | null>(null);
  readonly images = signal<PickedImage[]>([]);
  readonly dragOver = signal(false);

  // Payment state, worked out in init()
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

  readonly form = new FormGroup({
    mileageKm: new FormControl<number | null>(null, [Validators.min(0)]),
    plateNo: new FormControl('', { nonNullable: true, validators: [Validators.required] }),
    carBrandId: new FormControl<string | null>(null, Validators.required),
    carModelId: new FormControl<string | null>(null),
    carColorId: new FormControl<string | null>(null, Validators.required),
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
  readonly brandId = signal<string | null>(null);

  /** Amount below what is due (and not complimentary): ask whether the rest is a discount. */
  readonly showDiscountQuestion = computed(() => {
    const p = this.paymentValue();
    if (this.isDriver || p.paymentMethod === 'complimentary') return false;
    const amount = Number(p.amount);
    return p.amount !== null && !isNaN(amount) && amount < this.prefilledAmount - 0.001;
  });
  readonly isCash = computed(() => this.paymentValue().paymentMethod === 'cash');

  constructor() {
    this.form.controls.carBrandId.valueChanges.subscribe((id) => this.brandId.set(id));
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

  async init(booking: CheckInDetailsBooking, isDriver: boolean): Promise<void> {
    this.booking = booking;
    this.isDriver = isDriver;
    this.form.patchValue({
      plateNo: (booking.plateNo || '').toUpperCase(),
      carBrandId: booking.carBrandId ?? null,
      carModelId: booking.carModelId ?? null,
      carColorId: booking.carColorId ?? null,
      adults: booking.adults || 1,
    });
    this.brandId.set(booking.carBrandId ?? null);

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
    this.setUpPayment(latestPaymentDate);
    this.loading.set(false);
  }

  private setUpPayment(latestPaymentDate: string | null): void {
    const finalPrice = this.booking.finalPrice ?? null;
    const paidAmount = this.booking.paidAmount ?? 0;
    this.walleePaid = this.booking.walleePaidAmount ?? 0;
    this.checkinPaid = paidAmount - this.walleePaid;
    this.paidDate = latestPaymentDate ? new Date(latestPaymentDate).toLocaleDateString() : '';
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
    this.payment.controls.amount.setValue(parseFloat(this.prefilledAmount.toFixed(2)));
    // Drivers collect exactly the pre-filled amount; only the payment method is theirs to choose.
    if (this.isDriver) this.payment.controls.amount.disable();
    this.paymentOpen.set(this.mandatory());
    this.paymentSection.set('fields');
  }

  get customerEmail(): string {
    return this.booking?.email || '';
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

  hasError(name: 'plateNo' | 'carBrandId' | 'carColorId' | 'adults'): boolean {
    const control = this.form.controls[name];
    return control.invalid && (control.touched || this.submitted());
  }

  async submit(): Promise<void> {
    if (this.submitting() || this.loading()) return;
    this.submitted.set(true);
    this.error.set(null);
    const v = this.form.getRawValue();

    if (!v.plateNo.trim()) return this.fail('Plate number is required');
    if (!v.carBrandId) return this.fail('Car brand is required');
    if (!v.carColorId) return this.fail('Car color is required');
    const adults = Number(v.adults);
    if (v.adults === null || isNaN(adults) || adults < 1) return this.fail('Adults is required (minimum 1)');

    const payment = this.readPayment();
    if (typeof payment === 'string') return this.fail(payment);

    const mileage = v.mileageKm === null || (v.mileageKm as unknown) === '' ? undefined : Math.trunc(Number(v.mileageKm));
    const result: CheckInDetailsResult = {
      extraFields: {
        mileageKm: mileage !== undefined && !isNaN(mileage) ? mileage : undefined,
        plateNo: v.plateNo.trim().toUpperCase(),
        carBrandId: v.carBrandId,
        carModelId: v.carModelId ?? null,
        carColorId: v.carColorId,
        adults: Math.trunc(adults),
        keepKeys: v.keepKeys,
        parkingComments: v.parkingComments.trim() || undefined,
      },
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
