import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import Swal from 'sweetalert2';
import { PRIMARY_COLOR } from '../../shared/constants/theme.constants';
import { ApiService } from './api.service';
import { ZebraPrintService } from './zebra-print.service';

export type PrintableDocType = 'booking-tag' | 'checkin-receipt' | 'checkin-payment' | 'completion-payment' | 'prepaid-payment';

/** The booking a document belongs to; email pre-fills the address box. */
export interface DocumentBooking {
  id: string;
  email?: string | null;
}

/** A check-in payment to record right after Check-In Details is submitted. */
export interface CheckinPaymentRequest {
  amount: number;
  paymentMethod: string;
  notes: string;
  isDiscount?: boolean;
  sendEmail?: boolean;
}

interface DeliveryOptions {
  /** Shown as the dialog title; defaults to the document's name. */
  title?: string;
  text?: string;
  icon?: 'question' | 'info' | 'success';
  /** Label of the button that closes without doing anything ('Skip' after a status change). */
  dismissLabel?: string;
  /** Just-issued receipt: printed by id instead of looking up the booking's latest one. */
  receiptId?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Print / Email choices for the booking documents (Booking Tag, receipts), shared by the bookings
 * list and the booking form, plus the prompts shown after Check-In and after Parked.
 */
@Injectable({ providedIn: 'root' })
export class BookingDocumentsService {
  private readonly apiService = inject(ApiService);
  private readonly zebraPrintService = inject(ZebraPrintService);

  private readonly docs: Record<PrintableDocType, { label: string; print: (bookingId: string, receiptId?: string) => Promise<void> }> = {
    'booking-tag': { label: 'Booking Tag', print: (id) => this.zebraPrintService.printBookingTag(id) },
    'checkin-receipt': { label: 'Check-in Receipt', print: (id) => this.zebraPrintService.printCheckinReceipt(id) },
    'checkin-payment': {
      label: 'Check-in Payment',
      print: (id, receiptId) => receiptId
        ? this.zebraPrintService.printThermalReceipt(receiptId, id)
        : this.zebraPrintService.printCheckinPaymentReceipt(id),
    },
    'completion-payment': { label: 'Checkout Payment', print: (id) => this.zebraPrintService.printCompletionPaymentReceipt(id) },
    'prepaid-payment': { label: 'Pre-paid Receipt', print: (id) => this.zebraPrintService.printPrepaidPaymentReceipt(id) },
  };

  /**
   * Asks Print / Email / (Cancel or Skip) for one document and does what was chosen. When the email
   * is cancelled (button or Esc) or cannot be sent, the same choice is offered again.
   */
  async offerDelivery(booking: DocumentBooking, docType: PrintableDocType, options: DeliveryOptions = {}): Promise<void> {
    const doc = this.docs[docType];
    for (;;) {
      const result = await Swal.fire({
        title: options.title ?? doc.label,
        text: options.text ?? `How would you like to give the ${doc.label.toLowerCase()} to the customer?`,
        icon: options.icon ?? 'question',
        showDenyButton: true,
        showCancelButton: true,
        confirmButtonText: 'Print',
        denyButtonText: 'Email',
        cancelButtonText: options.dismissLabel ?? 'Cancel',
        confirmButtonColor: PRIMARY_COLOR,
        denyButtonColor: '#6c757d',
        allowOutsideClick: false,
      });

      if (result.isConfirmed) {
        await doc.print(booking.id, options.receiptId);
        return;
      }
      if (!result.isDenied) return; // Cancel / Skip
      if (await this.promptAndSendEmail(booking, docType)) return;
      // Email cancelled or failed: back to the choice.
    }
  }

  /**
   * After Check-In Details: records the check-in payment (if one was entered), then offers its
   * receipt, then the check-in receipt. Each prompt: Print / Email / Skip.
   */
  async afterCheckIn(booking: DocumentBooking, payment: CheckinPaymentRequest | null, actorName?: string): Promise<void> {
    if (payment) {
      try {
        const res: any = await firstValueFrom(
          this.apiService.post<any>(`/bookings/${booking.id}/checkin-payment`, { ...payment, actorName }),
        );
        const receiptId: string | undefined = res?.data?.receiptId;
        if (receiptId) {
          await this.offerDelivery(booking, 'checkin-payment', {
            title: 'Check-in payment recorded',
            text: 'How would you like to give the payment receipt to the customer?',
            icon: 'success',
            dismissLabel: 'Skip',
            receiptId,
          });
        }
      } catch {
        this.toast('warning', 'Booking checked in but the check-in payment could not be recorded', 4000);
      }
    }

    await this.offerDelivery(booking, 'checkin-receipt', {
      text: 'How would you like to give the check-in receipt to the customer?',
      icon: 'info',
      dismissLabel: 'Skip',
    });
  }

  /** After the parking place is saved: Print / Email / Skip for the Booking Tag. */
  async afterParked(booking: DocumentBooking): Promise<void> {
    await this.offerDelivery(booking, 'booking-tag', {
      text: 'How would you like to give the booking tag to the customer?',
      icon: 'info',
      dismissLabel: 'Skip',
    });
  }

  /** True when the email was sent; false when it was cancelled or failed. */
  private async promptAndSendEmail(booking: DocumentBooking, docType: PrintableDocType): Promise<boolean> {
    const doc = this.docs[docType];
    const { value: email } = await Swal.fire({
      title: `Email ${doc.label}`,
      input: 'email',
      inputLabel: 'Recipient email address',
      inputValue: booking.email || '',
      inputPlaceholder: 'customer@example.com',
      showCancelButton: true,
      confirmButtonText: 'Send',
      cancelButtonText: 'Cancel',
      confirmButtonColor: PRIMARY_COLOR,
      allowOutsideClick: false,
      inputValidator: (value) => (!value || !EMAIL_PATTERN.test(value.trim()) ? 'Please enter a valid email address' : undefined),
    });
    if (!email) return false;

    try {
      await firstValueFrom(this.apiService.post<{ success: boolean }>(`/bookings/${booking.id}/${docType}/email`, { email: email.trim() }));
      this.toast('success', `${doc.label} emailed successfully`, 3000);
      return true;
    } catch (err: any) {
      await Swal.fire({
        icon: 'error',
        title: `Failed to email ${doc.label.toLowerCase()}`,
        text: err?.error?.error || 'The email could not be sent. You can print it or try another address.',
        confirmButtonText: 'OK',
        confirmButtonColor: PRIMARY_COLOR,
        allowOutsideClick: false,
      });
      return false;
    }
  }

  private toast(icon: 'success' | 'warning' | 'error', title: string, timer: number): void {
    Swal.fire({ toast: true, position: 'top-end', icon, title, showConfirmButton: false, timer, timerProgressBar: true });
  }
}
