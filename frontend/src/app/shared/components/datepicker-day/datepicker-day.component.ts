import { ChangeDetectionStrategy, Component, Input, computed, inject, signal } from '@angular/core';
import { NgbDateStruct } from '@ng-bootstrap/ng-bootstrap';
import { SettingsService } from '../../../core/services/settings.service';
import { findDayOff } from '../../utils/days-off.util';

/**
 * A booking datepicker day: looks like ng-bootstrap's own day (whose component it does not export,
 * so its look is copied here) and, on a day off, is struck through with its name as a tooltip.
 * Use it as the picker's [dayTemplate]:
 *
 *   <ng-template #dayTpl let-date let-currentMonth="currentMonth" let-selected="selected"
 *                let-disabled="disabled" let-focused="focused">
 *     <div appDatepickerDay [date]="date" [currentMonth]="currentMonth" [selected]="selected"
 *          [disabled]="disabled" [focused]="focused"></div>
 *   </ng-template>
 */
@Component({
  selector: '[appDatepickerDay]',
  standalone: true,
  template: `{{ date.day }}`,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'btn-light',
    '[class.bg-primary]': 'selected',
    '[class.text-white]': 'selected',
    '[class.text-muted]': 'muted',
    '[class.outside]': 'muted',
    '[class.active]': 'focused',
    '[class.day-off]': '!!dayOff()',
    '[attr.title]': 'dayOffTitle()',
  },
  styles: [
    `
      /* ng-bootstrap's day look (NgbDatepickerDayView) */
      :host {
        display: block;
        text-align: center;
        width: 2rem;
        height: 2rem;
        line-height: 2rem;
        border-radius: 0.25rem;
        background: transparent;
      }
      :host(:hover:not(.bg-primary)),
      :host(.active:not(.bg-primary)) {
        background-color: var(--bs-tertiary-bg);
        outline: 1px solid var(--bs-border-color);
      }
      :host(.outside) {
        opacity: 0.5;
      }
      :host(.day-off:not(.bg-primary)) {
        text-decoration: line-through;
        color: #dc3545 !important;
      }
    `,
  ],
})
export class DatepickerDayComponent {
  private readonly settings = inject(SettingsService);
  private readonly dateSignal = signal<NgbDateStruct | null>(null);

  @Input({ required: true }) set date(value: NgbDateStruct) {
    this.dateSignal.set(value);
  }
  get date(): NgbDateStruct {
    return this.dateSignal()!;
  }
  @Input() currentMonth = 0;
  @Input() selected = false;
  @Input() disabled = false;
  @Input() focused = false;

  readonly dayOff = computed(() => findDayOff(this.settings.daysOff(), this.dateSignal()));
  readonly dayOffTitle = computed(() => {
    const dayOff = this.dayOff();
    if (!dayOff) return null;
    return dayOff.name ? `Closed: ${dayOff.name}` : 'Closed (day off)';
  });

  get muted(): boolean {
    return !this.selected && (this.date.month !== this.currentMonth || this.disabled);
  }
}
