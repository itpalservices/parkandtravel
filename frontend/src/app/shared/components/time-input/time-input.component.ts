import { Component, HostListener, Input, OnChanges, SimpleChanges, computed, forwardRef, inject } from '@angular/core';
import {
  AbstractControl,
  ControlValueAccessor,
  NG_VALIDATORS,
  NG_VALUE_ACCESSOR,
  ValidationErrors,
  Validator,
} from '@angular/forms';
import { SettingsService } from '../../../core/services/settings.service';

type Meridiem = 'AM' | 'PM';

const pad = (n: number) => String(n).padStart(2, '0');
const MINUTES = Array.from({ length: 60 }, (_, i) => i);
const HOURS_24 = Array.from({ length: 24 }, (_, i) => i);
const HOURS_12 = Array.from({ length: 12 }, (_, i) => i + 1);

/**
 * Time field made of dropdowns that follows the configured time format
 * (configurationSetting_timeFormat): Hour (00–23) + Minute in 24-hour mode, or
 * Hour (1–12) + Minute + AM/PM in 12-hour mode.
 *
 * Whatever the display, the bound value is always a 24-hour "HH:mm" string (or null until both
 * hour and minute are chosen), so forms, validation and the API are unaffected by the setting.
 *
 * Works with formControlName / formControl / ngModel. Optional `min` ("HH:mm") adds a `minTime` error.
 */
@Component({
  selector: 'app-time-input',
  standalone: true,
  template: `
    <select
      class="time-select"
      aria-label="Hour"
      [disabled]="disabled"
      (change)="onHourSelect($any($event.target).value)"
    >
      <option value="" disabled [selected]="hour24 === null">--</option>
      @for (h of hourOptions(); track h) {
        <option [value]="h" [selected]="hourOptionValue() === '' + h">{{ is12h() ? h : pad(h) }}</option>
      }
    </select>
    <span class="time-separator">:</span>
    <select
      class="time-select"
      aria-label="Minute"
      [disabled]="disabled"
      (change)="onMinuteSelect($any($event.target).value)"
    >
      <option value="" disabled [selected]="minute === null">--</option>
      @for (m of minutes; track m) {
        <option [value]="m" [selected]="minute === m">{{ pad(m) }}</option>
      }
    </select>
    @if (is12h()) {
      <select
        class="time-select meridiem"
        aria-label="AM or PM"
        [disabled]="disabled"
        (change)="onMeridiemSelect($any($event.target).value)"
      >
        <option value="AM" [selected]="meridiem === 'AM'">AM</option>
        <option value="PM" [selected]="meridiem === 'PM'">PM</option>
      </select>
    }
  `,
  styleUrls: ['./time-input.component.scss'],
  providers: [
    { provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => TimeInputComponent), multi: true },
    { provide: NG_VALIDATORS, useExisting: forwardRef(() => TimeInputComponent), multi: true },
  ],
})
export class TimeInputComponent implements ControlValueAccessor, Validator, OnChanges {
  private readonly settings = inject(SettingsService);

  /** Earliest allowed time, "HH:mm". Empty means no limit. */
  @Input() min: string | null = null;

  readonly is12h = computed(() => this.settings.timeFormat() === '12h');
  readonly hourOptions = computed(() => (this.is12h() ? HOURS_12 : HOURS_24));
  readonly minutes = MINUTES;
  readonly pad = pad;

  /** Selected time, always kept in 24-hour form. */
  hour24: number | null = null;
  minute: number | null = null;
  /** Used only in 12-hour mode, and while no hour is chosen yet. */
  meridiem: Meridiem = 'AM';
  disabled = false;

  private onChange: (value: string | null) => void = () => {};
  private onTouched: () => void = () => {};
  private onValidatorChange: () => void = () => {};

  constructor() {
    this.settings.ensureTimeFormatLoaded();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['min']) this.onValidatorChange();
  }

  /** The value the hour dropdown shows, in the current format. */
  hourOptionValue(): string {
    if (this.hour24 === null) return '';
    return String(this.is12h() ? to12Hour(this.hour24) : this.hour24);
  }

  onHourSelect(value: string): void {
    const hour = Number(value);
    this.hour24 = this.is12h() ? to24Hour(hour, this.meridiem) : hour;
    this.emit();
  }

  onMinuteSelect(value: string): void {
    this.minute = Number(value);
    this.emit();
  }

  onMeridiemSelect(value: Meridiem): void {
    this.meridiem = value;
    if (this.hour24 !== null) this.hour24 = to24Hour(to12Hour(this.hour24), value);
    this.emit();
  }

  @HostListener('focusout')
  onFocusOut(): void {
    this.onTouched();
  }

  writeValue(value: string | null): void {
    const match = /^(\d{1,2}):(\d{2})/.exec(value ?? '');
    const hour = match ? Number(match[1]) : NaN;
    const minute = match ? Number(match[2]) : NaN;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      this.hour24 = hour;
      this.minute = minute;
      this.meridiem = hour < 12 ? 'AM' : 'PM';
    } else {
      this.hour24 = null;
      this.minute = null;
      this.meridiem = 'AM';
    }
  }

  registerOnChange(fn: (value: string | null) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.disabled = isDisabled;
  }

  validate(control: AbstractControl): ValidationErrors | null {
    const value = control.value as string | null;
    if (this.min && value && value.substring(0, 5) < this.min.substring(0, 5)) {
      return { minTime: { min: this.min } };
    }
    return null;
  }

  registerOnValidatorChange(fn: () => void): void {
    this.onValidatorChange = fn;
  }

  private emit(): void {
    const complete = this.hour24 !== null && this.minute !== null;
    this.onChange(complete ? `${pad(this.hour24!)}:${pad(this.minute!)}` : null);
  }
}

function to12Hour(hour24: number): number {
  return hour24 % 12 === 0 ? 12 : hour24 % 12;
}

function to24Hour(hour12: number, meridiem: Meridiem): number {
  return (hour12 % 12) + (meridiem === 'PM' ? 12 : 0);
}
