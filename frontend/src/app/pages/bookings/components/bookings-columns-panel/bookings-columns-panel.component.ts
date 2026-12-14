import { Component, inject } from '@angular/core';
import { NgbActiveOffcanvas } from '@ng-bootstrap/ng-bootstrap';
import { BookingSortField } from '../../../../shared/models/booking.model';
import { BookingTableColumn, columnsForRole } from '../bookings-list/bookings-table-columns';
import { BookingsTableLayoutService } from '../bookings-list/bookings-table-layout.service';

/**
 * Side panel (opened next to Filters on desktop) to show/hide and drag-reorder the bookings table
 * columns. Changes apply immediately to both bookings tables and are saved for the current user.
 * The Actions column is fixed and not listed.
 */
@Component({
  selector: 'app-bookings-columns-panel',
  standalone: true,
  templateUrl: './bookings-columns-panel.component.html',
  styleUrls: ['./bookings-columns-panel.component.scss'],
})
export class BookingsColumnsPanelComponent {
  private readonly activeOffcanvas = inject(NgbActiveOffcanvas);
  private readonly tableLayout = inject(BookingsTableLayoutService);

  /** Set by the opener: admin-only columns are listed only for admins. */
  isAdmin = false;

  /** Position (in columns) of the row being dragged, and of the row it is over. */
  dragIndex: number | null = null;
  dragOverIndex: number | null = null;

  /** Columns this user's role may see, in the saved order (shown and hidden). */
  get columns(): BookingTableColumn[] {
    return columnsForRole(this.tableLayout.layout(), this.isAdmin);
  }

  get visibleCount(): number {
    const hidden = new Set(this.tableLayout.layout().hidden);
    return this.columns.filter((c) => !hidden.has(c.id)).length;
  }

  isHidden(id: BookingSortField): boolean {
    return this.tableLayout.layout().hidden.includes(id);
  }

  /** At least one column besides Actions must stay visible. */
  canToggle(id: BookingSortField): boolean {
    return this.isHidden(id) || this.visibleCount > 1;
  }

  toggle(id: BookingSortField): void {
    if (!this.canToggle(id)) return;
    const layout = this.tableLayout.layout();
    const hidden = layout.hidden.includes(id) ? layout.hidden.filter((h) => h !== id) : [...layout.hidden, id];
    this.tableLayout.update({ ...layout, hidden });
  }

  onDragStart(event: DragEvent, index: number): void {
    this.dragIndex = index;
    event.dataTransfer?.setData('text/plain', String(index)); // required by Firefox to start a drag
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  }

  onDragOver(event: DragEvent, index: number): void {
    if (this.dragIndex === null) return;
    event.preventDefault(); // allows dropping here
    this.dragOverIndex = index;
  }

  onDrop(event: DragEvent, index: number): void {
    event.preventDefault();
    const from = this.dragIndex;
    this.onDragEnd();
    if (from === null || from === index) return;

    const listed = this.columns.map((c) => c.id);
    const [moved] = listed.splice(from, 1);
    listed.splice(index, 0, moved);

    // Columns this role cannot see (admin-only) keep their place in the saved order.
    const layout = this.tableLayout.layout();
    const allowed = new Set(listed);
    let next = 0;
    const order = layout.order.map((id) => (allowed.has(id) ? listed[next++] : id));
    this.tableLayout.update({ ...layout, order });
  }

  onDragEnd(): void {
    this.dragIndex = null;
    this.dragOverIndex = null;
  }

  onReset(): void {
    this.tableLayout.reset();
  }

  onClose(): void {
    this.activeOffcanvas.dismiss();
  }
}
