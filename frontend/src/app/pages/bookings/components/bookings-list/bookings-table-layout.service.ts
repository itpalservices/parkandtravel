import { Injectable, inject, signal } from '@angular/core';
import { Subject, debounceTime } from 'rxjs';
import { ApiService } from '../../../../core/services/api.service';
import {
  BookingsTableLayout,
  DEFAULT_BOOKINGS_TABLE_LAYOUT,
  normalizeBookingsTableLayout,
} from './bookings-table-columns';

/** Preference key in user_preferences (one layout per user, shared by both bookings tables). */
const PREFERENCE_KEY = 'bookingsTable.columns';
const SAVE_DELAY_MS = 600;

/**
 * The current user's bookings table column layout (order + hidden columns).
 * Shared by the "Bookings" and "Overstayed & Unknown Check-out" tables, loaded once per session and
 * saved to the user's preferences shortly after each change.
 */
@Injectable({ providedIn: 'root' })
export class BookingsTableLayoutService {
  private readonly api = inject(ApiService);
  private readonly saveRequests = new Subject<BookingsTableLayout>();
  private loadRequested = false;

  readonly layout = signal<BookingsTableLayout>(DEFAULT_BOOKINGS_TABLE_LAYOUT);

  constructor() {
    this.saveRequests.pipe(debounceTime(SAVE_DELAY_MS)).subscribe((layout) => {
      this.api.put(`/preferences/${PREFERENCE_KEY}`, { value: layout }).subscribe({
        error: (err) => console.error('Failed to save the bookings table layout', err),
      });
    });
  }

  /** Loads the saved layout once; until then (or if none is saved) the default layout is used. */
  ensureLoaded(): void {
    if (this.loadRequested) return;
    this.loadRequested = true;
    this.api.get<{ success: boolean; data: unknown }>(`/preferences/${PREFERENCE_KEY}`).subscribe({
      next: (res) => {
        if (res?.data) this.layout.set(normalizeBookingsTableLayout(res.data));
      },
      error: () => {
        this.loadRequested = false;
      },
    });
  }

  update(layout: BookingsTableLayout): void {
    const normalized = normalizeBookingsTableLayout(layout);
    this.layout.set(normalized);
    this.saveRequests.next(normalized);
  }

  /**
   * Back to the default order with every column shown. Saved through the same delayed save as
   * any other change, so it cannot be overwritten by an earlier change still waiting to be saved.
   */
  reset(): void {
    this.update(DEFAULT_BOOKINGS_TABLE_LAYOUT);
  }
}
