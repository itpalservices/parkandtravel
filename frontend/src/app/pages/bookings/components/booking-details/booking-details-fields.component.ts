import { Component, TemplateRef, ViewChild, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { NgbDatepickerModule, NgbDropdownModule, NgbModal, NgbModalRef } from '@ng-bootstrap/ng-bootstrap';
import { FormFieldErrorComponent } from '../../../../shared/components/form-field-error/form-field-error.component';
import { VehicleSelectComponent } from '../../../../shared/components/vehicle-select/vehicle-select.component';
import { TimeInputComponent } from '../../../../shared/components/time-input/time-input.component';
import { UppercaseInputDirective } from '../../../../shared/directives/uppercase-input.directive';
import { BookingDetailsState } from './booking-details.state';

/**
 * The booking's fields: customer, vehicle (with the customer's saved cars), dates, parking type,
 * wash service and the price summary. Shows the BookingDetailsState provided by the parent screen.
 */
import { DatepickerDayComponent } from '../../../../shared/components/datepicker-day/datepicker-day.component';
@Component({
  selector: 'app-booking-details-fields',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    FormsModule,
    NgbDatepickerModule,
    NgbDropdownModule,
    FormFieldErrorComponent,
    VehicleSelectComponent,
    UppercaseInputDirective,
    TimeInputComponent,
    DatepickerDayComponent,
  ],
  templateUrl: './booking-details-fields.component.html',
  styleUrls: ['./booking-details-fields.component.scss'],
})
export class BookingDetailsFieldsComponent {
  readonly state = inject(BookingDetailsState);
  private modalService = inject(NgbModal);
  private modalRef: NgbModalRef | null = null;

  @ViewChild('addCarModal') addCarModal!: TemplateRef<unknown>;

  openAddCarModal(): void {
    this.state.carForm.reset();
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
    this.state.saveNewCar(() => this.closeModal());
  }
}
