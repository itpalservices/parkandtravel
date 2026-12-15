import { Component, Input, Output, EventEmitter, inject } from '@angular/core';
import { CommonModule, CurrencyPipe } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { NgbDropdownModule, NgbModal, NgbTooltipModule } from '@ng-bootstrap/ng-bootstrap';
import { Booking, DateRangeFilter, BookingImageInfo, BookingSortField, BookingSortDirection, ParkExtraFields } from '../../../../shared/models/booking.model';
import { buildTelHref } from '../../../../shared/utils/phone.util';
import { BookingsService } from '../../../../core/services/bookings.service';
import { ApiService } from '../../../../core/services/api.service';
import { UserProfileService } from '../../../../core/services/user-profile.service';
import { ShiftService } from '../../../../core/services/shift.service';
import { ZebraPrintService } from '../../../../core/services/zebra-print.service';
import Swal from 'sweetalert2';
import {
  CAR_PICK_UP_OPTIONS,
  CAR_PICK_UP_OPTIONS_LABELS,
} from '../../../../shared/statics/car-pick-up.model';
import {
  CAR_DROP_OFF_OPTIONS,
  CAR_DROP_OFF_OPTIONS_LABELS,
} from '../../../../shared/statics/car-drop-off.model';
import { RouterModule } from '@angular/router';
import { FormAction } from '../../../../shared/enums/form-action.enum';
import { ImageCarouselComponent } from '../../../../shared/components/image-carousel/image-carousel.component';
import { PRIMARY_COLOR } from '../../../../shared/constants/theme.constants';
import { openParkDetailsModal } from '../park-details-modal/park-details-modal.component';
import { BookingTableColumn, columnsForRole } from './bookings-table-columns';
import { BookingsTableLayoutService } from './bookings-table-layout.service';

export type PrintableDocType = 'booking-tag' | 'checkin-receipt' | 'checkin-payment' | 'completion-payment' | 'prepaid-payment';

@Component({
  selector: 'app-bookings-list',
  standalone: true,
  imports: [CommonModule, NgbDropdownModule, NgbTooltipModule, CurrencyPipe, RouterModule, ImageCarouselComponent],
  templateUrl: './bookings-list.component.html',
  styleUrls: ['./bookings-list.component.scss'],
})
export class BookingsListComponent {
  FormAction = FormAction;
  @Input() bookings: Booking[] = [];
  @Input() currentPage = 1;
  @Input() totalPages = 1;
  @Input() pageNumbers: number[] = [];
  @Input() isAdmin: boolean = false;
  @Input() isDriver: boolean = false;
  @Input() isUser: boolean = false;
  @Input() dateRangeFilter: DateRangeFilter | null = null;
  @Input() sortField: BookingSortField | null = null;
  @Input() sortDirection: BookingSortDirection = 'asc';
  @Output() pageChange = new EventEmitter<number>();
  @Output() bookingDeleted = new EventEmitter<void>();
  @Output() bookingUpdated = new EventEmitter<void>();
  @Output() sortChange = new EventEmitter<BookingSortField>();

  onSortClick(field: BookingSortField): void {
    this.sortChange.emit(field);
  }

  sortIndicator(field: BookingSortField): string {
    if (this.sortField !== field) return '';
    return this.sortDirection === 'asc' ? ' ↑' : ' ↓';
  }

  // Configurable columns (desktop table only; the Actions column is fixed and always first).
  // The layout is changed in the Columns side panel (bookings-columns-panel), opened next to Filters.
  private readonly tableLayout = inject(BookingsTableLayoutService);

  /** The columns the table draws, in the user's saved order. */
  get visibleColumns(): BookingTableColumn[] {
    const layout = this.tableLayout.layout();
    const hidden = new Set(layout.hidden);
    return columnsForRole(layout, this.isAdmin).filter((c) => !hidden.has(c.id));
  }

  showCarousel = false;
  carouselImages: BookingImageInfo[] = [];
  carouselStartIndex = 0;

  constructor(
    private bookingsService: BookingsService,
    private apiService: ApiService,
    private userProfileService: UserProfileService,
    private shiftService: ShiftService,
    private modalService: NgbModal,
    private zebraPrintService: ZebraPrintService,
  ) {
    this.tableLayout.ensureLoaded();
  }

  async reprintCheckinPayment(bookingId: string): Promise<void> {
    await this.zebraPrintService.printCheckinPaymentReceipt(bookingId);
  }

  async reprintCompletionPayment(bookingId: string): Promise<void> {
    await this.zebraPrintService.printCompletionPaymentReceipt(bookingId);
  }

  async reprintCheckinCarReceipt(bookingId: string): Promise<void> {
    await this.zebraPrintService.printCheckinReceipt(bookingId);
  }

  private async printThermalReceipt(receiptId: string, bookingId: string): Promise<void> {
    await this.zebraPrintService.printThermalReceipt(receiptId, bookingId);
  }

  async printPrepaidReceipt(booking: Booking): Promise<void> {
    await this.zebraPrintService.printPrepaidPaymentReceipt(booking.id);
  }

  async printBookingTag(bookingId: string): Promise<void> {
    await this.zebraPrintService.printBookingTag(bookingId);
  }

  private readonly printableDocs: Record<PrintableDocType, { label: string; print: (booking: Booking) => Promise<void>; emailEndpoint: (booking: Booking) => string }> = {
    'booking-tag': { label: 'Booking Tag', print: (b) => this.printBookingTag(b.id), emailEndpoint: (b) => `/bookings/${b.id}/booking-tag/email` },
    'checkin-receipt': { label: 'Check-in Receipt', print: (b) => this.reprintCheckinCarReceipt(b.id), emailEndpoint: (b) => `/bookings/${b.id}/checkin-receipt/email` },
    'checkin-payment': { label: 'Check-in Payment', print: (b) => this.reprintCheckinPayment(b.id), emailEndpoint: (b) => `/bookings/${b.id}/checkin-payment/email` },
    'completion-payment': { label: 'Checkout Payment', print: (b) => this.reprintCompletionPayment(b.id), emailEndpoint: (b) => `/bookings/${b.id}/completion-payment/email` },
    'prepaid-payment': { label: 'Pre-paid Receipt', print: (b) => this.printPrepaidReceipt(b), emailEndpoint: (b) => `/bookings/${b.id}/prepaid-payment/email` },
  };

  async chooseDeliveryMethod(booking: Booking, docType: PrintableDocType): Promise<void> {
    const doc = this.printableDocs[docType];
    const result = await Swal.fire({
      title: doc.label,
      text: `How would you like to receive the ${doc.label.toLowerCase()}?`,
      icon: 'question',
      showDenyButton: true,
      showCancelButton: true,
      confirmButtonText: 'Print',
      denyButtonText: 'Email',
      cancelButtonText: 'Cancel',
      confirmButtonColor: PRIMARY_COLOR,
      denyButtonColor: '#6c757d',
    });

    if (result.isConfirmed) {
      await doc.print(booking);
    } else if (result.isDenied) {
      await this.promptAndSendEmail(booking, docType);
    }
  }

  private async promptAndSendEmail(booking: Booking, docType: PrintableDocType): Promise<void> {
    const doc = this.printableDocs[docType];
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
      inputValidator: (value) => {
        if (!value || !emailRegex.test(value.trim())) {
          return 'Please enter a valid email address';
        }
        return undefined;
      },
    });

    if (!email) return;

    this.apiService.post<{ success: boolean }>(doc.emailEndpoint(booking), { email: email.trim() }).subscribe({
      next: () => {
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'success',
          title: `${doc.label} emailed successfully`,
          showConfirmButton: false,
          timer: 3000,
          timerProgressBar: true,
        });
      },
      error: (err) => {
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title: err.error?.error || `Failed to email ${doc.label.toLowerCase()}`,
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
      },
    });
  }

  /** Customer self-service: opens the PDF directly (no Print/Email chooser — that dialog
   *  only makes sense for staff at a counter with a physical printer). */
  private openPdfBlob(endpoint: string, errorMessage: string): void {
    this.apiService.getBlob(endpoint).subscribe({
      next: (blob) => {
        const url = URL.createObjectURL(blob);
        window.open(url, '_blank');
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      },
      error: () => {
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title: errorMessage,
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
      },
    });
  }

  downloadCheckinPaymentReceipt(booking: Booking): void {
    this.openPdfBlob(`/bookings/${booking.id}/checkin-payment/pdf`, 'Failed to load check-in payment receipt');
  }

  downloadCompletionPaymentReceipt(booking: Booking): void {
    this.openPdfBlob(`/bookings/${booking.id}/completion-payment/pdf`, 'Failed to load checkout payment receipt');
  }

  downloadPrepaidReceipt(booking: Booking): void {
    this.openPdfBlob(`/bookings/${booking.id}/prepaid-payment/pdf`, 'Failed to load pre-paid receipt');
  }

  canHaveImages(booking: Booking): boolean {
    return booking.bookingStatusId === 'bookingStatus_parked' || booking.bookingStatusId === 'bookingStatus_completed';
  }

  /** Admin-only: whether this booking's price was manually reduced by an admin — everyone
   *  else always sees the plain finalPrice, exactly as before this existed. */
  hasManualDiscount(booking: Booking): boolean {
    return this.isAdmin && !!booking.deductedAmount && booking.deductedAmount > 0;
  }

  /** The calculated total before the admin's manual deduction was applied (finalPrice already
   *  has the deduction baked in, so this adds it back for the "before" figure). */
  originalCalculatedPrice(booking: Booking): number {
    return (booking.finalPrice ?? 0) + (booking.deductedAmount ?? 0);
  }

  /** Admin-only: whether part of the price was waived via a check-in discount/complimentary
   *  pair — kept visually distinct from hasManualDiscount, which is a booking-form discount. */
  hasCheckinWaiver(booking: Booking): boolean {
    return this.isAdmin && !!booking.waivedAmount && booking.waivedAmount > 0;
  }

  showParkingNote(booking: Booking, event: MouseEvent): void {
    event.stopPropagation();
    Swal.fire({
      title: 'Parking Note',
      text: booking.parkingComments ?? '',
      icon: 'info',
      confirmButtonText: 'Close',
      confirmButtonColor: PRIMARY_COLOR,
    });
  }

  openEditNoteModal(booking: Booking): void {
    Swal.fire({
      title: 'Edit Note',
      input: 'textarea',
      inputValue: booking.parkingComments ?? '',
      inputPlaceholder: 'Add a note about this booking...',
      inputAttributes: { 'aria-label': 'Booking note' },
      showCancelButton: true,
      confirmButtonText: 'Save',
      cancelButtonText: 'Cancel',
      confirmButtonColor: PRIMARY_COLOR,
    }).then((result) => {
      if (!result.isConfirmed) return;
      const note = (result.value ?? '').trim() || null;
      this.apiService.patch<any>(`/bookings/${booking.id}/notes`, { parkingComments: note }).subscribe({
        next: () => {
          booking.parkingComments = note;
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'success',
            title: 'Note saved',
            showConfirmButton: false,
            timer: 3000,
            timerProgressBar: true,
          });
        },
        error: () => {
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'error',
            title: 'Failed to save note',
            showConfirmButton: false,
            timer: 3000,
            timerProgressBar: true,
          });
        },
      });
    });
  }

  openCarouselForBooking(bookingId: string, event: MouseEvent): void {
    event.stopPropagation();
    this.bookingsService.getBookingImages(bookingId).subscribe({
      next: (response) => {
        if (response.success && response.data.images.length > 0) {
          this.carouselImages = response.data.images;
          this.carouselStartIndex = 0;
          this.showCarousel = true;
        } else {
          Swal.fire({
            icon: 'warning',
            title: 'No photos uploaded for this booking',
            toast: true,
            position: 'top-end',
            showConfirmButton: false,
            timer: 3000,
            timerProgressBar: true,
          });
        }
      },
      error: () => {
        Swal.fire({
          icon: 'error',
          title: 'Failed to load photos',
          toast: true,
          position: 'top-end',
          showConfirmButton: false,
          timer: 3000,
          timerProgressBar: true,
        });
      },
    });
  }

  closeCarousel(): void {
    this.showCarousel = false;
  }

  formatDate(dateString: string): string {
    const date = new Date(dateString);
    return date.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  }

  formatCheckIn(booking: Booking): string {
    const date = new Date(booking.dateFrom);
    const dateStr = date.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
    const time = booking.timeFrom?.slice(0, -3) || '--:--';
    return `${dateStr} ${time}`;
  }

  formatArrival(booking: Booking): string {
    if (!booking.dateTo) return '-';
    const date = new Date(booking.dateTo);
    const dateStr = date.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
    const time = booking.timeTo?.slice(0, -3) || '--:--';
    return `${dateStr} ${time}`;
  }

  formatNullableDateTime(dateTime: string | null): string {
    if (!dateTime) return '';
    const date = new Date(dateTime);
    const dateStr = date.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
    const timeStr = date.toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
    });
    return `${dateStr} ${timeStr}`;
  }

  formatVehicle(booking: Booking): string {
    const parts = [booking.carBrand, booking.carModel].filter(Boolean);
    let result = parts.length > 0 ? parts.join(' ') : 'N/A';
    if (booking.bookingStatusId === 'bookingStatus_parked' && booking.mileageKm != null) {
      result += ` (${booking.mileageKm} km)`;
    }
    return result;
  }

  getTelHref(booking: Booking): string | null {
    return buildTelHref(booking.phoneCode, booking.mobile);
  }

  formatDropOff(option: string | null): string {
    if (!option) return '-';
    switch (option) {
      case CAR_DROP_OFF_OPTIONS.selfDropOff:
        return CAR_DROP_OFF_OPTIONS_LABELS.selfDropOff;
      case CAR_DROP_OFF_OPTIONS.airportPickUp:
        return CAR_DROP_OFF_OPTIONS_LABELS.airportPickUp;
      default:
        return '-';
    }
  }

  formatPickUp(option: string | null): string {
    if (!option) return '-';
    switch (option) {
      case CAR_PICK_UP_OPTIONS.selfPickUp:
        return CAR_PICK_UP_OPTIONS_LABELS.selfPickUp;
      case CAR_PICK_UP_OPTIONS.deliveryToAirport:
        return CAR_PICK_UP_OPTIONS_LABELS.deliveryToAirport;
      default:
        return '-';
    }
  }

  onDelete(booking: Booking): void {
    Swal.fire({
      title: 'Delete Booking',
      text: `Are you sure you want to delete the booking for ${booking.name} ${booking.surname}?`,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonColor: '#dc2626',
      cancelButtonColor: '#6b7280',
      confirmButtonText: 'Yes, delete it',
      cancelButtonText: 'Cancel',
    }).then((result) => {
      if (result.isConfirmed) {
        this.bookingsService.softDelete(booking.id).subscribe({
          next: () => {
            Swal.fire({
              toast: true,
              position: 'top-end',
              icon: 'success',
              title: 'Booking deleted successfully',
              showConfirmButton: false,
              timer: 3000,
              timerProgressBar: true,
            });
            this.bookingDeleted.emit();
          },
          error: (err) => {
            Swal.fire({
              toast: true,
              position: 'top-end',
              icon: 'error',
              title:
                err.error?.error ||
                err.error?.message ||
                'Failed to delete booking. Please try again.',
              showConfirmButton: false,
              timer: 4000,
              timerProgressBar: true,
            });
          },
        });
      }
    });
  }

  onPrevious(): void {
    if (this.currentPage > 1) {
      this.pageChange.emit(this.currentPage - 1);
    }
  }

  onNext(): void {
    if (this.currentPage < this.totalPages) {
      this.pageChange.emit(this.currentPage + 1);
    }
  }

  onPageClick(page: number): void {
    if (page > 0 && page !== this.currentPage) {
      this.pageChange.emit(page);
    }
  }

  isCheckInPast(booking: Booking): boolean {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const checkInDate = new Date(booking.dateFrom);
    checkInDate.setHours(0, 0, 0, 0);
    return checkInDate < today;
  }

  private extractDatePart(dateString: string): string {
    if (!dateString) return '';
    if (dateString.includes('T')) {
      return dateString.split('T')[0];
    }
    if (dateString.length === 10 && dateString.includes('-')) {
      return dateString;
    }
    const date = new Date(dateString);
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  getStatusBadgeClass(status: string | null): string {
    switch (status) {
      case 'Created':
        return 'bg-warning text-dark';
      case 'Parked':
        return 'bg-info';
      case 'Completed':
        return 'bg-success';
      default:
        return 'bg-secondary';
    }
  }

  getPaymentBadgeClass(paymentStatus: string | null): string {
    switch (paymentStatus) {
      case 'paid':
        return 'bg-success';
      case 'partial':
        return 'bg-warning text-dark';
      case 'overpaid':
        return 'bg-info';
      case 'unpaid':
        return 'bg-danger';
      default:
        return '';
    }
  }

  getPaymentBadgeLabel(paymentStatus: string | null): string {
    switch (paymentStatus) {
      case 'paid':
        return 'Paid';
      case 'partial':
        return 'Partial';
      case 'overpaid':
        return 'Overpaid';
      case 'unpaid':
        return 'Unpaid';
      default:
        return '';
    }
  }

  async onStatusChange(booking: Booking, newStatusId: string): Promise<void> {
    const statusLabels: Record<string, string> = {
      bookingStatus_created: 'Created',
      bookingStatus_parked: 'Parked',
      bookingStatus_completed: 'Completed',
    };
    const newStatusLabel = statusLabels[newStatusId] || newStatusId;

    if (newStatusId === 'bookingStatus_parked' || newStatusId === 'bookingStatus_completed') {
      await this.shiftService.ensureShift();
    }

    if (newStatusId === 'bookingStatus_parked') {
      this.showParkPlaceAndImagesModal(booking, newStatusId, newStatusLabel);
    } else if (newStatusId === 'bookingStatus_completed') {
      this.handleCompletedStatus(booking, newStatusId, newStatusLabel);
    } else {
      this.performStatusUpdate(booking, newStatusId, newStatusLabel);
    }
  }

  private async handleCompletedStatus(
    booking: Booking,
    _newStatusId: string,
    _newStatusLabel: string,
  ): Promise<void> {
    // 1. Fetch extra fee estimate
    let extraFee = 0;
    let isLate = false;
    let walleePaymentDate: string | null = null;
    let tbcFinalPrice: number | null = null;
    try {
      const estimateResp: any = await firstValueFrom(
        this.apiService.get<any>(`/bookings/${booking.id}/extra-fee-estimate`)
      );
      extraFee = estimateResp?.data?.extraFee ?? 0;
      isLate = estimateResp?.data?.isLate ?? false;
      walleePaymentDate = estimateResp?.data?.walleePaymentDate ?? null;
      tbcFinalPrice = estimateResp?.data?.tbcFinalPrice ?? null;
    } catch {
      // proceed without extra fee
    }

    // No checkout details (price TBC): checkout is now, so the server prices it from check-in to
    // today. Without that price there's nothing safe to collect, so don't proceed.
    const isTbc = !booking.dateTo;
    if (isTbc && tbcFinalPrice === null) {
      await Swal.fire({
        title: 'Cannot Complete Booking',
        text: 'The check-out details are not set and the price could not be calculated. Please check the parking type of the booking and the price settings.',
        icon: 'error',
        confirmButtonColor: PRIMARY_COLOR,
      });
      return;
    }
    const tbcHtml = isTbc
      ? `<p style="margin-bottom:12px; background:#eff6ff; border:1px solid #bfdbfe; border-radius:8px; padding:10px 12px; color:#1e40af; font-size:13px; line-height:1.5;">Check-out details were not set, so check-out is set to now.<br>Price from check-in to today: <strong>€${tbcFinalPrice!.toFixed(2)}</strong></p>`
      : '';

    // 2. Late checkout prompts — drivers can't waive the extra fee, so they skip the
    // confirmation and go straight to the next step with it applied. Only admins choose.
    let applyExtraFee = false;
    if (isLate && extraFee > 0 && this.isDriver) {
      applyExtraFee = true;
    } else if (isLate && extraFee > 0) {
      const lateResult = await Swal.fire({
        title: 'Late Check-out Detected',
        html: `The actual check-out is later than scheduled.<br>Estimated extra fee: <strong>€${extraFee.toFixed(2)}</strong><br>Do you want to apply it?`,
        icon: 'question',
        showDenyButton: true,
        showCancelButton: false,
        showCloseButton: true,
        confirmButtonText: 'Apply extra fee',
        denyButtonText: 'Skip extra fee',
        confirmButtonColor: PRIMARY_COLOR,
        denyButtonColor: '#6c757d',
        allowOutsideClick: false,
        allowEscapeKey: true,
      });
      if (!lateResult.isConfirmed && !lateResult.isDenied) return;
      applyExtraFee = lateResult.isConfirmed;
    } else if (isLate) {
      const lateConfirm = await Swal.fire({
        title: 'Late Check-out',
        text: 'The actual check-out is later than scheduled. No extra fee will be applied.',
        icon: 'info',
        showCancelButton: false,
        confirmButtonText: 'Proceed',
        confirmButtonColor: PRIMARY_COLOR,
        allowOutsideClick: false,
        allowEscapeKey: false,
      });
      if (!lateConfirm.isConfirmed) return;
    }

    const finalPrice = isTbc ? tbcFinalPrice! : (booking.finalPrice ?? 0);
    const totalAmount = finalPrice - (booking.waivedAmount ?? 0) + (applyExtraFee ? extraFee : 0);
    const walleePaid = booking.walleePaidAmount ?? 0;
    const checkinPaid = (booking.paidAmount ?? 0) - walleePaid;
    const totalAlreadyPaid = booking.paidAmount ?? 0;
    const remainingBalance = parseFloat((totalAmount - totalAlreadyPaid).toFixed(2));
    const walleeDateStr = walleePaymentDate ? new Date(walleePaymentDate).toLocaleDateString() : '';

    // Build prior payments summary for notes
    const priorParts: string[] = [];
    if (walleePaid > 0) priorParts.push(`Pre-paid online via Wallee${walleeDateStr ? ` on ${walleeDateStr}` : ''} (€${walleePaid.toFixed(2)})`);
    if (checkinPaid > 0) priorParts.push(`Paid at check-in: €${checkinPaid.toFixed(2)}`);
    const priorNote = priorParts.join('. ');

    // 3. Payment collection
    let paymentMethod: string;
    let amount: number;
    let notes: string | undefined;
    let isDiscount = false;
    let sendEmail = false;

    if (remainingBalance < -0.001) {
      // Overpaid (e.g. a service was removed after being paid for) — cash refund owed back
      const refundAmount = parseFloat(Math.abs(remainingBalance).toFixed(2));
      paymentMethod = 'refund';
      amount = -refundAmount;
      notes = priorNote
        ? `${priorNote}. Refund issued at checkout: €${refundAmount.toFixed(2)} (Cash).`
        : `Refund issued at checkout: €${refundAmount.toFixed(2)} (Cash).`;
      const confirmResult = await Swal.fire({
        title: 'Confirm Completion',
        html: `${tbcHtml}Booking was overpaid.<br><strong>Refund due: €${refundAmount.toFixed(2)} (Cash)</strong><br>Please return this amount to the customer.`,
        icon: 'warning',
        showCancelButton: true,
        confirmButtonText: 'Complete Booking',
        cancelButtonText: 'Cancel',
        confirmButtonColor: PRIMARY_COLOR,
      });
      if (!confirmResult.isConfirmed) return;
    } else if (remainingBalance <= 0) {
      // Everything already covered — just confirm
      paymentMethod = 'online';
      amount = 0;
      notes = priorNote ? `${priorNote}. No additional payment required.` : 'No additional payment required.';
      const confirmResult = await Swal.fire({
        title: 'Confirm Completion',
        html: `${tbcHtml}Booking is fully paid.<br><strong>Total paid: €${totalAlreadyPaid.toFixed(2)}</strong><br>No additional payment required.`,
        icon: 'info',
        showCancelButton: true,
        confirmButtonText: 'Complete Booking',
        cancelButtonText: 'Cancel',
        confirmButtonColor: PRIMARY_COLOR,
      });
      if (!confirmResult.isConfirmed) return;
    } else {
      // Remaining balance to collect at checkout
      const priorHtml = priorNote
        ? `<p style="margin-bottom:12px; color:#374151; font-size:14px;">${priorNote}.</p>`
        : '';
      // Drivers collect exactly the pre-filled amount — only the payment method is theirs to choose.
      const amountDisabledAttr = this.isDriver ? 'disabled' : '';
      const amountDisabledStyle = this.isDriver ? 'background:#f3f4f6; color:#6b7280; cursor:not-allowed;' : '';
      const discountQuestionHtml = this.isDriver ? '' : `
        <div id="swal-checkout-discount-question" style="display:none; margin-top:10px; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:10px 12px; text-align:left;">
          <div style="font-size:13px; color:#92400e; margin-bottom:8px;">The entered amount is less than the €${remainingBalance.toFixed(2)} remaining balance. Since this is checkout, it must either be raised to the full amount or confirmed as a discount.</div>
          <div class="d-flex gap-3">
            <div class="form-check">
              <input class="form-check-input" type="radio" name="swal-checkout-discount" id="checkout-discount-yes" value="yes">
              <label class="form-check-label" for="checkout-discount-yes">Yes, discount</label>
            </div>
            <div class="form-check">
              <input class="form-check-input" type="radio" name="swal-checkout-discount" id="checkout-discount-no" value="no">
              <label class="form-check-label" for="checkout-discount-no">No</label>
            </div>
          </div>
        </div>`;
      // Card receipts are always emailed; for cash the driver/admin decides (unticked by default).
      const customerEmail = booking.email || '';
      const sendEmailHtml = customerEmail ? `
          <div id="swal-send-email-wrap" class="form-check d-flex justify-content-center gap-2 mb-3">
            <input class="form-check-input" type="checkbox" id="swal-send-email">
            <label class="form-check-label" for="swal-send-email">Email receipt to ${customerEmail}</label>
          </div>` : '';
      const { value: formValues } = await Swal.fire({
        title: 'Collect Payment',
        html: `
          ${tbcHtml}
          ${priorHtml}
          <div class="mb-3">
            <label class="form-label fw-semibold">Amount (€)</label>
            <input id="swal-amount" type="number" step="0.01" min="0" class="swal2-input" value="${remainingBalance.toFixed(2)}" style="width:100%;margin:0; ${amountDisabledStyle}" ${amountDisabledAttr}>
            ${discountQuestionHtml}
          </div>
          <div class="mb-3">
            <label class="form-label fw-semibold">Payment Method</label>
            <div class="d-flex gap-3 justify-content-center mt-2">
              <div class="form-check">
                <input class="form-check-input" type="radio" name="swal-pm" id="pm-cash" value="cash" checked>
                <label class="form-check-label" for="pm-cash">Cash</label>
              </div>
              <div class="form-check">
                <input class="form-check-input" type="radio" name="swal-pm" id="pm-card" value="card">
                <label class="form-check-label" for="pm-card">Card</label>
              </div>
            </div>
          </div>
          ${sendEmailHtml}
        `,
        showCancelButton: true,
        confirmButtonText: 'Complete Booking',
        cancelButtonText: 'Cancel',
        confirmButtonColor: PRIMARY_COLOR,
        didOpen: () => {
          const sendEmailWrap = document.getElementById('swal-send-email-wrap');
          const sendEmailInput = document.getElementById('swal-send-email') as HTMLInputElement | null;
          document.querySelectorAll<HTMLInputElement>('input[name="swal-pm"]').forEach((radio) => {
            radio.addEventListener('change', () => {
              if (!sendEmailWrap || !radio.checked) return;
              const isCash = radio.value === 'cash';
              sendEmailWrap.style.setProperty('display', isCash ? 'flex' : 'none', 'important');
              if (!isCash && sendEmailInput) sendEmailInput.checked = false;
            });
          });
          if (this.isDriver) return;
          const amountInput = document.getElementById('swal-amount') as HTMLInputElement | null;
          const discountQuestion = document.getElementById('swal-checkout-discount-question');
          const updateDiscountVisibility = () => {
            if (!amountInput || !discountQuestion) return;
            const value = parseFloat(amountInput.value || '0');
            const isShort = !isNaN(value) && value < remainingBalance - 0.001;
            discountQuestion.style.display = isShort ? 'block' : 'none';
            if (!isShort) {
              document.querySelectorAll<HTMLInputElement>('input[name="swal-checkout-discount"]').forEach((el) => { el.checked = false; });
            }
          };
          amountInput?.addEventListener('input', updateDiscountVisibility);
        },
        preConfirm: () => {
          const amtEl = document.getElementById('swal-amount') as HTMLInputElement;
          const pmEl = document.querySelector('input[name="swal-pm"]:checked') as HTMLInputElement;
          const enteredAmount = parseFloat(amtEl?.value || '0');
          const selectedMethod = pmEl?.value || 'cash';
          let isDiscount = false;
          if (enteredAmount < remainingBalance - 0.001) {
            const discountChoice = document.querySelector('input[name="swal-checkout-discount"]:checked') as HTMLInputElement | null;
            if (!discountChoice) {
              Swal.showValidationMessage('Please confirm whether the reduced amount is a discount'); return false;
            }
            if (discountChoice.value !== 'yes') {
              Swal.showValidationMessage('At checkout, the amount must either be raised to the full remaining balance or confirmed as a discount'); return false;
            }
            isDiscount = true;
          }
          const sendEmail = selectedMethod === 'cash'
            && (document.getElementById('swal-send-email') as HTMLInputElement | null)?.checked === true;
          return { amount: enteredAmount, paymentMethod: selectedMethod, sendEmail, isDiscount };
        },
      });
      if (!formValues) return;
      amount = formValues.amount;
      paymentMethod = formValues.paymentMethod;
      const pmCap = paymentMethod.charAt(0).toUpperCase() + paymentMethod.slice(1);
      notes = priorNote
        ? `${priorNote}. Collected at checkout: €${amount.toFixed(2)} (${pmCap}).`
        : `Collected at checkout: €${amount.toFixed(2)} (${pmCap}).`;
      isDiscount = !!formValues.isDiscount;
      sendEmail = !!formValues.sendEmail;
    }

    const actorName = this.userProfileService.getDisplayName() || undefined;

    // 4. Call complete endpoint
    this.apiService.post<any>(`/bookings/${booking.id}/complete`, {
      amount,
      paymentMethod,
      isDiscount,
      sendEmail,
      applyExtraFee,
      notes,
      actorName,
    }).subscribe({
      next: (res: any) => {
        booking.bookingStatusId = 'bookingStatus_completed';
        booking.bookingStatus = 'Completed';
        const receiptId = res?.data?.receiptId;
        if (receiptId) {
          Swal.fire({
            icon: 'success',
            title: 'Booking completed successfully',
            text: 'Would you like to print the receipt?',
            confirmButtonText: 'Print Receipt',
            showDenyButton: true,
            denyButtonText: 'Skip',
            denyButtonColor: '#6c757d',
          }).then((r) => {
            if (r.isConfirmed) {
              this.printThermalReceipt(receiptId, booking.id);
            }
            this.bookingUpdated.emit();
          });
        } else {
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'success',
            title: 'Booking completed successfully',
            showConfirmButton: false,
            timer: 3000,
            timerProgressBar: true,
          });
          this.bookingUpdated.emit();
        }
      },
      error: (err) => {
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title: err.error?.error || err.error?.message || 'Failed to complete booking',
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
      },
    });
  }

  private async showParkPlaceAndImagesModal(
    booking: Booking,
    newStatusId: string,
    newStatusLabel: string,
  ): Promise<void> {
    const result = await openParkDetailsModal(
      this.modalService,
      {
        id: booking.id,
        userId: booking.userId,
        email: booking.email,
        finalPrice: booking.finalPrice,
        paidAmount: booking.paidAmount,
        walleePaidAmount: booking.walleePaidAmount,
        plateNo: booking.plateNo,
        carBrandId: booking.carBrandId,
        carModelId: booking.carModelId,
        carColorId: booking.carColorId,
        adults: booking.adults,
      },
      this.isDriver,
    );
    if (!result) return;

    const { parkPlace, extraFields, files, checkinPayment: payment } = result;
    const actorName = this.userProfileService.getDisplayName() || undefined;
    this.performStatusUpdate(booking, newStatusId, newStatusLabel, parkPlace, undefined, extraFields, () => {
      if (payment) {
        this.apiService.post<any>(`/bookings/${booking.id}/checkin-payment`, { ...payment, actorName }).subscribe({
          next: (res: any) => {
            const receiptId = res?.data?.receiptId;
            if (receiptId) {
              Swal.fire({
                icon: 'success',
                title: 'Check-in payment recorded',
                text: 'Would you like to print the receipt?',
                confirmButtonText: 'Print Receipt',
                showDenyButton: true,
                denyButtonText: 'Close',
                denyButtonColor: '#6c757d',
              }).then(async (r) => {
                if (r.isConfirmed) {
                  await this.printThermalReceipt(receiptId, booking.id);
                }
              }).then(() => this.generateAndShowCheckinReceipt(booking.id));
            } else {
              this.generateAndShowCheckinReceipt(booking.id);
            }
          },
          error: () => {
            Swal.fire({ toast: true, position: 'top-end', icon: 'warning', title: 'Booking parked but check-in payment could not be recorded', showConfirmButton: false, timer: 4000, timerProgressBar: true });
            this.generateAndShowCheckinReceipt(booking.id);
          },
        });
      } else {
        this.generateAndShowCheckinReceipt(booking.id);
      }
    });
    if (files.length > 0) {
      this.uploadBookingImages(booking.id, files);
    }
  }

  private uploadBookingImages(bookingId: string, files: File[]): void {
    this.bookingsService.uploadImages(bookingId, files).subscribe({
      next: (response) => {
        if (response.success) {
          if (response.data.urls.length > 0) {
            const booking = this.bookings.find(b => b.id === bookingId);
            if (booking && !booking.thumbnailUrl) {
              booking.thumbnailUrl = response.data.urls[0];
            }
          }
          const uploadedCount = response.data.urls.length;
          const failedCount = response.data.errors.length;
          let message = `${uploadedCount} photo${uploadedCount !== 1 ? 's' : ''} uploaded successfully`;
          if (failedCount > 0) {
            message += `, ${failedCount} failed`;
          }
          Swal.fire({
            icon: failedCount > 0 ? 'warning' : 'success',
            title: 'Photos Uploaded',
            text: message,
            toast: true,
            position: 'top-end',
            showConfirmButton: false,
            timer: 3000,
            timerProgressBar: true,
          });
        }
      },
      error: (error) => {
        console.error('Error uploading images:', error);
        Swal.fire({
          icon: 'error',
          title: 'Upload Failed',
          text: 'Failed to upload vehicle photos. The parking place was saved successfully.',
          toast: true,
          position: 'top-end',
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
      },
    });
  }

  onRevertToCreated(booking: Booking): void {
    Swal.fire({
      title: 'Revert to Created',
      text: 'By making this change, you will lose the parking place details associated with this status. Do you want to continue?',
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Yes, revert',
      cancelButtonText: 'No',
      confirmButtonColor: PRIMARY_COLOR,
      cancelButtonColor: '#6c757d',
    }).then((result) => {
      if (result.isConfirmed) {
        this.performStatusUpdate(booking, 'bookingStatus_created', 'Created');
      }
    });
  }

  private generateAndShowCheckinReceipt(bookingId: string): void {
    Swal.fire({
      icon: 'info',
      title: 'Check-in Receipt',
      text: 'Would you like to print the check-in receipt for the customer?',
      confirmButtonText: 'Print Receipt',
      showDenyButton: true,
      denyButtonText: 'Skip',
      denyButtonColor: '#6c757d',
      confirmButtonColor: PRIMARY_COLOR,
    }).then(async (r) => {
      if (r.isConfirmed) {
        await this.zebraPrintService.printCheckinReceipt(bookingId);
      }
    });
  }

  private performStatusUpdate(
    booking: Booking,
    newStatusId: string,
    newStatusLabel: string,
    parkPlace?: string,
    applyExtraFee?: boolean,
    extraFields?: ParkExtraFields,
    onSuccess?: () => void,
  ): void {
    const actorName = this.userProfileService.getDisplayName() || undefined;
    this.bookingsService
      .updateBookingStatus(booking.id, newStatusId, parkPlace, applyExtraFee, extraFields, actorName)
      .subscribe({
        next: (response) => {
          if (response.success) {
            booking.bookingStatusId = response.data.bookingStatusId;
            booking.bookingStatus = response.data.bookingStatus;
            Swal.fire({
              icon: 'success',
              title: 'Status Updated',
              text: `Booking status changed to "${newStatusLabel}"`,
              toast: true,
              position: 'top-end',
              showConfirmButton: false,
              timer: 3000,
              timerProgressBar: true,
            });
            this.bookingUpdated.emit();
            onSuccess?.();
          }
        },
        error: (error) => {
          console.error('Error updating booking status:', error);
          Swal.fire({
            icon: 'error',
            title: 'Error',
            text: 'Failed to update booking status. Please try again.',
            toast: true,
            position: 'top-end',
            showConfirmButton: false,
            timer: 3000,
            timerProgressBar: true,
          });
        },
      });
  }
}
