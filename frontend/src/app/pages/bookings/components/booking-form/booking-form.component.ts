import { Component, inject, OnInit, OnDestroy, ViewChild, TemplateRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  AbstractControl,
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
  FormsModule,
} from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import {
  NgbDatepickerModule,
  NgbDateStruct,
  NgbCalendar,
  NgbDropdownModule,
  NgbModal,
  NgbModalRef,
} from '@ng-bootstrap/ng-bootstrap';
import { ApiService } from '../../../../core/services/api.service';
import { BookingsService } from '../../../../core/services/bookings.service';
import { FormFieldErrorComponent } from '../../../../shared/components/form-field-error/form-field-error.component';
import { VehicleSelectComponent } from '../../../../shared/components/vehicle-select/vehicle-select.component';
import { UppercaseInputDirective } from '../../../../shared/directives/uppercase-input.directive';
import { TimeInputComponent } from '../../../../shared/components/time-input/time-input.component';
import { Subscription, take, firstValueFrom } from 'rxjs';
import { BookingDetails, ParkingType, ParkingTypesResponse } from '../../../../shared';
import { BookingImageInfo, ParkExtraFields } from '../../../../shared/models/booking.model';
import { PhoneCode } from '../../../../shared/models/phone-codes.model';
import { openCheckInDetailsModal } from '../checkin-details-modal/checkin-details-modal.component';
import { openParkingPlaceModal } from '../parking-place-modal/parking-place-modal.component';
import { BookingDocumentsService } from '../../../../core/services/booking-documents.service';
import {
  CHECK_OUT_NOT_AFTER_CHECK_IN,
  isSameDayCheckOutNotAfterCheckIn,
} from '../../../../shared/utils/booking-dates.util';
import { RoleService, UserRoleInfo } from '../../../../core/services/role.service';
import { UserProfile, Car } from '../../../../shared/models/user-profile.model';
import Swal from 'sweetalert2';
import { AuthService } from '@auth0/auth0-angular';
import { FormAction } from '../../../../shared/enums/form-action.enum';
import {
  AvailabilityService,
  AvailabilityResult,
} from '../../../../core/services/availability.service';
import { UserProfileService } from '../../../../core/services/user-profile.service';
import { ShiftService } from '../../../../core/services/shift.service';
import { ZebraPrintService } from '../../../../core/services/zebra-print.service';
import { PRIMARY_COLOR } from '../../../../shared/constants/theme.constants';
import { ImageCarouselComponent } from '../../../../shared/components/image-carousel/image-carousel.component';

interface UserSearchResponse {
  success: boolean;
  data: {
    found: boolean;
    userId?: string;
    email?: string;
    fullName?: string;
    phone?: string;
    phoneCode?: string;
    discountPercentage?: number | null;
  };
}

enum FormType {
  NewBooking,
  ExistingBooking,
}

/** Checked-In or Parked: the car is at the facility. */
const AT_FACILITY_STATUS_IDS = ['bookingStatus_checkedIn', 'bookingStatus_parked'];

@Component({
  selector: 'app-booking-form',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    FormsModule,
    NgbDatepickerModule,
    NgbDropdownModule,
    FormFieldErrorComponent,
    VehicleSelectComponent,
    ImageCarouselComponent,
    UppercaseInputDirective,
    TimeInputComponent,
  ],
  templateUrl: './booking-form.component.html',
  styleUrls: ['./booking-form.component.scss'],
})
export class BookingFormComponent implements OnInit, OnDestroy {
  private router = inject(Router);
  private calendar = inject(NgbCalendar);
  private apiService = inject(ApiService);
  private fb = inject(FormBuilder);
  private roleService = inject(RoleService);
  private modalService = inject(NgbModal);
  private checkInDateSubscription?: Subscription;

  editEmail: string | null = null;

  @ViewChild('addCarModal') addCarModal!: TemplateRef<unknown>;

  bookingForm!: FormGroup;
  carForm!: FormGroup;
  parkingTypes: ParkingType[] = [];
  phoneCodes: PhoneCode[] = [];
  selectedPhoneCode: PhoneCode | null = null;
  phoneCodeSearch = '';
  washAvailable = false;
  washPrice: number | null = null;
  washServiceEnabled = false;
  returnDetailsEnabled = false;
  deliveryFee: number | null = null;
  airportDeliveryEnabled = true;
  availableAfterDays = 0;
  minCheckInTime = '';

  minDate: NgbDateStruct;
  checkOutMinDate: NgbDateStruct;
  /**
   * Admins may pick past check-in/check-out dates (create and edit). There is no business limit;
   * the datepicker just needs some floor for its month/year navigation.
   */
  private readonly ADMIN_MIN_DATE: NgbDateStruct = { year: 2000, month: 1, day: 1 };

  submitting = false;
  paymentInitiating = false;
  mandatoryPrePayment = false;
  exemptMandatoryPayment = false;
  private availabilityService = inject(AvailabilityService);
  private userProfileService = inject(UserProfileService);
  private shiftService = inject(ShiftService);
  private availabilitySubscription?: Subscription;

  checkingAvailability = false;
  availabilityResult: AvailabilityResult | null = null;
  availabilityError = '';

  isRegularUser = false;
  isAdminOrDriver = false;
  isAdmin = false;
  isDriver = false;
  /** Admin-only: manually deducted from the (already-discounted) calculated total. Default 0. */
  deductedAmount = 0;
  customerDiscountPercentage: number | null = null;
  storedFinalPrice: number | null | undefined = undefined;
  storedPreDeductionPrice: number | null | undefined = undefined;
  userProfile: UserProfile | null = null;
  cars: Car[] = [];
  selectedCar: Car | null = null;
  carsLoading = false;
  profileLoading = false;
  savingCar = false;
  private modalRef: NgbModalRef | null = null;

  searchingUser = false;
  foundUserId: string | null = null;
  userSearched = false;
  pendingFoundUserData: { fullName?: string; phone?: string; phoneCode?: string } | null = null;

  readonly formType: FormType;
  bookingId: string | null = null;
  loadingBooking = false;
  existingBooking: BookingDetails | null = null;

  currentStatusId: string | null = null;
  currentStatusLabel: string | null = null;
  parkPlace: string = '';
  updatingStatus = false;
  /** Checked-In or Parked: the car is with us, so only the return details stay editable. */
  isBookingAtFacility = false;

  /** The parking place exists only once the car is parked. */
  get hasParkingPlace(): boolean {
    return this.currentStatusId === 'bookingStatus_parked';
  }
  bookingImages: BookingImageInfo[] = [];
  showCarousel = false;
  carouselStartIndex = 0;

  private bookingsService = inject(BookingsService);
  private bookingDocuments = inject(BookingDocumentsService);
  private zebraPrintService = inject(ZebraPrintService);

  constructor(
    private authService: AuthService,
    private _activatedRoute: ActivatedRoute,
  ) {
    const [{ path }] = this._activatedRoute.snapshot.url;

    this.formType = path === FormAction.Add ? FormType.NewBooking : FormType.ExistingBooking;

    if (this.formType === FormType.ExistingBooking) {
      this.bookingId = this._activatedRoute.snapshot.paramMap.get('id');
    }

    this.authService.user$.pipe(take(1)).subscribe((user) => {
      if (user) {
        if (!user.email_verified) {
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'warning',
            title: 'Email not verified',
            html: `Please verify your email. <a id="profile-link" href="javascript:void(0)" style="color: ${PRIMARY_COLOR}; font-weight: 500; text-decoration: underline; cursor: pointer;">Go to Profile</a>`,
            showConfirmButton: false,
            timer: 6000,
            timerProgressBar: true,
            didOpen: () => {
              const link = document.getElementById('profile-link');
              if (link) {
                link.addEventListener('click', () => {
                  Swal.close();
                  this.router.navigate(['/admin/user-profile']);
                });
              }
            },
          });
          this.router.navigate(['/bookings']);
        }
      }
    });

    const today = this.calendar.getToday();
    const tomorrow = this.calendar.getNext(today, 'd', 1);
    this.minDate = today;
    // Check-out may be on the check-in day (its time must then be later); it defaults to that day.
    this.checkOutMinDate = today;
    this.initForm(tomorrow, tomorrow);
  }

  private initForm(defaultCheckIn: NgbDateStruct, defaultCheckOut: NgbDateStruct): void {
    this.bookingForm = this.fb.group({
      fullName: ['', [Validators.required, Validators.minLength(2)]],
      email: ['', [Validators.email]],
      phoneCodeId: ['', Validators.required],
      phone: ['', [Validators.required, Validators.pattern(/^[0-9]{6,15}$/)]],
      licensePlate: ['', [Validators.minLength(2)]],
      // Vehicle list ids (all optional when booking).
      vehicleBrandId: [null as string | null],
      vehicleModelId: [null as string | null],
      vehicleColorId: [null as string | null],
      flightNumber: [''],
      checkInDate: [defaultCheckIn, Validators.required],
      checkInTime: ['00:00', Validators.required],
      dropOffOption: [null as string | null, Validators.required],
      checkOutDate: [defaultCheckOut],
      checkOutTime: ['00:00'],
      parkingType: ['', Validators.required],
    });
  }

  ngOnInit(): void {
    this.roleService
      .getUserRole()
      .pipe(take(1))
      .subscribe(() => {
        this.loadParkingTypes();
        this.loadPhoneCodes();
        this.setupCheckInDateListener();
        this.initCarForm();

        if (this.isEditMode && this.bookingId) {
          this.loadBookingDetails();
        } else {
          this.checkUserRole();
        }
      });
  }

  get isEditMode(): boolean {
    return this.formType === FormType.ExistingBooking;
  }

  get isPriceTBC(): boolean {
    return !this.returnDetailsEnabled;
  }

  /**
   * Drivers cannot update a (non-parked) booking whose stored check-in date is already past:
   * the backend rejects it (only admins may). Show that up front instead of failing on submit.
   * Parked bookings save through /parked, which has no such restriction.
   */
  get isDriverBlockedPastBooking(): boolean {
    if (!this.isEditMode || !this.isDriver || this.isAdmin || this.isBookingAtFacility) return false;
    const checkIn = this.existingBooking ? this.parseApiDate(this.existingBooking.dateFrom) : null;
    return !!checkIn && this.compareDates(checkIn, this.calendar.getToday()) < 0;
  }

  get submitButtonLabel(): string {
    if (this.isEditMode) return 'Update Booking';
    if (this.isRegularUser && this.mandatoryPrePayment) return 'Proceed to Payment';
    return 'Create Booking';
  }

  private loadBookingDetails(): void {
    if (!this.bookingId) return;

    this.loadingBooking = true;
    this.apiService.get<BookingDetails>(`/bookings/${this.bookingId}`).subscribe({
      next: (booking) => {
        if (booking.bookingStatusId === 'bookingStatus_completed') {
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'warning',
            title: 'This booking is completed and cannot be edited',
            showConfirmButton: false,
            timer: 4000,
            timerProgressBar: true,
          });
          this.router.navigate(['/admin/bookings']);
          return;
        }

        this.existingBooking = booking;
        this.populateFormWithBookingData(booking);
        this.loadingBooking = false;
        this.checkUserRole();
        this.checkAvailability();
        this.loadBookingImages();
      },
      error: (err) => {
        console.error('Error loading booking:', err);
        this.loadingBooking = false;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title: 'Failed to load booking details',
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
        this.router.navigate(['/admin/bookings']);
      },
    });
  }

  private populateFormWithBookingData(booking: BookingDetails): void {
    this.storedFinalPrice = booking.finalPrice;
    this.storedPreDeductionPrice = booking.finalPrice !== null
      ? booking.finalPrice + (booking.deductedAmount ?? 0)
      : null;
    // Seed from what was actually stored for this booking, not a fresh live lookup — keeps
    // "Before discount" consistent with the frozen storedPreDeductionPrice/storedFinalPrice
    // above even if the customer's live discount setting has since changed. loadUserDiscountById
    // (called later once the user's role is known) may still refresh this to the live value.
    this.customerDiscountPercentage = booking.discountPercentage ?? null;
    const fullName = `${booking.name} ${booking.surname}`.trim();

    const checkInDate = this.parseApiDate(booking.dateFrom);
    const checkOutDate = booking.dateTo ? this.parseApiDate(booking.dateTo) : null;
    const checkInTime = booking.timeFrom ? booking.timeFrom.substring(0, 5) : '00:00';
    const checkOutTime = booking.timeTo ? booking.timeTo.substring(0, 5) : '00:00';

    // Note: pickUpOption is no longer an independent signal here — it's always derived from
    // dropOffOption server-side, so it can't be used to detect whether return details are known.
    const hasReturnDetails = !!(booking.dateTo || booking.returnFlight);
    this.returnDetailsEnabled = hasReturnDetails;

    this.editEmail = booking.email;

    this.bookingForm.patchValue({
      fullName: fullName,
      email: booking.email || '',
      phone: booking.mobile || '',
      licensePlate: booking.plateNo || '',
      vehicleBrandId: booking.carBrandId ?? null,
      vehicleModelId: booking.carModelId ?? null,
      vehicleColorId: booking.carColorId ?? null,
      flightNumber: booking.returnFlight || '',
      checkInDate: checkInDate,
      checkInTime: checkInTime,
      dropOffOption: booking.dropOffOption || 'self_drive',
      checkOutDate: checkOutDate,
      checkOutTime: checkOutTime || '00:00',
      parkingType: booking.parkingTypeId || '',
    }, { emitEvent: false });

    if (hasReturnDetails) {
      this.bookingForm.get('flightNumber')?.setValidators([Validators.required]);
      this.bookingForm.get('checkOutDate')?.setValidators([Validators.required]);
      this.bookingForm.get('checkOutTime')?.setValidators([Validators.required, this.checkOutAfterCheckInValidator]);
      ['flightNumber', 'checkOutDate', 'checkOutTime'].forEach((field) => {
        this.bookingForm.get(field)?.updateValueAndValidity({ emitEvent: false });
      });
    }

    if (checkInDate) {
      this.checkOutMinDate = checkInDate;
    }

    this.washServiceEnabled = booking.washService;

    if (booking.phoneCodeId && this.phoneCodes.length > 0) {
      const matchingCode = this.phoneCodes.find((c) => c.id === booking.phoneCodeId);
      if (matchingCode) {
        this.selectPhoneCode(matchingCode, false);
      }
    }

    if (booking.userId) {
      this.foundUserId = booking.userId;
    }

    this.currentStatusId = booking.bookingStatusId;
    this.currentStatusLabel = booking.bookingStatus;
    this.parkPlace = booking.parkPlace || '';
    this.isBookingAtFacility = AT_FACILITY_STATUS_IDS.includes(booking.bookingStatusId ?? '');

    this.bookingForm.get('fullName')?.disable();
    if (booking.email) {
      this.bookingForm.get('email')?.disable();
    }
    this.bookingForm.get('phone')?.disable();
    this.bookingForm.get('phoneCodeId')?.disable();

    if (this.isBookingAtFacility) {
      this.disableFieldsForParkedBooking();
    }
  }

  private disableFieldsForParkedBooking(): void {
    const allFormFields = Object.keys(this.bookingForm.controls);
    const fieldsToKeepEnabled = ['checkOutDate', 'checkOutTime', 'flightNumber'];

    allFormFields.forEach((field) => {
      if (!fieldsToKeepEnabled.includes(field)) {
        this.bookingForm.get(field)?.disable({ emitEvent: false });
      } else {
        this.bookingForm.get(field)?.enable({ emitEvent: false });
      }
    });
  }

  canToggleWashService(): boolean {
    return (
      this.washAvailable && (!this.isBookingAtFacility || (this.isBookingAtFacility && this.washAvailable))
    );
  }

  toggleReturnDetails(): void {
    this.returnDetailsEnabled = !this.returnDetailsEnabled;
    this.applyReturnDetailsValidators();
  }

  private applyReturnDetailsValidators(): void {
    const returnFields = ['flightNumber', 'checkOutDate', 'checkOutTime'];
    if (this.returnDetailsEnabled) {
      this.bookingForm.get('flightNumber')?.setValidators([Validators.required]);
      this.bookingForm.get('checkOutDate')?.setValidators([Validators.required]);
      this.bookingForm.get('checkOutTime')?.setValidators([Validators.required, this.checkOutAfterCheckInValidator]);
    } else {
      returnFields.forEach((field) => {
        this.bookingForm.get(field)?.clearValidators();
      });
    }
    returnFields.forEach((field) => {
      this.bookingForm.get(field)?.updateValueAndValidity();
    });
  }

  private enableFieldsForNonParkedBooking(): void {
    const fieldsAlwaysDisabled = ['fullName', 'email', 'phone', 'phoneCodeId'];
    const allFormFields = Object.keys(this.bookingForm.controls);

    this.storedFinalPrice = null;
    this.storedPreDeductionPrice = null;
    allFormFields.forEach((field) => {
      if (!fieldsAlwaysDisabled.includes(field)) {
        this.bookingForm.get(field)?.enable({ emitEvent: false });
      }
    });
  }

  getStatusBadgeClass(status: string | null): string {
    switch (status) {
      case 'Created':
        return 'bg-warning text-dark';
      case 'Checked-In':
        return 'bg-checked-in';
      case 'Parked':
        return 'bg-info';
      case 'Completed':
        return 'bg-success';
      default:
        return 'bg-secondary';
    }
  }

  async onStatusChange(newStatusId: string): Promise<void> {
    if (!this.bookingId) return;

    const statusLabels: Record<string, string> = {
      bookingStatus_created: 'Created',
      bookingStatus_checkedIn: 'Checked-In',
      bookingStatus_parked: 'Parked',
      bookingStatus_completed: 'Completed',
    };
    const newStatusLabel = statusLabels[newStatusId] || newStatusId;

    if (newStatusId === 'bookingStatus_checkedIn' || newStatusId === 'bookingStatus_parked' || newStatusId === 'bookingStatus_completed') {
      await this.shiftService.ensureShift();
    }

    if (newStatusId === 'bookingStatus_checkedIn') {
      this.showCheckInDetailsModal(newStatusId, newStatusLabel);
    } else if (newStatusId === 'bookingStatus_parked') {
      this.showParkingPlaceModal(newStatusId, newStatusLabel);
    } else if (newStatusId === 'bookingStatus_completed') {
      this.handleCompletedStatus(newStatusId, newStatusLabel);
    } else {
      this.performStatusUpdate(newStatusId, newStatusLabel);
    }
  }

  private async showCheckInDetailsModal(newStatusId: string, newStatusLabel: string): Promise<void> {
    const bookingId = this.bookingId;
    if (!bookingId) return;
    const b = this.existingBooking;
    const v = this.bookingForm.getRawValue();
    const result = await openCheckInDetailsModal(
      this.modalService,
      {
        id: bookingId,
        userId: b?.userId,
        email: b?.email,
        finalPrice: b?.finalPrice,
        paidAmount: b?.paidAmount,
        walleePaidAmount: b?.walleePaidAmount,
        plateNo: v.licensePlate,
        carBrandId: v.vehicleBrandId,
        carModelId: v.vehicleModelId,
        carColorId: v.vehicleColorId,
        adults: v.adults || (b as any)?.adults || 1,
      },
      this.isDriver,
    );
    if (!result) return;

    const { extraFields, files, checkinPayment } = result;
    const actorName = this.userProfileService.getDisplayName() || undefined;
    this.performStatusUpdate(newStatusId, newStatusLabel, undefined, undefined, extraFields, () => {
      if (files.length > 0) {
        this.uploadBookingImages(bookingId, files);
      }
      this.bookingDocuments.afterCheckIn({ id: bookingId, email: b?.email }, checkinPayment, actorName);
    });
  }

  private async showParkingPlaceModal(newStatusId: string, newStatusLabel: string): Promise<void> {
    const bookingId = this.bookingId;
    if (!bookingId) return;
    const parkPlace = await openParkingPlaceModal(this.modalService, bookingId);
    if (!parkPlace) return;

    this.performStatusUpdate(newStatusId, newStatusLabel, parkPlace, undefined, undefined, () => {
      this.bookingDocuments.afterParked({ id: bookingId, email: this.existingBooking?.email });
    });
  }

  private async openThermalReceipt(receiptId: string, bookingId: string): Promise<void> {
    await this.zebraPrintService.printThermalReceipt(receiptId, bookingId);
  }

  openCarousel(index: number): void {
    this.carouselStartIndex = index;
    this.showCarousel = true;
  }

  closeCarousel(): void {
    this.showCarousel = false;
  }

  private loadBookingImages(): void {
    if (!this.bookingId) return;
    this.bookingsService.getBookingImages(this.bookingId).subscribe({
      next: (response) => {
        if (response.success) {
          this.bookingImages = response.data.images;
        }
      },
      error: (error) => {
        console.error('Error loading booking images:', error);
      },
    });
  }

  private uploadBookingImages(bookingId: string, files: File[]): void {
    this.bookingsService.uploadImages(bookingId, files).subscribe({
      next: (response) => {
        if (response.success) {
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
          this.loadBookingImages();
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

  onParkPlaceFocus(event: FocusEvent): void {
    const input = event.target as HTMLInputElement;
    if (!input.value || !(input.value.length === 5 && input.value[1] === '-')) {
      input.value = '_-___';
      this.parkPlace = '_-___';
    }
  }

  onParkPlaceKeydown(event: KeyboardEvent): void {
    if (event.key === 'Unidentified') return; // mobile IME — handled by onParkPlaceInput
    event.preventDefault();
    const input = event.target as HTMLInputElement;
    const v = input.value;
    const EDITABLE = [0, 2, 3, 4];
    const chars = (v.length === 5 && v[1] === '-') ? v.split('') : '_-___'.split('');
    if (event.key === 'Backspace' || event.key === 'Delete') {
      for (let i = EDITABLE.length - 1; i >= 0; i--) {
        if (chars[EDITABLE[i]] !== '_') { chars[EDITABLE[i]] = '_'; break; }
      }
    } else if (event.key.length === 1) {
      for (const pos of EDITABLE) {
        if (chars[pos] === '_') {
          if (pos === 0 && /[A-Za-z]/.test(event.key)) { chars[0] = event.key.toUpperCase(); }
          else if (pos !== 0 && /[0-9]/.test(event.key)) { chars[pos] = event.key; }
          break;
        }
      }
    }
    input.value = chars.join('');
    this.parkPlace = chars.join('');
  }

  onParkPlaceInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const meaningful = input.value.replace(/[^A-Za-z0-9]/g, '');
    const letter = (meaningful.match(/[A-Za-z]/)?.[0] ?? '').toUpperCase();
    const digits = meaningful.replace(/[^0-9]/g, '').slice(0, 3);
    const formatted = (letter || '_') + '-' + digits.padEnd(3, '_');
    input.value = formatted;
    this.parkPlace = formatted;
  }

  private async handleCompletedStatus(_newStatusId: string, _newStatusLabel: string): Promise<void> {
    if (!this.existingBooking || !this.bookingId) return;

    this.updatingStatus = true;
    let extraFee = 0;
    let isLate = false;
    let tbcFinalPrice: number | null = null;
    try {
      const estimateResp: any = await firstValueFrom(
        this.apiService.get<any>(`/bookings/${this.bookingId}/extra-fee-estimate`)
      );
      extraFee = estimateResp?.data?.extraFee ?? 0;
      isLate = estimateResp?.data?.isLate ?? false;
      tbcFinalPrice = estimateResp?.data?.tbcFinalPrice ?? null;
    } catch {
      // proceed without extra fee
    }
    this.updatingStatus = false;

    // No checkout details (price TBC): checkout is now, so the server prices it from check-in to
    // today. Without that price there's nothing safe to collect, so don't proceed.
    const isTbc = !this.existingBooking.dateTo;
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

    // Drivers can't waive the extra fee, so they skip the confirmation and go straight to
    // the next step with it applied. Only admins choose.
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

    const finalPrice = isTbc ? tbcFinalPrice! : (this.existingBooking.finalPrice ?? 0);
    const totalAmount = finalPrice - (this.existingBooking.waivedAmount ?? 0) + (applyExtraFee ? extraFee : 0);

    let paymentMethod: string;
    let amount: number;
    let notes: string | undefined;
    let isDiscount = false;
    let sendEmail = false;

    const walleePaid = this.existingBooking.walleePaidAmount ?? 0;
    const checkinPaid = (this.existingBooking.paidAmount ?? 0) - walleePaid;
    const totalAlreadyPaid = this.existingBooking.paidAmount ?? 0;
    const remainingBalance = parseFloat((totalAmount - totalAlreadyPaid).toFixed(2));

    const priorParts: string[] = [];
    if (walleePaid > 0) {
      const walleeDate = this.existingBooking.walleePayment?.createdAt
        ? new Date(this.existingBooking.walleePayment.createdAt).toLocaleDateString()
        : '';
      priorParts.push(`Pre-paid online via Wallee${walleeDate ? ` on ${walleeDate}` : ''} (€${walleePaid.toFixed(2)})`);
    }
    if (checkinPaid > 0) priorParts.push(`Paid at check-in: €${checkinPaid.toFixed(2)}`);
    const priorNote = priorParts.join('. ');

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
      const customerEmail = this.existingBooking?.email || '';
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
          let discountConfirmed = false;
          if (enteredAmount < remainingBalance - 0.001) {
            const discountChoice = document.querySelector('input[name="swal-checkout-discount"]:checked') as HTMLInputElement | null;
            if (!discountChoice) {
              Swal.showValidationMessage('Please confirm whether the reduced amount is a discount'); return false;
            }
            if (discountChoice.value !== 'yes') {
              Swal.showValidationMessage('At checkout, the amount must either be raised to the full remaining balance or confirmed as a discount'); return false;
            }
            discountConfirmed = true;
          }
          const sendEmail = selectedMethod === 'cash'
            && (document.getElementById('swal-send-email') as HTMLInputElement | null)?.checked === true;
          return { amount: enteredAmount, paymentMethod: selectedMethod, sendEmail, isDiscount: discountConfirmed };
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
    this.updatingStatus = true;
    this.apiService.post<any>(`/bookings/${this.bookingId}/complete`, {
      amount,
      paymentMethod,
      isDiscount,
      sendEmail,
      applyExtraFee,
      notes,
      actorName,
    }).subscribe({
      next: (res: any) => {
        this.updatingStatus = false;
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
              this.openThermalReceipt(receiptId, this.bookingId!);
            }
            this.router.navigate(['/admin/bookings']);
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
          this.router.navigate(['/admin/bookings']);
        }
      },
      error: (err) => {
        this.updatingStatus = false;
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

  private performStatusUpdate(
    newStatusId: string,
    newStatusLabel: string,
    parkPlace?: string,
    applyExtraFee?: boolean,
    extraFields?: ParkExtraFields,
    onSuccess?: () => void,
  ): void {
    if (!this.bookingId) return;

    this.updatingStatus = true;
    const body: Record<string, any> = {
      bookingStatusId: newStatusId,
    };
    if (parkPlace) body['parkPlace'] = parkPlace;
    if (applyExtraFee !== undefined) body['applyExtraFee'] = applyExtraFee;
    if (extraFields) Object.assign(body, extraFields);

    this.apiService.patch(`/bookings/${this.bookingId}/status`, body).subscribe({
      next: () => {
        this.updatingStatus = false;
        const previousStatusId = this.currentStatusId;
        this.currentStatusId = newStatusId;
        this.currentStatusLabel = newStatusLabel;
        if (parkPlace) this.parkPlace = parkPlace;

        this.isBookingAtFacility = AT_FACILITY_STATUS_IDS.includes(newStatusId);

        if (newStatusId === 'bookingStatus_checkedIn' && previousStatusId === 'bookingStatus_parked') {
          this.parkPlace = '';
        } else if (newStatusId === 'bookingStatus_checkedIn') {
          // Reflect the vehicle details entered in the Check-In Details modal.
          const vehicleUpdates: Record<string, string | null> = {};
          if (extraFields?.plateNo !== undefined) vehicleUpdates['licensePlate'] = extraFields.plateNo;
          if (extraFields?.carBrandId !== undefined) vehicleUpdates['vehicleBrandId'] = extraFields.carBrandId;
          if (extraFields?.carModelId !== undefined) vehicleUpdates['vehicleModelId'] = extraFields.carModelId;
          if (extraFields?.carColorId !== undefined) vehicleUpdates['vehicleColorId'] = extraFields.carColorId;
          this.bookingForm.patchValue(vehicleUpdates, { emitEvent: false });
          this.disableFieldsForParkedBooking();
        } else if (newStatusId === 'bookingStatus_created') {
          this.parkPlace = '';
          this.enableFieldsForNonParkedBooking();
          this.applyAirportDeliveryState();
        }

        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'success',
          title: `Status updated to ${newStatusLabel}`,
          showConfirmButton: false,
          timer: 3000,
          timerProgressBar: true,
        });
        onSuccess?.();
      },
      error: (err) => {
        this.updatingStatus = false;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title: err.error?.error || err.error?.message || 'Failed to update status',
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
      },
    });
  }

  onRevertStatus(targetStatusId: 'bookingStatus_created' | 'bookingStatus_checkedIn'): void {
    if (!this.bookingId) return;
    const toCreated = targetStatusId === 'bookingStatus_created';

    Swal.fire({
      title: toCreated ? 'Revert to Created?' : 'Revert to Checked-In?',
      html: toCreated
        ? 'This will change the booking status back to <strong>Created</strong>.<br><br><small class="text-muted">Note: The check-in details (km, keys, comments, parking place and check-in payment) will be cleared.</small>'
        : 'This will change the booking status back to <strong>Checked-In</strong>.<br><br><small class="text-muted">Note: The parking place will be cleared. The check-in details stay.</small>',
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Yes, revert',
      cancelButtonText: 'Cancel',
      confirmButtonColor: PRIMARY_COLOR,
    }).then((result) => {
      if (result.isConfirmed) {
        this.performStatusUpdate(targetStatusId, toCreated ? 'Created' : 'Checked-In');
      }
    });
  }

  private parseApiDate(dateStr: string): NgbDateStruct | null {
    if (!dateStr) return null;
    const parts = dateStr.split('-');
    if (parts.length !== 3) return null;
    return {
      year: parseInt(parts[0], 10),
      month: parseInt(parts[1], 10),
      day: parseInt(parts[2], 10),
    };
  }

  private initCarForm(): void {
    this.carForm = this.fb.group({
      carBrandId: [null as string | null, Validators.required],
      carModelId: [null as string | null, Validators.required],
      carColorId: [null as string | null, Validators.required],
      plateNo: ['', [Validators.required, Validators.minLength(2)]],
    });
  }

  private checkUserRole(): void {
    this.roleService.getUserRole().subscribe({
      next: (roleInfo: UserRoleInfo) => {
        this.isRegularUser = roleInfo.isUser;
        this.isAdminOrDriver = roleInfo.isAdmin || roleInfo.isDriver;
        this.isAdmin = roleInfo.isAdmin;
        this.isDriver = roleInfo.isDriver;
        if (this.isAdmin) {
          this.minDate = this.ADMIN_MIN_DATE;
          this.updateMinCheckInTime();
        }
        this.applyAvailableAfterRestriction();
        if (this.isAdmin && this.isEditMode && this.existingBooking) {
          this.deductedAmount = this.existingBooking.deductedAmount ?? 0;
        }

        if (this.isRegularUser) {
          this.loadUserProfile();
          this.loadUserCars();
          this.loadExemptionStatus();
        } else if (this.isAdminOrDriver) {
          this.initAdminDriverForm();
          if (this.isEditMode && this.foundUserId) {
            this.loadFoundUserCars(this.existingBooking?.plateNo || undefined);
            this.loadUserDiscountById(this.foundUserId);
          }
        }
      },
    });
  }

  private initAdminDriverForm(): void {
    this.bookingForm.get('fullName')?.disable();
  }

  private applyFoundUserData(
    data: {
      email?: string;
      fullName?: string;
      phone?: string;
      phoneCode?: string;
    },
    source: 'email' | 'phone' = 'email',
  ): void {
    if (source === 'phone' && data.email) {
      this.bookingForm.patchValue({ email: data.email });
      this.bookingForm.get('email')?.disable();
    }

    if (data.fullName) {
      this.bookingForm.patchValue({ fullName: data.fullName });
      this.bookingForm.get('fullName')?.disable();
    } else {
      this.bookingForm.get('fullName')?.enable();
    }

    if (source === 'email') {
      if (data.phone) {
        this.bookingForm.patchValue({ phone: data.phone });
        this.bookingForm.get('phone')?.disable();
      } else {
        this.bookingForm.get('phone')?.enable();
      }
    }

    if (data.phoneCode) {
      if (this.phoneCodes.length > 0) {
        const matchingCode = this.phoneCodes.find((c) => c.phoneCode === data.phoneCode);
        if (matchingCode) {
          this.selectPhoneCode(matchingCode, true);
        } else {
          this.bookingForm.get('phoneCodeId')?.enable();
        }
        this.pendingFoundUserData = null;
      } else {
        this.pendingFoundUserData = data;
        this.bookingForm.get('phoneCodeId')?.enable();
      }
    } else {
      this.bookingForm.get('phoneCodeId')?.enable();
      this.pendingFoundUserData = null;
    }

    if (this.foundUserId) {
      this.loadFoundUserCars();
    }
  }

  onEmailBlur(): void {
    if (!this.isAdminOrDriver) return;

    const emailControl = this.bookingForm.get('email');
    const email = emailControl?.value?.trim().toLowerCase();

    if (this.isEditMode && this.editEmail == "" && email == "") {
      return;
    }

    if (!email) {
      this.resetAdminSearch();
      return;
    }

    if (!emailControl || emailControl.invalid) {
      return;
    }

    this.searchingUser = true;
    this.userSearched = false;

    this.apiService
      .get<UserSearchResponse>(`/user/search?email=${encodeURIComponent(email)}`)
      .subscribe({
        next: (response) => {
          this.searchingUser = false;
          this.userSearched = true;

          if (response.success && response.data.found) {
            this.foundUserId = response.data.userId || null;
            this.customerDiscountPercentage = response.data.discountPercentage ?? null;
            this.applyFoundUserData(response.data, 'email');
          } else {
            this.clearFoundUser();
          }
        },
        error: () => {
          this.searchingUser = false;
          this.userSearched = true;
          this.clearFoundUser();
        },
      });
  }

  onPhoneBlur(): void {
    if (!this.isAdminOrDriver) return;

    const phoneControl = this.bookingForm.get('phone');
    const phone = phoneControl?.value?.trim();

    if (!phone) {
      this.resetAdminSearch();
      return;
    }

    if (this.foundUserId) return;

    if (!this.selectedPhoneCode) return;

    this.searchingUser = true;
    this.userSearched = false;

    const params = `phone=${encodeURIComponent(phone)}&phoneCode=${encodeURIComponent(this.selectedPhoneCode.phoneCode)}`;
    this.apiService.get<UserSearchResponse>(`/user/search?${params}`).subscribe({
      next: (response) => {
        this.searchingUser = false;
        this.userSearched = true;

        if (response.success && response.data.found) {
          this.foundUserId = response.data.userId || null;
          this.customerDiscountPercentage = response.data.discountPercentage ?? null;
          this.applyFoundUserData(response.data, 'phone');
        } else {
          this.clearFoundUser('phone');
        }
      },
      error: () => {
        this.searchingUser = false;
        this.userSearched = true;
        this.clearFoundUser('phone');
      },
    });
  }

  private resetAdminSearch(): void {
    this.foundUserId = null;
    this.customerDiscountPercentage = null;
    this.cars = [];
    this.selectedCar = null;
    this.searchingUser = false;
    this.userSearched = false;
    this.bookingForm.get('email')?.enable();
    this.bookingForm.get('email')?.reset();
    this.bookingForm.get('phone')?.enable();
    this.bookingForm.get('phone')?.reset();
    this.bookingForm.get('phoneCodeId')?.enable();
    this.bookingForm.get('fullName')?.enable();
    this.bookingForm.get('fullName')?.reset();
    this.enableVehicleFields();
  }

  private clearFoundUser(source: 'email' | 'phone' = 'email'): void {
    this.foundUserId = null;
    this.customerDiscountPercentage = null;
    this.cars = [];
    this.selectedCar = null;
    this.bookingForm.get('fullName')?.enable();
    if (source === 'email') {
      this.bookingForm.get('phone')?.enable();
      this.bookingForm.get('phoneCodeId')?.enable();
    }
    this.enableVehicleFields();
  }

  private enableVehicleFields(): void {
    this.bookingForm.get('vehicleBrandId')?.enable();
    this.bookingForm.get('vehicleModelId')?.enable();
    this.bookingForm.get('vehicleColorId')?.enable();
    this.bookingForm.get('licensePlate')?.enable();
  }

  private loadExemptionStatus(): void {
    this.apiService.get<{ success: boolean; data: { exemptMandatoryPayment: boolean } }>('/user/me/settings').subscribe({
      next: (res) => {
        this.exemptMandatoryPayment = res.data?.exemptMandatoryPayment ?? false;
      },
      error: () => {
        this.exemptMandatoryPayment = false;
      },
    });
  }

  private loadUserProfile(): void {
    this.profileLoading = true;
    this.apiService.get<{ success: boolean; data: UserProfile }>('/user/profile').subscribe({
      next: (response) => {
        if (response.success) {
          this.userProfile = response.data;
          this.fillUserProfileFields();
        }
        this.profileLoading = false;
      },
      error: () => {
        this.profileLoading = false;
      },
    });
  }

  private fillUserProfileFields(): void {
    if (!this.userProfile) return;

    this.customerDiscountPercentage = this.userProfile.discountPercentage ?? null;

    const fullName = `${this.userProfile.name} ${this.userProfile.surname}`.trim();

    if (fullName) {
      this.bookingForm.patchValue({ fullName });
      this.bookingForm.get('fullName')?.disable();
    }

    if (this.userProfile.email) {
      this.bookingForm.patchValue({ email: this.userProfile.email });
      this.bookingForm.get('email')?.disable();
    }

    if (this.userProfile.phone) {
      this.bookingForm.patchValue({ phone: this.userProfile.phone });
      this.bookingForm.get('phone')?.disable();
    }

    if (this.userProfile.phoneCode && this.phoneCodes.length > 0) {
      const matchingCode = this.phoneCodes.find((c) => c.phoneCode === this.userProfile!.phoneCode);
      if (matchingCode) {
        this.selectPhoneCode(matchingCode, true);
      }
    }
  }

  private loadUserCars(): void {
    this.carsLoading = true;
    this.apiService.get<{ success: boolean; data: Car[] }>('/cars').subscribe({
      next: (response) => {
        if (response.success) {
          this.cars = response.data;
          if (this.cars.length > 0) {
            if (this.isEditMode && this.existingBooking) {
              const matchingCar = this.cars.find(
                (car) => car.plateNo === this.existingBooking!.plateNo,
              );
              if (matchingCar) {
                this.selectCar(matchingCar);
              } else {
                this.selectCar(this.cars[0]);
              }
            } else {
              this.selectCar(this.cars[0]);
            }
          }
        }
        this.carsLoading = false;
      },
      error: () => {
        this.carsLoading = false;
      },
    });
  }

  private loadFoundUserCars(matchPlateNo?: string): void {
    if (!this.foundUserId) return;
    this.carsLoading = true;
    this.apiService
      .get<{
        success: boolean;
        data: Car[];
      }>(`/cars?userId=${encodeURIComponent(this.foundUserId)}`)
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.cars = response.data;
            if (this.cars.length > 0) {
              const matchingCar = matchPlateNo
                ? this.cars.find((car) => car.plateNo === matchPlateNo)
                : null;
              this.selectCar(matchingCar || this.cars[0]);
            }
          }
          this.carsLoading = false;
        },
        error: () => {
          this.carsLoading = false;
        },
      });
  }

  private loadUserDiscountById(userId: string): void {
    this.apiService
      .get<{ success: boolean; data: { discountPercentage: number | null } }>(`/user/${userId}/discount`)
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.customerDiscountPercentage = response.data.discountPercentage;
          }
        },
        error: () => {},
      });
  }

  selectCar(car: Car): void {
    this.selectedCar = car;
    this.bookingForm.patchValue({
      vehicleBrandId: car.carBrandId,
      vehicleModelId: car.carModelId,
      vehicleColorId: car.carColorId,
      licensePlate: car.plateNo,
    });

    this.bookingForm.get('vehicleBrandId')?.disable();
    this.bookingForm.get('vehicleModelId')?.disable();
    this.bookingForm.get('vehicleColorId')?.disable();
    this.bookingForm.get('licensePlate')?.disable();
  }

  openAddCarModal(): void {
    this.carForm.reset();
    this.modalRef = this.modalService.open(this.addCarModal, {
      centered: true,
      backdrop: 'static',
    });
  }

  closeModal(): void {
    this.modalRef?.close();
    this.modalRef = null;
  }

  saveNewCar(): void {
    if (this.carForm.invalid) {
      Object.values(this.carForm.controls).forEach((control) => {
        control.markAsTouched();
      });
      return;
    }

    this.savingCar = true;
    const carData = { ...this.carForm.value };
    if (this.isAdminOrDriver && this.foundUserId) {
      carData.userId = this.foundUserId;
    }

    this.apiService.post<{ success: boolean; data: Car }>('/cars', carData).subscribe({
      next: (response) => {
        if (response.success) {
          this.cars.push(response.data);
          this.selectCar(response.data);
          this.closeModal();
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'success',
            title: 'Car added successfully',
            showConfirmButton: false,
            timer: 3000,
            timerProgressBar: true,
          });
        }
        this.savingCar = false;
      },
      error: (err) => {
        this.savingCar = false;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title: err.error?.message || 'Failed to add car',
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
      },
    });
  }

  hasCarFormError(fieldName: string): boolean {
    const control = this.carForm.get(fieldName);
    return control ? control.invalid && (control.dirty || control.touched) : false;
  }

  ngOnDestroy(): void {
    this.checkInDateSubscription?.unsubscribe();
    this.availabilitySubscription?.unsubscribe();
  }

  private setupCheckInDateListener(): void {
    this.checkInDateSubscription = this.bookingForm
      .get('checkInDate')
      ?.valueChanges.subscribe((checkInDate: NgbDateStruct | null) => {
        if (checkInDate) {
          // Same-day check-out is allowed: keep check-out on or after the check-in day.
          this.checkOutMinDate = checkInDate;
          const checkOutDate = this.bookingForm.get('checkOutDate')?.value;
          if (checkOutDate && this.compareDates(checkOutDate, checkInDate) < 0) {
            this.bookingForm.patchValue({ checkOutDate: checkInDate });
          }
          this.updateMinCheckInTime();
          this.checkAvailability();
          this.storedFinalPrice = null;
          this.storedPreDeductionPrice = null;
        }
      });

    this.bookingForm.get('checkOutDate')?.valueChanges.subscribe(() => {
      this.storedFinalPrice = null;
      this.storedPreDeductionPrice = null;
    });

    // The check-out time rule depends on the dates and the check-in time: re-check it when they change.
    ['checkInDate', 'checkInTime', 'checkOutDate'].forEach((field) => {
      this.bookingForm.get(field)?.valueChanges.subscribe(() => {
        this.bookingForm.get('checkOutTime')?.updateValueAndValidity({ emitEvent: false });
      });
    });

    this.bookingForm.get('parkingType')?.valueChanges.subscribe(() => {
      this.storedFinalPrice = null;
      this.storedPreDeductionPrice = null;
    });

    this.bookingForm.get('dropOffOption')?.valueChanges.subscribe(() => {
      this.storedFinalPrice = null;
      this.storedPreDeductionPrice = null;
    });
  }

  private applyAvailableAfterRestriction(): void {
    if (!this.isRegularUser || this.isEditMode || this.availableAfterDays === 0) return;

    const today = this.calendar.getToday();
    const newMinDate = this.calendar.getNext(today, 'd', this.availableAfterDays);
    this.minDate = newMinDate;
    this.checkOutMinDate = newMinDate;

    const currentCheckIn = this.bookingForm.get('checkInDate')?.value;
    if (!currentCheckIn || this.compareDates(currentCheckIn, newMinDate) < 0) {
      this.bookingForm.patchValue({
        checkInDate: newMinDate,
        checkOutDate: newMinDate,
      });
    }

    const now = new Date();
    const currentTime = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
    this.bookingForm.patchValue({ checkInTime: currentTime });

    this.updateMinCheckInTime();
  }

  private updateMinCheckInTime(): void {
    if (this.isAdmin || this.availableAfterDays === 0) {
      this.minCheckInTime = '';
      return;
    }
    const selectedDate = this.bookingForm.get('checkInDate')?.value;
    if (!selectedDate) {
      this.minCheckInTime = '';
      return;
    }
    const minD = this.minDate;
    if (
      selectedDate.year === minD.year &&
      selectedDate.month === minD.month &&
      selectedDate.day === minD.day
    ) {
      const now = new Date();
      this.minCheckInTime = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
    } else {
      this.minCheckInTime = '';
    }
  }

  checkAvailability(): void {
    const checkInDate = this.bookingForm.get('checkInDate')?.value;
    const checkOutDate = this.bookingForm.get('checkOutDate')?.value;
    const parkingType = this.bookingForm.get('parkingType')?.value;

    if (!checkInDate || !checkOutDate || !parkingType) {
      this.availabilityResult = null;
      return;
    }

    const dateFrom = this.formatDateForApi(checkInDate);
    const dateTo = this.formatDateForApi(checkOutDate);

    this.checkingAvailability = true;
    this.availabilityError = '';
    this.availabilitySubscription?.unsubscribe();

    const excludeBookingId = this.isEditMode && this.bookingId ? this.bookingId : undefined;

    this.availabilitySubscription = this.availabilityService
      .checkAvailability(dateFrom, dateTo, parkingType, excludeBookingId)
      .subscribe({
        next: (result) => {
          this.checkingAvailability = false;
          this.availabilityResult = result;
          if (!result.available) {
            this.availabilityError =
              result.message || 'No parking spots available for the selected dates';
          }
        },
        error: () => {
          this.checkingAvailability = false;
          this.availabilityResult = null;
          this.availabilityError = 'Failed to check availability';
        },
      });
  }

  onCheckOutDateChange(): void {
    this.checkAvailability();
  }

  onParkingTypeChange(): void {
    this.checkAvailability();
  }

  formatDate(date: NgbDateStruct | null): string {
    if (!date) return '';
    const day = date.day.toString().padStart(2, '0');
    const month = date.month.toString().padStart(2, '0');
    return `${day}/${month}/${date.year}`;
  }

  loadParkingTypes(): void {
    this.apiService.get<ParkingTypesResponse>('/parking-types').subscribe({
      next: (response) => {
        this.parkingTypes = response.parkingTypes;
        this.washAvailable = response.washAvailable;
        this.washPrice = response.washPrice;
        this.deliveryFee = response.deliveryFee;
        this.mandatoryPrePayment = response.mandatoryPrePayment ?? false;
        this.airportDeliveryEnabled = response.airportDeliveryEnabled ?? true;
        this.availableAfterDays = response.availableAfter ?? 0;
        this.applyAirportDeliveryState();
        this.applyAvailableAfterRestriction();

        if (!this.isEditMode) {
          this.returnDetailsEnabled = response.returnDetailsDefaultEnabled ?? false;
          this.applyReturnDetailsValidators();
        }

        if (this.existingBooking?.parkingTypeId) {
          this.bookingForm.patchValue({ parkingType: this.existingBooking.parkingTypeId }, { emitEvent: false });
        } else if (!this.isEditMode && response.parkingTypes.length > 0) {
          this.bookingForm.patchValue({ parkingType: response.defaultParkingTypeId ?? response.parkingTypes[0].id });
          this.checkAvailability();
        }
      },
      error: () => {
        this.parkingTypes = [
          { id: 'parkingType_covered', name: 'Covered', pricePerDay: null, priceIncrements: null },
          { id: 'parkingType_uncovered', name: 'Un Covered', pricePerDay: null, priceIncrements: null },
        ];
        this.washAvailable = false;
        this.washPrice = null;
        if (!this.isEditMode) {
          this.bookingForm.patchValue({ parkingType: 'parkingType_covered' });
          this.checkAvailability();
        }
      },
    });
  }

  private applyAirportDeliveryState(): void {
    const dropOff = this.bookingForm.get('dropOffOption');
    if (!this.airportDeliveryEnabled) {
      dropOff?.setValue('self_drive', { emitEvent: false });
      dropOff?.disable({ emitEvent: false });
    } else {
      dropOff?.enable({ emitEvent: false });
    }
  }

  toggleWashService(): void {
    this.washServiceEnabled = !this.washServiceEnabled;
    this.storedFinalPrice = null;
    this.storedPreDeductionPrice = null;
  }

  getSelectedParkingType(): ParkingType | undefined {
    const selectedId = this.bookingForm.get('parkingType')?.value;
    return this.parkingTypes.find((t) => t.id === selectedId);
  }

  calculateDays(): number {
    if (!this.returnDetailsEnabled) return 0;
    const checkIn = this.bookingForm.get('checkInDate')?.value;
    const checkOut = this.bookingForm.get('checkOutDate')?.value;
    if (!checkIn || !checkOut) return 0;
    const checkInDate = new Date(checkIn.year, checkIn.month - 1, checkIn.day);
    const checkOutDate = new Date(checkOut.year, checkOut.month - 1, checkOut.day);
    const diffTime = checkOutDate.getTime() - checkInDate.getTime();
    // Inclusive: every calendar date the car is parked counts (06→08 = 3 days, same day = 1).
    // Math.round, not ceil: local dates span 23h/25h across DST changes.
    const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));
    return Math.max(diffDays + 1, 1);
  }

  get hasDeliveryFee(): boolean {
    if (this.deliveryFee === null) return false;
    const dropOff = this.bookingForm.get('dropOffOption')?.value;
    return dropOff === 'airport_pickup';
  }

  calculateProgressivePrice(basePrice: number, days: number, increments: number[] | null): number {
    let price = basePrice;
    for (let day = 2; day <= days; day++) {
      const idx = day - 2;
      const increment = increments && increments.length > 0
        ? (idx < increments.length ? increments[idx] : increments[increments.length - 1])
        : 0;
      price += increment;
    }
    return price;
  }

  calculateTotalPrice(): number | null {
    const parkingType = this.getSelectedParkingType();
    if (!parkingType || parkingType.pricePerDay === null) return null;
    const days = this.calculateDays();
    let total = this.calculateProgressivePrice(parkingType.pricePerDay, days, parkingType.priceIncrements);
    if (this.washServiceEnabled && this.washPrice !== null) {
      total += this.washPrice;
    }
    if (this.hasDeliveryFee && this.deliveryFee !== null) {
      total += this.deliveryFee;
    }
    return total;
  }

  applyDiscount(price: number | null): number | null {
    if (price === null) return null;
    if (!this.customerDiscountPercentage || this.customerDiscountPercentage <= 0) return price;
    return Math.round(price * (1 - this.customerDiscountPercentage / 100) * 100) / 100;
  }

  displayedFinalPrice(): number | null {
    if (this.isEditMode && this.storedFinalPrice !== null && this.storedFinalPrice !== undefined) {
      return this.storedFinalPrice;
    }
    return this.applyDiscount(this.calculateTotalPrice());
  }

  /** The calculated (discount-applied) total *before* the admin's manual deduction. For an
   *  unchanged existing booking this is reconstructed from what was actually stored last time
   *  (finalPrice + deductedAmount) rather than recalculated live, mirroring displayedFinalPrice's
   *  own "don't silently reprice an untouched booking" behavior. */
  adminBaseTotal(): number | null {
    if (this.isEditMode && this.storedPreDeductionPrice !== null && this.storedPreDeductionPrice !== undefined) {
      return this.storedPreDeductionPrice;
    }
    return this.applyDiscount(this.calculateTotalPrice());
  }

  /** The calculated total *before* the customer discount is applied. Derived by inverting the
   *  discount off of adminBaseTotal()/displayedFinalPrice's own base, rather than recalculated
   *  independently — so it can never drift from the "Calculated"/final figures shown next to it
   *  (e.g. if pricing settings changed since this booking was made). Falls back to the plain live
   *  total when nothing is frozen yet (new booking, or a price-affecting field just changed),
   *  matching what was already shown there before. */
  beforeDiscountTotal(): number | null {
    if (!this.isEditMode || this.storedPreDeductionPrice === null || this.storedPreDeductionPrice === undefined) {
      return this.calculateTotalPrice();
    }
    if (!this.customerDiscountPercentage || this.customerDiscountPercentage <= 0) {
      return this.storedPreDeductionPrice;
    }
    return Math.round((this.storedPreDeductionPrice / (1 - this.customerDiscountPercentage / 100)) * 100) / 100;
  }

  /** Upper bound for the deduction input — can't deduct more than the base total. */
  adminMaxDeduction(): number {
    return this.adminBaseTotal() ?? 0;
  }

  /** The actual amount to charge once the admin's manual deduction is applied — never negative. */
  adminDisplayedTotal(): number | null {
    const base = this.adminBaseTotal();
    if (base === null) return null;
    return Math.max(0, Math.round((base - this.deductedAmount) * 100) / 100);
  }

  loadPhoneCodes(): void {
    this.apiService.get<PhoneCode[]>('/phone-codes').subscribe({
      next: (codes) => {
        this.phoneCodes = codes;

        if (this.existingBooking?.phoneCodeId) {
          const matchingCode = codes.find((c) => c.id === this.existingBooking!.phoneCodeId);
          if (matchingCode) {
            this.selectPhoneCode(matchingCode, true);
          }
          return;
        }

        if (this.pendingFoundUserData?.phoneCode) {
          const matchingCode = codes.find(
            (c) => c.phoneCode === this.pendingFoundUserData!.phoneCode,
          );
          if (matchingCode) {
            this.selectPhoneCode(matchingCode, true);
          }
          this.pendingFoundUserData = null;
          return;
        }

        if (this.userProfile?.phoneCode) {
          const matchingCode = codes.find((c) => c.phoneCode === this.userProfile!.phoneCode);
          if (matchingCode) {
            this.selectPhoneCode(matchingCode, true);
            return;
          }
        }

        if (!this.isEditMode) {
          const cyprusCode = codes.find((c) => c.isoCode === 'CY');
          if (cyprusCode) {
            this.selectPhoneCode(cyprusCode);
          } else if (codes.length > 0) {
            this.selectPhoneCode(codes[0]);
          }
        }
      },
      error: () => {
        this.phoneCodes = [{ id: 'default', isoCode: 'CY', phoneCode: '+357' }];
        if (!this.isEditMode) {
          this.selectPhoneCode(this.phoneCodes[0]);
        }
      },
    });
  }

  selectPhoneCode(code: PhoneCode, disableAfter = false): void {
    this.selectedPhoneCode = code;
    this.bookingForm.patchValue({ phoneCodeId: code.id });
    if (disableAfter) {
      this.bookingForm.get('phoneCodeId')?.disable();
    }
    this.phoneCodeSearch = '';
  }

  getFlagUrl(isoCode: string): string {
    return `https://flagcdn.com/w40/${isoCode.toLowerCase()}.png`;
  }

  get filteredPhoneCodes(): PhoneCode[] {
    if (!this.phoneCodeSearch.trim()) {
      return this.phoneCodes;
    }
    const search = this.phoneCodeSearch.toLowerCase().trim();
    return this.phoneCodes.filter(
      (code) => code.isoCode.toLowerCase().includes(search) || code.phoneCode.includes(search),
    );
  }

  private compareDates(date1: NgbDateStruct, date2: NgbDateStruct): number {
    if (date1.year !== date2.year) return date1.year - date2.year;
    if (date1.month !== date2.month) return date1.month - date2.month;
    return date1.day - date2.day;
  }

  isDateDisabled = (date: NgbDateStruct): boolean => {
    return this.compareDates(date, this.minDate) < 0;
  };

  readonly checkInTimeMessages = {
    minTime: 'Check-in time cannot be earlier than the current time',
  };

  readonly checkOutTimeMessages = {
    [CHECK_OUT_NOT_AFTER_CHECK_IN]: 'Check-out time must be later than the check-in time on the same day',
  };

  isCheckOutDateDisabled = (date: NgbDateStruct): boolean => {
    return this.compareDates(date, this.checkOutMinDate) < 0;
  };

  /** On a same-day booking the check-out time must be later than the check-in time. */
  private checkOutAfterCheckInValidator = (control: AbstractControl): ValidationErrors | null => {
    const form = this.bookingForm;
    if (!form) return null;
    return isSameDayCheckOutNotAfterCheckIn(
      form.get('checkInDate')?.value,
      form.get('checkInTime')?.value,
      form.get('checkOutDate')?.value,
      control.value,
    )
      ? { [CHECK_OUT_NOT_AFTER_CHECK_IN]: true }
      : null;
  };

  onCheckInDateSelect(date: NgbDateStruct): void {
    this.bookingForm.patchValue({ checkInDate: date });
  }

  onCheckOutDateSelect(date: NgbDateStruct): void {
    this.bookingForm.patchValue({ checkOutDate: date });
  }

  goBack(): void {
    this.router.navigate(['/admin/bookings']);
  }

  get f() {
    return this.bookingForm.controls;
  }

  hasError(fieldName: string): boolean {
    const control = this.bookingForm.get(fieldName);
    return control ? control.invalid && (control.dirty || control.touched) : false;
  }

  submitBooking(): void {
    if (this.bookingForm.invalid) {
      Object.keys(this.bookingForm.controls).forEach((key) => {
        this.bookingForm.get(key)?.markAsTouched();
      });
      return;
    }

    if (this.availabilityResult && !this.availabilityResult.available) {
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'error',
        title: this.availabilityError || 'No parking spots available for the selected dates',
        showConfirmButton: false,
        timer: 4000,
        timerProgressBar: true,
      });
      return;
    }

    const formValue = this.bookingForm.getRawValue();
    const booking: Record<string, unknown> = {
      fullName: formValue.fullName.trim(),
      email: formValue.email?.trim(),
      phoneCodeId: formValue.phoneCodeId,
      phone: formValue.phone.trim(),
      licensePlate: formValue.licensePlate?.trim(),
      vehicleBrandId: formValue.vehicleBrandId || null,
      vehicleModelId: formValue.vehicleModelId || null,
      vehicleColorId: formValue.vehicleColorId || null,
      checkInDate: this.formatDateForApi(formValue.checkInDate),
      checkInTime: formValue.checkInTime,
      dropOffOption: formValue.dropOffOption,
      parkingTypeId: formValue.parkingType,
      washService: this.washServiceEnabled,
      flightNumber: this.returnDetailsEnabled ? formValue.flightNumber?.trim() || null : null,
      checkOutDate:
        this.returnDetailsEnabled && formValue.checkOutDate
          ? this.formatDateForApi(formValue.checkOutDate)
          : null,
      checkOutTime: this.returnDetailsEnabled ? formValue.checkOutTime : null,
      finalPrice: this.returnDetailsEnabled
        ? (this.isAdmin ? this.adminDisplayedTotal() : this.displayedFinalPrice())
        : null,
      deductedAmount: this.isAdmin ? this.deductedAmount : undefined,
      discountPercentage: this.isAdmin ? this.customerDiscountPercentage : undefined,
    };

    if (this.isAdminOrDriver) {
      booking['userId'] = this.foundUserId;
    }

    if (this.isEditMode && this.bookingId) {
      this.submitting = true;
      if (this.isRegularUser) {
        this.apiService.post<{ success: boolean; data: { requiresPayment: boolean; pendingId?: string; differenceAmount?: number } }>(`/bookings/${this.bookingId}/stage-update`, booking).subscribe({
          next: (stageRes) => {
            const stageData = stageRes.data;
            if (stageData?.requiresPayment && stageData.pendingId && stageData.differenceAmount) {
              this.submitting = false;
              this.handlePendingUpdatePayment(booking, stageData.pendingId, stageData.differenceAmount);
            } else {
              this.performImmediateUpdate(booking);
            }
          },
          error: (err) => {
            this.submitting = false;
            Swal.fire({
              toast: true,
              position: 'top-end',
              icon: 'error',
              title: err.error?.error || err.error?.message || 'Failed to update booking. Please try again.',
              showConfirmButton: false,
              timer: 4000,
              timerProgressBar: true,
            });
          },
        });
      } else {
        this.performImmediateUpdate(booking);
      }
    } else if (this.isRegularUser && !this.isPriceTBC) {
      if (this.mandatoryPrePayment && !this.exemptMandatoryPayment) {
        this.processAuthPendingPayment(booking);
      } else {
        Swal.fire({
          title: 'Payment Option',
          text: 'Would you like to pay for your booking now or later?',
          icon: 'question',
          showConfirmButton: true,
          showDenyButton: true,
          confirmButtonText: 'Pay Now',
          denyButtonText: 'Pay Later',
          confirmButtonColor: PRIMARY_COLOR,
          denyButtonColor: '#6c757d',
        }).then((result) => {
          if (result.isConfirmed) {
            this.submitting = true;
            this.processNewBooking(booking, true);
          } else if (result.isDenied) {
            this.submitting = true;
            this.processNewBooking(booking, false);
          }
        });
      }
    } else {
      this.submitting = true;
      this.processNewBooking(booking, false);
    }
  }

  private processAuthPendingPayment(booking: Record<string, unknown>): void {
    this.submitting = true;
    this.apiService
      .post<{ paymentUrl: string }>('/payment/initiate-auth-pending', booking)
      .subscribe({
        next: (res) => {
          this.submitting = false;
          window.location.href = res.paymentUrl;
        },
        error: (err) => {
          this.submitting = false;
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'error',
            title: err.error?.message || 'Failed to initiate payment. Please try again.',
            showConfirmButton: false,
            timer: 4000,
            timerProgressBar: true,
          });
        },
      });
  }

  private processNewBooking(booking: Record<string, unknown>, paymentIntended: boolean): void {
    this.apiService
      .post<{ success: boolean; data: { id: string; finalPrice: number | null } }>('/bookings', booking)
      .subscribe({
        next: (res) => {
          this.submitting = false;
          if (paymentIntended) {
            const bookingId = res.data?.id;
            if (!bookingId) {
              Swal.fire({
                toast: true,
                position: 'top-end',
                icon: 'error',
                title: 'Booking created but failed to initiate payment.',
                showConfirmButton: false,
                timer: 4000,
                timerProgressBar: true,
              });
              this.router.navigate(['/admin/bookings']);
              return;
            }
            this.paymentInitiating = true;
            this.apiService
              .post<{ paymentUrl: string }>('/payment/initiate-for-booking', { bookingId, source: 'auth' })
              .subscribe({
                next: (payRes) => {
                  window.location.href = payRes.paymentUrl;
                },
                error: (err) => {
                  this.paymentInitiating = false;
                  Swal.fire({
                    toast: true,
                    position: 'top-end',
                    icon: 'error',
                    title: err.error?.message || 'Failed to initiate payment. Please try again.',
                    showConfirmButton: false,
                    timer: 4000,
                    timerProgressBar: true,
                  });
                  this.router.navigate(['/admin/bookings']);
                },
              });
          } else {
            Swal.fire({
              toast: true,
              position: 'top-end',
              icon: 'success',
              title: 'Booking created successfully',
              showConfirmButton: false,
              timer: 3000,
              timerProgressBar: true,
            });
            this.router.navigate(['/admin/bookings']);
          }
        },
        error: (err) => {
          this.submitting = false;
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'error',
            title: err.error?.error || err.error?.message || 'Failed to create booking. Please try again.',
            showConfirmButton: false,
            timer: 4000,
            timerProgressBar: true,
          });
        },
      });
  }

  private performImmediateUpdate(booking: Record<string, unknown>): void {
    this.apiService.put<{ success: boolean; data: { id: string; finalPrice: number | null } }>(`/bookings/${this.bookingId}`, booking).subscribe({
      next: () => {
        this.submitting = false;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'success',
          title: 'Booking updated successfully',
          showConfirmButton: false,
          timer: 3000,
          timerProgressBar: true,
        });
        this.router.navigate(['/admin/bookings']);
      },
      error: (err) => {
        this.submitting = false;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title: err.error?.error || err.error?.message || 'Failed to update booking. Please try again.',
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
      },
    });
  }

  private handlePendingUpdatePayment(booking: Record<string, unknown>, pendingId: string, differenceAmount: number): void {
    if (this.mandatoryPrePayment) {
      this.initiatePaymentForPendingUpdate(pendingId, differenceAmount);
    } else {
      Swal.fire({
        title: 'Additional Payment Required',
        html: `An additional payment of <strong>€${differenceAmount.toFixed(2)}</strong> is required for this update.<br><br>Would you like to pay now or update and pay later?`,
        icon: 'info',
        showConfirmButton: true,
        showDenyButton: true,
        confirmButtonText: 'Pay Now',
        denyButtonText: 'Pay Later',
        confirmButtonColor: PRIMARY_COLOR,
        denyButtonColor: '#6c757d',
      }).then((result) => {
        if (result.isConfirmed) {
          this.initiatePaymentForPendingUpdate(pendingId, differenceAmount);
        } else {
          this.submitting = true;
          this.performImmediateUpdate(booking);
        }
      });
    }
  }

  private initiatePaymentForPendingUpdate(pendingId: string, amount: number): void {
    this.paymentInitiating = true;
    this.apiService
      .post<{ paymentUrl: string }>('/payment/initiate-for-pending-update', { pendingId, amount })
      .subscribe({
        next: (payRes) => {
          window.location.href = payRes.paymentUrl;
        },
        error: (err) => {
          this.paymentInitiating = false;
          Swal.fire({
            toast: true,
            position: 'top-end',
            icon: 'error',
            title: err.error?.message || 'Failed to initiate payment. Please try again.',
            showConfirmButton: false,
            timer: 4000,
            timerProgressBar: true,
          });
          this.router.navigate(['/admin/bookings']);
        },
      });
  }

  async saveParkedBooking(): Promise<void> {
    if (!this.bookingId || !this.isBookingAtFacility) return;

    const parkPlace = this.hasParkingPlace ? (this.parkPlace?.trim() ?? '') : '';
    if (this.hasParkingPlace && (!parkPlace || parkPlace === '_-___')) {
      Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'Parking place is required', showConfirmButton: false, timer: 3500, timerProgressBar: true });
      return;
    }
    if (this.hasParkingPlace && !/^[A-Z]-\d{3}$/.test(parkPlace)) {
      Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'Parking place must be in format A-000 (e.g., A-001)', showConfirmButton: false, timer: 3500, timerProgressBar: true });
      return;
    }
    if (this.hasParkingPlace) {
      try {
        const check = await firstValueFrom(this.bookingsService.checkParkPlaceAvailability(parkPlace, this.bookingId));
        if (!check.available) {
          Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'This parking place is already occupied by another vehicle', showConfirmButton: false, timer: 3500, timerProgressBar: true });
          return;
        }
      } catch {
        Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'Could not verify parking place availability', showConfirmButton: false, timer: 3500, timerProgressBar: true });
        return;
      }
    }

    this.submitting = true;
    const formValue = this.bookingForm.getRawValue();

    const updateData: Record<string, any> = {
      parkPlace: this.hasParkingPlace ? parkPlace : undefined,
      flightNumber: this.returnDetailsEnabled ? formValue.flightNumber?.trim() || null : null,
      checkOutDate:
        this.returnDetailsEnabled && formValue.checkOutDate
          ? this.formatDateForApi(formValue.checkOutDate)
          : null,
      checkOutTime: this.returnDetailsEnabled ? formValue.checkOutTime : null,
      washService: this.washServiceEnabled,
      finalPrice: this.returnDetailsEnabled
        ? (this.isAdmin ? this.adminDisplayedTotal() : this.applyDiscount(this.calculateTotalPrice()))
        : null,
      deductedAmount: this.isAdmin ? this.deductedAmount : undefined,
      discountPercentage: this.isAdmin ? this.customerDiscountPercentage : undefined,
    };

    this.apiService.patch(`/bookings/${this.bookingId}/parked`, updateData).subscribe({
      next: () => {
        this.submitting = false;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'success',
          title: 'Booking updated successfully',
          showConfirmButton: false,
          timer: 3000,
          timerProgressBar: true,
        });
        this.router.navigate(['/admin/bookings']);
      },
      error: (err) => {
        this.submitting = false;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title:
            err.error?.error || err.error?.message || 'Failed to update booking. Please try again.',
          showConfirmButton: false,
          timer: 4000,
          timerProgressBar: true,
        });
      },
    });
  }

  private formatDateForApi(date: NgbDateStruct): string {
    const year = date.year;
    const month = date.month.toString().padStart(2, '0');
    const day = date.day.toString().padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}
