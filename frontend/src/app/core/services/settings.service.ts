import { Injectable, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map, tap } from 'rxjs';
import { DayOff } from '../../shared/utils/days-off.util';

/** How every time field is shown and entered: 24-hour ("14:30") or 12-hour ("02:30 PM"). */
export type TimeFormat = '24h' | '12h';

export interface ConfigurationSettings {
  availableUncovered: number | null;
  availableCovered: number | null;
  priceUncovered: number | null;
  priceCovered: number | null;
  priceWash: number | null;
  dayEnd: number | null;
  deliveryFee: number | null;
  tax: number | null;
  emailDescription: string | null;
  priceIncrementsCovered: number[] | null;
  priceIncrementsUncovered: number[] | null;
  mandatoryPayment: boolean;
  mandatoryCheckInPayment: boolean;
  airportDelivery: boolean;
  availableAfter: number;
  returnDetailsDefault: boolean;
  defaultParkingType: string;
  showGuestForm: boolean;
  timeFormat: TimeFormat;
  /** Dates on which bookings can't check in or out. */
  daysOff: DayOff[];
}

/** The save response: the settings, plus how many active bookings fall on the days off just added. */
export interface SavedConfigurationSettings extends ConfigurationSettings {
  daysOffConflicts?: number;
}

export interface PublicConfigurationSettings {
  showGuestForm: boolean;
  timeFormat: TimeFormat;
  daysOff?: DayOff[];
}

@Injectable({
  providedIn: 'root'
})
export class SettingsService {
  private http = inject(HttpClient);
  private timeFormatRequested = false;

  /**
   * The configured time format, shared by every time field. Starts as 24h and is fetched once,
   * the first time something reads it through ensureTimeFormatLoaded().
   */
  readonly timeFormat = signal<TimeFormat>('24h');

  /** The days off, for the booking date pickers. Fetched by refreshDaysOff() when a booking form opens. */
  readonly daysOff = signal<DayOff[]>([]);

  getSettings(): Observable<ConfigurationSettings> {
    return this.http.get<ConfigurationSettings>('/api/settings');
  }

  updateSettings(data: Partial<ConfigurationSettings>): Observable<SavedConfigurationSettings> {
    return this.http.put<SavedConfigurationSettings>('/api/settings', data).pipe(
      // Apply a changed format and days off right away to every open field.
      tap((saved) => {
        if (saved?.timeFormat) this.timeFormat.set(saved.timeFormat);
        if (saved?.daysOff) this.daysOff.set(saved.daysOff);
      }),
    );
  }

  /**
   * Fetches the days off again (an admin may have changed them since the app loaded) and returns
   * them once loaded. Public endpoint: works for guests too.
   */
  refreshDaysOff(): Observable<DayOff[]> {
    return this.getPublicSettings().pipe(
      map((settings) => settings?.daysOff ?? []),
      tap((daysOff) => this.daysOff.set(daysOff)),
    );
  }

  /** Unauthenticated endpoint — safe to call from the landing page and route guards before login. */
  getPublicSettings(): Observable<PublicConfigurationSettings> {
    return this.http.get<PublicConfigurationSettings>('/api/settings/public');
  }

  /** Loads the time format once per app session; later calls do nothing. */
  ensureTimeFormatLoaded(): void {
    if (this.timeFormatRequested) return;
    this.timeFormatRequested = true;
    this.getPublicSettings().subscribe({
      next: (settings) => this.timeFormat.set(settings?.timeFormat === '12h' ? '12h' : '24h'),
      error: () => { this.timeFormatRequested = false; },
    });
  }
}
