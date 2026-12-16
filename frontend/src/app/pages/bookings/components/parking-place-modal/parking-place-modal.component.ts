import { Component, inject, signal } from '@angular/core';
import { NgbActiveModal, NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { firstValueFrom } from 'rxjs';
import { BookingsService } from '../../../../core/services/bookings.service';

/**
 * Opens the "Parking Place" modal (status Checked-In -> Parked). Resolves with the place, checked
 * as free, or null when it was cancelled. The caller does the status update.
 */
export async function openParkingPlaceModal(modalService: NgbModal, bookingId: string): Promise<string | null> {
  const ref = modalService.open(ParkingPlaceModalComponent, {
    centered: true,
    backdrop: 'static',
    size: 'sm',
  });
  (ref.componentInstance as ParkingPlaceModalComponent).bookingId = bookingId;
  try {
    return (await ref.result) ?? null;
  } catch {
    return null; // dismissed
  }
}

/** Letter + dash + 3 digits; '_' marks a position not typed yet. */
const PLACE_EMPTY = '_-___';
const PLACE_EDITABLE = [0, 2, 3, 4];
const PLACE_PATTERN = /^[A-Z]-\d{3}$/;

@Component({
  selector: 'app-parking-place-modal',
  standalone: true,
  templateUrl: './parking-place-modal.component.html',
  styleUrls: ['./parking-place-modal.component.scss'],
})
export class ParkingPlaceModalComponent {
  readonly activeModal = inject(NgbActiveModal);
  private readonly bookingsService = inject(BookingsService);

  bookingId = '';
  readonly place = signal(PLACE_EMPTY);
  readonly submitting = signal(false);
  readonly submitted = signal(false);
  readonly error = signal<string | null>(null);

  get placeInvalid(): boolean {
    return this.submitted() && !PLACE_PATTERN.test(this.place());
  }

  onPlaceKeydown(event: KeyboardEvent): void {
    if (event.key === 'Unidentified') return; // mobile IME: handled by the input event
    if (event.key === 'Enter') {
      event.preventDefault();
      this.submit();
      return;
    }
    if (event.key === 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    const v = this.place();
    const chars = v.length === 5 && v[1] === '-' ? v.split('') : PLACE_EMPTY.split('');
    if (event.key === 'Backspace' || event.key === 'Delete') {
      for (let i = PLACE_EDITABLE.length - 1; i >= 0; i--) {
        if (chars[PLACE_EDITABLE[i]] !== '_') {
          chars[PLACE_EDITABLE[i]] = '_';
          break;
        }
      }
    } else if (event.key.length === 1) {
      for (const pos of PLACE_EDITABLE) {
        if (chars[pos] === '_') {
          if (pos === 0 && /[A-Za-z]/.test(event.key)) chars[0] = event.key.toUpperCase();
          else if (pos !== 0 && /[0-9]/.test(event.key)) chars[pos] = event.key;
          break;
        }
      }
    }
    this.setPlace(event.target as HTMLInputElement, chars.join(''));
  }

  onPlaceInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const meaningful = input.value.replace(/[^A-Za-z0-9]/g, '');
    const letter = (meaningful.match(/[A-Za-z]/)?.[0] ?? '').toUpperCase();
    const digits = meaningful.replace(/[^0-9]/g, '').slice(0, 3);
    this.setPlace(input, (letter || '_') + '-' + digits.padEnd(3, '_'));
  }

  private setPlace(input: HTMLInputElement, value: string): void {
    input.value = value;
    this.place.set(value);
  }

  async submit(): Promise<void> {
    if (this.submitting()) return;
    this.submitted.set(true);
    this.error.set(null);
    const place = this.place().trim();
    if (!place || place === PLACE_EMPTY) return this.fail('Parking place is required');
    if (!PLACE_PATTERN.test(place)) return this.fail('Parking place must be in format A-000 (e.g., A-001)');

    this.submitting.set(true);
    try {
      const check = await firstValueFrom(this.bookingsService.checkParkPlaceAvailability(place, this.bookingId));
      if (!check.available) return this.fail('This parking place is already occupied by another vehicle');
    } catch {
      return this.fail('Could not verify parking place availability');
    }
    this.submitting.set(false);
    this.activeModal.close(place);
  }

  private fail(message: string): void {
    this.error.set(message);
    this.submitting.set(false);
  }
}
