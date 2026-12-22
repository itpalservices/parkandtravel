import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { Subscription } from 'rxjs';
import { DateRangePickerComponent, DateRange } from '../../shared/components/date-range-picker/date-range-picker.component';
import { ApiService } from '../../core/services/api.service';
import { CardType, CheckInOutItem, DashboardStats, PeriodStats } from '../../shared/models/dashboard.model';
import { DashboardDetailsComponent } from './dashboard-details/dashboard-details.component';
import { buildTelHref } from '../../shared/utils/phone.util';

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [CommonModule, RouterLink, DateRangePickerComponent],
  templateUrl: './dashboard.component.html',
  styleUrl: './dashboard.component.scss'
})
export class DashboardComponent implements OnInit {
  private apiService = inject(ApiService);
  private modalService = inject(NgbModal);

  stats: DashboardStats = {
    totalCars: 0,
    todayCheckIns: 0,
    todayCheckInsAmount: 0,
    todayCheckOuts: 0,
    todayCheckOutsAmount: 0,
    carsForWashToday: 0,
    carsForWashTomorrow: 0
  };

  loading = true;
  loadingCheckIns = true;
  loadingCheckOuts = true;

  upcomingCheckIns: CheckInOutItem[] = [];
  upcomingCheckOuts: CheckInOutItem[] = [];

  private checkInDateRange: DateRange | null = null;
  private checkOutDateRange: DateRange | null = null;

  /** "Period" cards: money received and money still pending between two dates (default: the current month). */
  periodStats: PeriodStats | null = null;
  loadingPeriod = true;
  periodFrom = '';
  periodTo = '';
  private periodRequest?: Subscription;

  ngOnInit(): void {
    this.loadDashboardStats();
    const now = new Date();
    this.loadPeriodStats(
      this.formatDateForApi(new Date(now.getFullYear(), now.getMonth(), 1)),
      this.formatDateForApi(new Date(now.getFullYear(), now.getMonth() + 1, 0)),
    );
    const today = new Date();
    const todayStr = this.formatDateForApi(today);
    this.loadCheckIns(todayStr, todayStr);
    this.loadCheckOuts(todayStr, todayStr);
  }

  private formatDateForApi(date: Date): string {
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private loadDashboardStats(): void {
    this.loading = true;
    this.apiService.get<DashboardStats>('/dashboard/stats').subscribe({
      next: (stats) => {
        this.stats = stats;
        this.loading = false;
      },
      error: (err) => {
        console.error('Error loading dashboard stats:', err);
        this.loading = false;
      }
    });
  }

  private loadPeriodStats(dateFrom: string, dateTo: string): void {
    this.periodFrom = dateFrom;
    this.periodTo = dateTo;
    this.loadingPeriod = true;
    this.periodRequest?.unsubscribe(); // a newer period replaces a slower, older answer
    this.periodRequest = this.apiService
      .get<PeriodStats>(`/dashboard/period-stats?dateFrom=${dateFrom}&dateTo=${dateTo}`)
      .subscribe({
        next: (stats) => {
          this.periodStats = stats;
          this.loadingPeriod = false;
        },
        error: (err) => {
          console.error('Error loading period stats:', err);
          this.periodStats = null;
          this.loadingPeriod = false;
        },
      });
  }

  onPeriodRangeChange(range: DateRange): void {
    if (range.from && range.to) {
      this.loadPeriodStats(this.formatDateForApi(range.from), this.formatDateForApi(range.to));
    }
  }

  /** "01/12/2026 - 31/12/2026" for the detail list's title. */
  private periodLabel(): string {
    const show = (iso: string) => iso.split('-').reverse().join('/');
    return this.periodFrom === this.periodTo ? show(this.periodFrom) : `${show(this.periodFrom)} - ${show(this.periodTo)}`;
  }

  /** `tel:` link for an Upcoming Check-In/Out item's phone, or null when it has none. */
  getTelHref(item: CheckInOutItem): string | null {
    return buildTelHref(item.phoneCode, item.phoneNumber);
  }

  private loadCheckIns(dateFrom: string, dateTo: string): void {
    this.loadingCheckIns = true;
    this.apiService.get<CheckInOutItem[]>(`/dashboard/check-ins?dateFrom=${dateFrom}&dateTo=${dateTo}`).subscribe({
      next: (checkIns) => {
        this.upcomingCheckIns = checkIns;
        this.loadingCheckIns = false;
      },
      error: (err) => {
        console.error('Error loading check-ins:', err);
        this.loadingCheckIns = false;
      }
    });
  }

  private loadCheckOuts(dateFrom: string, dateTo: string): void {
    this.loadingCheckOuts = true;
    this.apiService.get<CheckInOutItem[]>(`/dashboard/check-outs?dateFrom=${dateFrom}&dateTo=${dateTo}`).subscribe({
      next: (checkOuts) => {
        this.upcomingCheckOuts = checkOuts;
        this.loadingCheckOuts = false;
      },
      error: (err) => {
        console.error('Error loading check-outs:', err);
        this.loadingCheckOuts = false;
      }
    });
  }

  onCheckInDateRangeChange(range: DateRange): void {
    this.checkInDateRange = range;
    if (range.from && range.to) {
      const dateFrom = this.formatDateForApi(range.from);
      const dateTo = this.formatDateForApi(range.to);
      this.loadCheckIns(dateFrom, dateTo);
    }
  }

  onCheckOutDateRangeChange(range: DateRange): void {
    this.checkOutDateRange = range;
    if (range.from && range.to) {
      const dateFrom = this.formatDateForApi(range.from);
      const dateTo = this.formatDateForApi(range.to);
      this.loadCheckOuts(dateFrom, dateTo);
    }
  }

  openCardDetails(cardType: CardType): void {
    const isMoneyCard = cardType === 'period-received' || cardType === 'period-pending';
    const modalRef = this.modalService.open(DashboardDetailsComponent, {
      size: isMoneyCard ? 'xl' : 'lg',
      centered: true
    });
    modalRef.componentInstance.cardType = cardType;
    if (isMoneyCard) {
      modalRef.componentInstance.dateFrom = this.periodFrom;
      modalRef.componentInstance.dateTo = this.periodTo;
      modalRef.componentInstance.cardTitle = `${cardType === 'period-received' ? 'Received' : 'Pending'} (${this.periodLabel()})`;
    }
  }
}
