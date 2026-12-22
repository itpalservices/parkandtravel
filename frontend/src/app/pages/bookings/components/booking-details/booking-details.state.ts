import { Injectable, OnDestroy, inject } from '@angular/core';
import { AbstractControl, FormBuilder, FormGroup, ValidationErrors, Validators } from '@angular/forms';
import { NgbCalendar, NgbDateStruct } from '@ng-bootstrap/ng-bootstrap';
import { Subscription } from 'rxjs';
import Swal from 'sweetalert2';
import { ApiService } from '../../../../core/services/api.service';
import { AvailabilityResult, AvailabilityService } from '../../../../core/services/availability.service';
import { RoleService, UserRoleInfo } from '../../../../core/services/role.service';
import { SettingsService } from '../../../../core/services/settings.service';
import { dayOffValidator, findDayOff, nextOpenDate } from '../../../../shared/utils/days-off.util';
import { BookingDetails, ParkingType, ParkingTypesResponse } from '../../../../shared';
import { PhoneCode } from '../../../../shared/models/phone-codes.model';
import { Car, UserProfile } from '../../../../shared/models/user-profile.model';
import {
  CHECK_OUT_NOT_AFTER_CHECK_IN,
  isSameDayCheckOutNotAfterCheckIn,
} from '../../../../shared/utils/booking-dates.util';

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

export enum FormType {
  NewBooking,
  ExistingBooking,
  /** An existing Created booking, edited in the Check-In Details popup while checking it in. */
  CheckIn,
}

/** Fields that don't change at check-in (the customer has just arrived). */
const CHECK_IN_FIXED_FIELDS = ['checkInDate', 'checkInTime', 'dropOffOption'];

/** Checked-In or Parked: the car is at the facility. */
const AT_FACILITY_STATUS_IDS = ['bookingStatus_checkedIn', 'bookingStatus_parked'];

/**
 * State and rules of the booking details form (customer, vehicle, dates, parking, price), shared by
 * the booking form page and the Check-In Details popup. Not a root service: each screen provides its
 * own instance, and BookingDetailsFieldsComponent shows the fields.
 */
@Injectable()
export class BookingDetailsState implements OnDestroy {
  private calendar = inject(NgbCalendar);
  private apiService = inject(ApiService);
  private fb = inject(FormBuilder);
  private roleService = inject(RoleService);
  private settings = inject(SettingsService);
  private checkInDateSubscription?: Subscription;
  /**
   * Days off can't be a check-in or check-out date (they are also disabled in the pickers). A date
   * the booking already has stays valid: it may have been booked before the day was set as off.
   */
  private readonly checkInDayOffValidator = dayOffValidator(() => this.settings.daysOff(), () => this.existingBooking?.dateFrom);
  private readonly checkOutDayOffValidator = dayOffValidator(() => this.settings.daysOff(), () => this.existingBooking?.dateTo);

  editEmail: string | null = null;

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

  minDate!: NgbDateStruct;
  checkOutMinDate!: NgbDateStruct;
  /**
   * Admins may pick past check-in/check-out dates (create and edit). There is no business limit;
   * the datepicker just needs some floor for its month/year navigation.
   */
  private readonly ADMIN_MIN_DATE: NgbDateStruct = { year: 2000, month: 1, day: 1 };

  mandatoryPrePayment = false;
  exemptMandatoryPayment = false;
  private availabilityService = inject(AvailabilityService);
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

  searchingUser = false;
  foundUserId: string | null = null;
  userSearched = false;
  pendingFoundUserData: { fullName?: string; phone?: string; phoneCode?: string } | null = null;

  formType: FormType = FormType.NewBooking;
  bookingId: string | null = null;
  existingBooking: BookingDetails | null = null;

  currentStatusId: string | null = null;
  currentStatusLabel: string | null = null;
  /** Checked-In or Parked: the car is with us, so only the return details stay editable. */
  isBookingAtFacility = false;

  /** The parking place exists only once the car is parked. */
  get hasParkingPlace(): boolean {
    return this.currentStatusId === 'bookingStatus_parked';
  }

  /**
   * Sets up the form. Call once, before the fields are shown. For 'edit' and 'checkIn', setBooking
   * fills the form once the booking is loaded.
   * 'checkIn' is 'edit' with the check-in rules: plate, brand and color required; email and phone
   * editable only when the booking has none, without the customer search; past check-in dates
   * allowed for drivers too.
   */
  init(mode: 'create' | 'edit' | 'checkIn', bookingId: string | null): void {
    this.formType = mode === 'checkIn' ? FormType.CheckIn : mode === 'edit' ? FormType.ExistingBooking : FormType.NewBooking;
    this.bookingId = mode === 'create' ? null : bookingId;

    const today = this.calendar.getToday();
    const tomorrow = this.calendar.getNext(today, 'd', 1);
    this.minDate = today;
    // Check-out may be on the check-in day (its time must then be later); it defaults to that day.
    this.checkOutMinDate = today;
    this.initForm(tomorrow, tomorrow);

    if (this.isCheckIn) {
      // Every checked-in car must be identifiable (the model stays optional).
      this.bookingForm.get('licensePlate')?.addValidators(Validators.required);
      this.bookingForm.get('vehicleBrandId')?.addValidators(Validators.required);
      this.bookingForm.get('vehicleColorId')?.addValidators(Validators.required);
      // A missing phone may be filled in, but it doesn't block the check-in.
      this.bookingForm.get('phone')?.removeValidators(Validators.required);
      this.bookingForm.get('phoneCodeId')?.removeValidators(Validators.required);
    }
  }

  /** Loads the lists the fields need and wires their listeners. Call once the user's role is known. */
  start(): void {
    this.loadParkingTypes();
    this.loadPhoneCodes();
    this.setupCheckInDateListener();
    this.initCarForm();
    this.loadDaysOff();
  }

  /** Fetches the days off again (an admin may have changed them) and re-checks the dates against them. */
  private loadDaysOff(): void {
    this.settings.refreshDaysOff().subscribe({
      next: () => {
        this.moveDatesOffDaysOff();
        ['checkInDate', 'checkOutDate'].forEach((field) => this.bookingForm.get(field)?.updateValueAndValidity());
      },
      error: () => {}, // the pickers simply show no days off; the server still checks them
    });
  }

  /**
   * New booking: the pre-filled dates are moved to the next day that is not a day off (the user
   * can't pick one). An existing booking keeps its dates.
   */
  private moveDatesOffDaysOff(): void {
    if (this.formType !== FormType.NewBooking) return;
    const daysOff = this.settings.daysOff();
    const checkIn = this.bookingForm.get('checkInDate')?.value as NgbDateStruct | null;
    if (checkIn && findDayOff(daysOff, checkIn)) {
      this.bookingForm.patchValue({ checkInDate: nextOpenDate(daysOff, checkIn) });
    }
    // Read after the check-in move: that may have moved the check-out up to the check-in day.
    const checkOut = this.bookingForm.get('checkOutDate')?.value as NgbDateStruct | null;
    if (checkOut && findDayOff(daysOff, checkOut)) {
      this.bookingForm.patchValue({ checkOutDate: nextOpenDate(daysOff, checkOut) });
    }
  }

  /** New booking: applies the user's role (profile, cars, date limits). */
  startNewBooking(): void {
    this.checkUserRole();
  }

  /** Existing booking: fills the form with it, then applies the user's role and checks availability. */
  setBooking(booking: BookingDetails): void {
    this.existingBooking = booking;
    this.populateFormWithBookingData(booking);
    this.checkUserRole();
    this.checkAvailability();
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
      checkInDate: [defaultCheckIn, [Validators.required, this.checkInDayOffValidator]],
      checkInTime: ['00:00', Validators.required],
      dropOffOption: [null as string | null, Validators.required],
      checkOutDate: [defaultCheckOut],
      checkOutTime: ['00:00'],
      parkingType: ['', Validators.required],
    });
  }

  /** An existing booking: edited on the booking form page, or in the Check-In Details popup. */
  get isEditMode(): boolean {
    return this.formType === FormType.ExistingBooking || this.formType === FormType.CheckIn;
  }

  get isCheckIn(): boolean {
    return this.formType === FormType.CheckIn;
  }

  /**
   * The price saved with the booking (null while the return details are unknown). The check-in
   * payment is worked out from it, so it follows every change made in the fields.
   */
  get payableFinalPrice(): number | null {
    return this.returnDetailsEnabled
      ? (this.isAdmin ? this.adminDisplayedTotal() : this.displayedFinalPrice())
      : null;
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
    if (!this.isEditMode || this.isCheckIn || !this.isDriver || this.isAdmin || this.isBookingAtFacility) return false;
    const checkIn = this.existingBooking ? this.parseApiDate(this.existingBooking.dateFrom) : null;
    return !!checkIn && this.compareDates(checkIn, this.calendar.getToday()) < 0;
  }

  get submitButtonLabel(): string {
    if (this.isEditMode) return 'Update Booking';
    if (this.isRegularUser && this.mandatoryPrePayment) return 'Proceed to Payment';
    return 'Create Booking';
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
      this.bookingForm.get('checkOutDate')?.setValidators([Validators.required, this.checkOutDayOffValidator]);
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
    this.isBookingAtFacility = AT_FACILITY_STATUS_IDS.includes(booking.bookingStatusId ?? '');

    this.bookingForm.get('fullName')?.disable();
    if (booking.email) {
      this.bookingForm.get('email')?.disable();
    }
    // At check-in a booking without a phone may get one; otherwise the phone is locked.
    if (!this.isCheckIn || booking.mobile) {
      this.bookingForm.get('phone')?.disable();
      this.bookingForm.get('phoneCodeId')?.disable();
    }
    // At check-in the customer is here: the check-in date and time and how the car got here stay as
    // booked (not shown, not sent). They keep their values for the price and the check-out rules.
    if (this.isCheckIn) {
      CHECK_IN_FIXED_FIELDS.forEach((field) => this.bookingForm.get(field)?.disable({ emitEvent: false }));
    }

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
      this.bookingForm.get('checkOutDate')?.setValidators([Validators.required, this.checkOutDayOffValidator]);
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
        }
        this.updateMinCheckInTime();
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
            this.loadFoundUserCars();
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
    // No customer search at check-in: an email typed there is only saved on the booking.
    if (!this.isAdminOrDriver || this.isCheckIn) return;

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
    // No customer search at check-in: a phone typed there is only saved on the booking.
    if (!this.isAdminOrDriver || this.isCheckIn) return;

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
          this.preselectCar();
        }
        this.carsLoading = false;
      },
      error: () => {
        this.carsLoading = false;
      },
    });
  }

  private loadFoundUserCars(): void {
    // At check-in there is no saved-cars dropdown: the vehicle fields stay editable as they are.
    if (!this.foundUserId || this.isCheckIn) return;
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
            this.preselectCar();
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

  /**
   * Picks the saved car to show as selected once the customer's cars are loaded. Editing a booking:
   * only the car with the booking's plate; when none matches, nothing is selected and the booking
   * keeps its own vehicle details (selecting another car would replace them on save). New booking:
   * the first car.
   */
  private preselectCar(): void {
    if (this.cars.length === 0) return;
    if (this.isEditMode && this.existingBooking) {
      const plate = this.existingBooking.plateNo;
      const matchingCar = plate ? this.cars.find((car) => car.plateNo === plate) : undefined;
      if (matchingCar) this.selectCar(matchingCar);
      return;
    }
    this.selectCar(this.cars[0]);
  }

  /** The dropdown's choice (by id: when nothing is selected yet, a placeholder option comes first). */
  selectCarById(carId: string): void {
    const car = this.cars.find((c) => c.id === carId);
    if (car) this.selectCar(car);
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

  /** Saves the car from the Add Car modal and selects it; onSaved closes the modal. */
  saveNewCar(onSaved: () => void): void {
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
          onSaved();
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
    this.moveDatesOffDaysOff();

    const now = new Date();
    const currentTime = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
    this.bookingForm.patchValue({ checkInTime: currentTime });

    this.updateMinCheckInTime();
  }

  private updateMinCheckInTime(): void {
    // The lead time is a customer rule: admins and drivers may enter any time, and at check-in
    // the car is already here, so its check-in time may well be earlier than now.
    if (!this.isRegularUser || this.isCheckIn || this.availableAfterDays === 0) {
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
    // At check-in the drop-off option stays as booked (resetting it would drop a delivery fee).
    if (this.isCheckIn) return;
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
            this.selectPhoneCode(matchingCode, !this.isCheckIn || !!this.existingBooking!.mobile);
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
    return this.compareDates(date, this.minDate) < 0 || !!findDayOff(this.settings.daysOff(), date);
  };

  readonly checkInTimeMessages = {
    minTime: 'Check-in time cannot be earlier than the current time',
  };

  readonly checkOutTimeMessages = {
    [CHECK_OUT_NOT_AFTER_CHECK_IN]: 'Check-out time must be later than the check-in time on the same day',
  };

  isCheckOutDateDisabled = (date: NgbDateStruct): boolean => {
    return this.compareDates(date, this.checkOutMinDate) < 0 || !!findDayOff(this.settings.daysOff(), date);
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

  get f() {
    return this.bookingForm.controls;
  }

  hasError(fieldName: string): boolean {
    const control = this.bookingForm.get(fieldName);
    return control ? control.invalid && (control.dirty || control.touched) : false;
  }

  /** The booking as the create/update endpoints take it, from the current form values. */
  buildBookingPayload(): Record<string, unknown> {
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
      finalPrice: this.payableFinalPrice,
      deductedAmount: this.isAdmin ? this.deductedAmount : undefined,
      discountPercentage: this.isAdmin ? this.customerDiscountPercentage : undefined,
    };

    if (this.isAdminOrDriver) {
      booking['userId'] = this.foundUserId;
    }

    if (this.isCheckIn) {
      delete booking['checkInDate'];
      delete booking['checkInTime'];
      delete booking['dropOffOption'];
    }

    return booking;
  }

  /** What /bookings/:id/parked takes, except the parking place (added by the caller). */
  buildParkedPayload(): Record<string, any> {
    const formValue = this.bookingForm.getRawValue();
    return {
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
  }

  private formatDateForApi(date: NgbDateStruct): string {
    const year = date.year;
    const month = date.month.toString().padStart(2, '0');
    const day = date.day.toString().padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}
