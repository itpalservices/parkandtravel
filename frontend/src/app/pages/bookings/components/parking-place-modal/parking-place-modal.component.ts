import { Component, inject, signal } from '@angular/core';
import { NgbActiveModal, NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { firstValueFrom } from 'rxjs';
import { BookingsService } from '../../../../core/services/bookings.service';
import { ParkPlaceOccupant } from '../../../../shared/models/booking.model';

/** The chosen place; moveOccupantId when staff confirmed the car holding it was moved to the pick-up area. */
export interface ParkingPlaceResult {
  place: string;
  moveOccupantId?: string;
}

/**
 * Opens the "Parking Place" modal (status Checked-In -> Parked). Resolves with the place, checked
 * as free or confirmed to be taken over, or null when it was cancelled. The caller does the status
 * update; the server checks the place again and does the take-over.
 */
export async function openParkingPlaceModal(modalService: NgbModal, bookingId: string): Promise<ParkingPlaceResult | null> {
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
  /** Set while staff are asked to confirm that the car holding the place was moved to the pick-up area. */
  readonly occupant = signal<ParkPlaceOccupant | null>(null);

  /** The occupant's check-out as dd/mm/yyyy hh:mm, or null when it has none (TBC). */
  get occupantCheckOut(): string | null {
    const o = this.occupant();
    if (!o?.checkOutDate) return null;
    const [y, m, d] = o.checkOutDate.split('-');
    return `${d}/${m}/${y}` + (o.checkOutTime ? ` ${o.checkOutTime}` : '');
  }

  get placeInvalid(): boolean {
    return this.submitted() && !PLACE_PATTERN.test(this.place());
  }

  onPlaceKeydown(event: KeyboardEvent): void {
    if (event.key === 'Unidentified') return; // mobile IME: handled by the input event
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!this.occupant()) this.submit(); // the take-over needs an explicit click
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
    if (value !== this.place()) this.occupant.set(null); // a different place: the take-over question no longer applies
    this.place.set(value);
  }

  /** Back from the take-over question, to choose another place. */
  cancelTakeOver(): void {
    this.occupant.set(null);
    this.error.set(null);
  }

  /** Staff confirmed the car holding the place was moved to the pick-up area. */
  confirmTakeOver(): void {
    const occupant = this.occupant();
    if (!occupant || this.submitting()) return;
    this.activeModal.close({ place: this.place(), moveOccupantId: occupant.id } satisfies ParkingPlaceResult);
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
      if (!check.available) {
        if (!check.occupant) return this.fail('This parking place is already occupied by another vehicle');
        this.occupant.set(check.occupant);
        this.submitting.set(false);
        return;
      }
    } catch {
      return this.fail('Could not verify parking place availability');
    }
    this.submitting.set(false);
    this.activeModal.close({ place } satisfies ParkingPlaceResult);
  }

  private fail(message: string): void {
    this.error.set(message);
    this.submitting.set(false);
  }
}
