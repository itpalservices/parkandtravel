import { Component, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom, take } from 'rxjs';
import Swal from 'sweetalert2';
import { AuthService } from '@auth0/auth0-angular';
import { ApiService } from '../../../../core/services/api.service';
import { BookingsService } from '../../../../core/services/bookings.service';
import { RoleService } from '../../../../core/services/role.service';
import { BookingDetails } from '../../../../shared';
import { BookingImageInfo } from '../../../../shared/models/booking.model';
import { FormAction } from '../../../../shared/enums/form-action.enum';
import { PRIMARY_COLOR } from '../../../../shared/constants/theme.constants';
import { ImageCarouselComponent } from '../../../../shared/components/image-carousel/image-carousel.component';
import { BookingDetailsState } from '../booking-details/booking-details.state';
import { BookingDetailsFieldsComponent } from '../booking-details/booking-details-fields.component';

@Component({
  selector: 'app-booking-form',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    FormsModule,
    ImageCarouselComponent,
    BookingDetailsFieldsComponent,
  ],
  providers: [BookingDetailsState],
  templateUrl: './booking-form.component.html',
  styleUrls: ['./booking-form.component.scss'],
})
export class BookingFormComponent implements OnInit {
  private router = inject(Router);
  private apiService = inject(ApiService);
  private roleService = inject(RoleService);
  /** The booking's fields and their rules (shared with the Check-In Details popup). */
  readonly state = inject(BookingDetailsState);


  submitting = false;
  paymentInitiating = false;
  loadingBooking = false;
  parkPlace: string = '';

  bookingImages: BookingImageInfo[] = [];
  showCarousel = false;
  carouselStartIndex = 0;

  private bookingsService = inject(BookingsService);

  constructor(
    private authService: AuthService,
    private _activatedRoute: ActivatedRoute,
  ) {
    const [{ path }] = this._activatedRoute.snapshot.url;
    const isNew = path === FormAction.Add;
    this.state.init(isNew ? 'create' : 'edit', isNew ? null : this._activatedRoute.snapshot.paramMap.get('id'));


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
  }

  ngOnInit(): void {
    this.roleService
      .getUserRole()
      .pipe(take(1))
      .subscribe(() => {
        this.state.start();

        if (this.state.isEditMode && this.state.bookingId) {
          this.loadBookingDetails();
        } else {
          this.state.startNewBooking();
        }
      });
  }


  private loadBookingDetails(): void {
    if (!this.state.bookingId) return;

    this.loadingBooking = true;
    this.apiService.get<BookingDetails>(`/bookings/${this.state.bookingId}`).subscribe({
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

        this.parkPlace = booking.parkPlace || '';
        this.state.setBooking(booking);
        this.loadingBooking = false;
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

  openCarousel(index: number): void {
    this.carouselStartIndex = index;
    this.showCarousel = true;
  }

  closeCarousel(): void {
    this.showCarousel = false;
  }

  private loadBookingImages(): void {
    if (!this.state.bookingId) return;
    this.bookingsService.getBookingImages(this.state.bookingId).subscribe({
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

  goBack(): void {
    this.router.navigate(['/admin/bookings']);
  }

  submitBooking(): void {
    if (this.state.bookingForm.invalid) {
      Object.keys(this.state.bookingForm.controls).forEach((key) => {
        this.state.bookingForm.get(key)?.markAsTouched();
      });
      return;
    }

    if (this.state.availabilityResult && !this.state.availabilityResult.available) {
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'error',
        title: this.state.availabilityError || 'No parking spots available for the selected dates',
        showConfirmButton: false,
        timer: 4000,
        timerProgressBar: true,
      });
      return;
    }

    const booking = this.state.buildBookingPayload();

    if (this.state.isEditMode && this.state.bookingId) {
      this.submitting = true;
      if (this.state.isRegularUser) {
        this.apiService.post<{ success: boolean; data: { requiresPayment: boolean; pendingId?: string; differenceAmount?: number } }>(`/bookings/${this.state.bookingId}/stage-update`, booking).subscribe({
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
    } else if (this.state.isRegularUser && !this.state.isPriceTBC) {
      if (this.state.mandatoryPrePayment && !this.state.exemptMandatoryPayment) {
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
    this.apiService.put<{ success: boolean; data: { id: string; finalPrice: number | null } }>(`/bookings/${this.state.bookingId}`, booking).subscribe({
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
    if (this.state.mandatoryPrePayment) {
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
    if (!this.state.bookingId || !this.state.isBookingAtFacility) return;

    const parkPlace = this.state.hasParkingPlace ? (this.parkPlace?.trim() ?? '') : '';
    if (this.state.hasParkingPlace && (!parkPlace || parkPlace === '_-___')) {
      Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'Parking place is required', showConfirmButton: false, timer: 3500, timerProgressBar: true });
      return;
    }
    if (this.state.hasParkingPlace && !/^[A-Z]-\d{3}$/.test(parkPlace)) {
      Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'Parking place must be in format A-000 (e.g., A-001)', showConfirmButton: false, timer: 3500, timerProgressBar: true });
      return;
    }
    if (this.state.hasParkingPlace) {
      try {
        const check = await firstValueFrom(this.bookingsService.checkParkPlaceAvailability(parkPlace, this.state.bookingId));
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
    const updateData: Record<string, any> = {
      parkPlace: this.state.hasParkingPlace ? parkPlace : undefined,
      ...this.state.buildParkedPayload(),
    };

    this.apiService.patch(`/bookings/${this.state.bookingId}/parked`, updateData).subscribe({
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

}
