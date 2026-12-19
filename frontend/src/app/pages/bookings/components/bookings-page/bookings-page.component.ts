import { Component, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink, Router, ActivatedRoute } from '@angular/router';
import { NgbCalendar, NgbOffcanvas } from '@ng-bootstrap/ng-bootstrap';
import { BookingsService } from '../../../../core/services/bookings.service';
import { Booking, BookingSortDirection, BookingSortField, BookingsFilterState } from '../../../../shared/models/booking.model';
import { BookingsListComponent } from '../bookings-list/bookings-list.component';
import { BookingsFilterPanelComponent } from '../bookings-filter-panel/bookings-filter-panel.component';
import { BookingsColumnsPanelComponent } from '../bookings-columns-panel/bookings-columns-panel.component';
import { RoleService, UserRoleInfo } from '../../../../core/services/role.service';
import { take } from 'rxjs';
import { AuthService } from '@auth0/auth0-angular';
import {
  buildBookingSearchPredicate,
  buildBookingsPredicate,
  computePageNumbers,
  countActiveFilters,
  createDefaultBookingsFilterState,
  filterStateFromQueryParams,
  filterStateToQueryParams,
  sortBookings,
} from '../../../../shared/utils/bookings-filter.util';

/** URL query param holding the free-text search. */
const SEARCH_QUERY_PARAM = 'q';

@Component({
  selector: 'app-bookings-page',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    BookingsListComponent,
  ],
  templateUrl: './bookings-page.component.html',
  styleUrls: ['./bookings-page.component.scss'],
})
export class BookingsPageComponent implements OnInit, OnDestroy {
  allBookings: Booking[] = [];
  filteredBookings: Booking[] = [];
  loading = false;
  errorMessage = '';

  isAdmin: boolean = false;
  isDriver: boolean = false;
  isUser: boolean = false;
  verifiedEmail: boolean | undefined = false;

  customerBookings: Booking[] = [];
  loadingCustomerBookings = false;

  filterState!: BookingsFilterState;

  /** Free-text search (admin/driver only): narrows both tables after the filters. Kept in the URL as `q`. */
  searchText = '';
  private searchDebounce: ReturnType<typeof setTimeout> | null = null;

  currentPage = 1;
  pageSize = 10;
  totalPages = 1;

  // Second table (admin/driver only): overstayed + unknown-checkout parked bookings.
  // Independent of the date-range filter, but shares the same non-date filter criteria.
  overstayedBookings: Booking[] = [];
  filteredOverstayedBookings: Booking[] = [];
  loadingOverstayed = false;
  overstayedErrorMessage = '';
  overstayedCurrentPage = 1;
  overstayedTotalPages = 1;
  overstayedSortField: BookingSortField | null = null;
  overstayedSortDirection: BookingSortDirection = 'asc';

  constructor(
    private bookingsService: BookingsService,
    private calendar: NgbCalendar,
    private roleService: RoleService,
    private authService: AuthService,
    private router: Router,
    private route: ActivatedRoute,
    private offcanvasService: NgbOffcanvas,
  ) {}

  goToXReport(): void {
    this.router.navigate(['/admin/x-report']);
  }

  goToZReport(): void {
    this.router.navigate(['/admin/z-report']);
  }

  ngOnInit(): void {
    const queryParams: Record<string, string | null> = {};
    this.route.snapshot.queryParamMap.keys.forEach((key) => {
      queryParams[key] = this.route.snapshot.queryParamMap.get(key);
    });
    this.filterState = filterStateFromQueryParams(queryParams, this.createDefaultFilterState());
    this.searchText = queryParams[SEARCH_QUERY_PARAM] ?? '';

    this.loadBookings();
    this.checkUserRole();
    this.checkEmailVerification();
  }

  ngOnDestroy(): void {
    if (this.searchDebounce) clearTimeout(this.searchDebounce);
  }

  private getTodayDateString(): string {
    const today = this.calendar.getToday();
    const month = String(today.month).padStart(2, '0');
    const day = String(today.day).padStart(2, '0');
    return `${today.year}-${month}-${day}`;
  }

  private createDefaultFilterState(): BookingsFilterState {
    const today = this.getTodayDateString();
    // Active bookings only by default (Completed hidden); the user can change it in Filters.
    return {
      ...createDefaultBookingsFilterState(today, today, 'today'),
      status: ['bookingStatus_created', 'bookingStatus_checkedIn', 'bookingStatus_parked'],
    };
  }

  loadBookings(): void {
    this.loading = true;
    this.errorMessage = '';

    const params: { dateFrom?: string; dateTo?: string; filterBy?: 'check-ins' | 'check-outs' | 'both' } = {};
    if (this.filterState.dateFrom) {
      params.dateFrom = this.filterState.dateFrom;
    }
    if (this.filterState.dateTo) {
      params.dateTo = this.filterState.dateTo;
    }
    params.filterBy = 'both';

    this.bookingsService.getBookings(params).subscribe({
      next: (response) => {
        this.allBookings = response.data;
        this.applyFilters();
        this.loading = false;
      },
      error: (err) => {
        console.error('Failed to load bookings:', err);
        this.errorMessage = err.message || 'Failed to load bookings. Please try again.';
        this.loading = false;
      },
    });
  }

  /** A booking edited/deleted from either table can affect both (e.g. adding a check-out
   *  date moves a booking out of the overstayed table and into the main one), so refresh both. */
  refreshAfterBookingChange(): void {
    this.loadBookings();
    if (this.isAdmin || this.isDriver) {
      this.loadOverstayedBookings();
    }
  }

  /** Re-filters + re-sorts the already-fetched date-range set; no server round-trip. */
  applyFilters(): void {
    const filtered = this.allBookings.filter(this.buildPredicate());
    this.filteredBookings = sortBookings(filtered, this.filterState.sortField, this.filterState.sortDirection);
    this.totalPages = Math.ceil(this.filteredBookings.length / this.pageSize) || 1;
    this.currentPage = 1;
  }

  /** The filters, then (admins/drivers only) the free-text search. */
  private buildPredicate(): (booking: Booking) => boolean {
    const matchesFilters = buildBookingsPredicate(this.filterState);
    if (!(this.isAdmin || this.isDriver) || !this.searchText.trim()) return matchesFilters;
    const matchesSearch = buildBookingSearchPredicate(this.searchText, this.isAdmin);
    return (b) => matchesFilters(b) && matchesSearch(b);
  }

  onSearchInput(value: string): void {
    this.searchText = value;
    if (this.searchDebounce) clearTimeout(this.searchDebounce);
    this.searchDebounce = setTimeout(() => this.applySearch(), 200);
  }

  clearSearch(): void {
    if (this.searchDebounce) clearTimeout(this.searchDebounce);
    this.searchText = '';
    this.applySearch();
  }

  private applySearch(): void {
    this.searchDebounce = null;
    this.syncFiltersToUrl();
    this.applyFilters();
    this.applyOverstayedFilters();
  }

  private syncFiltersToUrl(): void {
    const queryParams = filterStateToQueryParams(this.filterState, this.createDefaultFilterState());
    if (this.searchText.trim()) queryParams[SEARCH_QUERY_PARAM] = this.searchText;
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      replaceUrl: true,
    });
  }

  get dateRangeLabel(): string {
    if (!this.filterState.dateFrom) return 'All dates';
    const from = this.formatDateForDisplay(this.filterState.dateFrom);
    const to = this.filterState.dateTo ? this.formatDateForDisplay(this.filterState.dateTo) : from;
    return from === to ? from : `${from} - ${to}`;
  }

  private formatDateForDisplay(dateStr: string): string {
    const [year, month, day] = dateStr.split('-');
    return `${day}/${month}/${year}`;
  }

  get activeFilterCount(): number {
    return countActiveFilters(this.filterState);
  }

  get dateRangeFilterForList(): { dateFrom: string | null; dateTo: string | null } {
    return { dateFrom: this.filterState.dateFrom, dateTo: this.filterState.dateTo };
  }

  get checkInByOptions(): string[] {
    return this.uniqueSorted(this.allBookings.map((b) => b.checkInBy));
  }

  get checkOutByOptions(): string[] {
    return this.uniqueSorted(this.allBookings.map((b) => b.checkOutBy));
  }

  private uniqueSorted(values: (string | null)[]): string[] {
    return Array.from(new Set(values.filter((v): v is string => !!v))).sort((a, b) => a.localeCompare(b));
  }

  openFiltersPanel(): void {
    const ref = this.offcanvasService.open(BookingsFilterPanelComponent, {
      position: 'end',
      panelClass: 'bookings-filter-offcanvas',
    });
    const instance = ref.componentInstance as BookingsFilterPanelComponent;
    instance.state = this.filterState;
    instance.isAdmin = this.isAdmin;
    instance.isUser = this.isUser;
    instance.enablePastDates = !this.isDriver;
    instance.showParkPlaceFilter = this.isAdmin || this.isDriver;
    instance.checkInByOptions = this.checkInByOptions;
    instance.checkOutByOptions = this.checkOutByOptions;

    instance.apply.subscribe((newState: BookingsFilterState) => this.onFiltersApplied(newState));
    instance.reset.subscribe(() => this.onFiltersReset());
  }

  /** Desktop only: show/hide and reorder the bookings table columns (saved per user). */
  openColumnsPanel(): void {
    const ref = this.offcanvasService.open(BookingsColumnsPanelComponent, {
      position: 'end',
      panelClass: 'bookings-filter-offcanvas',
    });
    (ref.componentInstance as BookingsColumnsPanelComponent).isAdmin = this.isAdmin;
  }

  private onFiltersApplied(newState: BookingsFilterState): void {
    const dateChanged = newState.dateFrom !== this.filterState.dateFrom || newState.dateTo !== this.filterState.dateTo;
    this.filterState = newState;
    this.syncFiltersToUrl();
    if (dateChanged) {
      this.loadBookings();
    } else {
      this.applyFilters();
    }
    // The overstayed table ignores the date range but shares every other filter field,
    // so it always needs re-filtering here regardless of what changed.
    this.applyOverstayedFilters();
  }

  private onFiltersReset(): void {
    this.filterState = this.createDefaultFilterState();
    this.syncFiltersToUrl();
    this.loadBookings();
    this.applyOverstayedFilters();
  }

  onSortChange(field: BookingSortField): void {
    if (this.filterState.sortField === field) {
      this.filterState = { ...this.filterState, sortDirection: this.filterState.sortDirection === 'asc' ? 'desc' : 'asc' };
    } else {
      this.filterState = { ...this.filterState, sortField: field, sortDirection: 'asc' };
    }
    this.syncFiltersToUrl();
    this.applyFilters();
  }

  get paginatedBookings(): Booking[] {
    const start = (this.currentPage - 1) * this.pageSize;
    const end = start + this.pageSize;
    return this.filteredBookings.slice(start, end);
  }

  get pageNumbers(): number[] {
    return computePageNumbers(this.currentPage, this.totalPages);
  }

  onPageChange(page: number): void {
    if (page >= 1 && page <= this.totalPages) {
      this.currentPage = page;
    }
  }

  // ---------- Overstayed / unknown-checkout table (admin/driver only) ----------

  loadOverstayedBookings(): void {
    this.loadingOverstayed = true;
    this.overstayedErrorMessage = '';

    this.bookingsService.getOverstayedBookings().subscribe({
      next: (response) => {
        this.overstayedBookings = response.data;
        this.applyOverstayedFilters();
        this.loadingOverstayed = false;
      },
      error: (err) => {
        console.error('Failed to load overstayed bookings:', err);
        this.overstayedErrorMessage = err.message || 'Failed to load overstayed bookings. Please try again.';
        this.loadingOverstayed = false;
      },
    });
  }

  /** Shares the same non-date filter criteria as the main table (status, plate, price, etc.). */
  applyOverstayedFilters(): void {
    const filtered = this.overstayedBookings.filter(this.buildPredicate());
    this.filteredOverstayedBookings = sortBookings(filtered, this.overstayedSortField, this.overstayedSortDirection);
    this.overstayedTotalPages = Math.ceil(this.filteredOverstayedBookings.length / this.pageSize) || 1;
    this.overstayedCurrentPage = 1;
  }

  onOverstayedSortChange(field: BookingSortField): void {
    if (this.overstayedSortField === field) {
      this.overstayedSortDirection = this.overstayedSortDirection === 'asc' ? 'desc' : 'asc';
    } else {
      this.overstayedSortField = field;
      this.overstayedSortDirection = 'asc';
    }
    this.applyOverstayedFilters();
  }

  get overstayedPaginatedBookings(): Booking[] {
    const start = (this.overstayedCurrentPage - 1) * this.pageSize;
    const end = start + this.pageSize;
    return this.filteredOverstayedBookings.slice(start, end);
  }

  get overstayedPageNumbers(): number[] {
    return computePageNumbers(this.overstayedCurrentPage, this.overstayedTotalPages);
  }

  onOverstayedPageChange(page: number): void {
    if (page >= 1 && page <= this.overstayedTotalPages) {
      this.overstayedCurrentPage = page;
    }
  }

  private checkUserRole(): void {
    this.roleService.getUserRole().subscribe({
      next: (roleInfo: UserRoleInfo) => {
        this.isDriver = roleInfo.isDriver;
        this.isAdmin = roleInfo.isAdmin;
        this.isUser = roleInfo.isUser;
        if (roleInfo.isUser) {
          this.loadCustomerBookingCards();
          this.stripCustomerIdentityFilters();
        }
        if (roleInfo.isAdmin || roleInfo.isDriver) {
          // The bookings may have been filtered before the role was known: apply the search now.
          if (this.searchText.trim()) this.applyFilters();
          this.loadOverstayedBookings();
        } else if (this.searchText) {
          // The search is for admins and drivers only: drop one left in the URL.
          this.searchText = '';
          this.syncFiltersToUrl();
        }
      },
    });
  }

  /** A customer only ever sees their own bookings (and never the parking place), so Name/Email/Mobile/Place filters can never
   *  narrow anything — the panel hides those inputs for isUser, but if a stale value somehow
   *  ended up in state (e.g. a bookmarked URL from before), clear it too so it can't silently
   *  filter their own list down to nothing with no visible control left to undo it. */
  private stripCustomerIdentityFilters(): void {
    if (!this.filterState.name && !this.filterState.email && !this.filterState.mobile && !this.filterState.parkPlace) return;
    this.filterState = { ...this.filterState, name: '', email: '', mobile: '', parkPlace: '' };
    this.syncFiltersToUrl();
    this.applyFilters();
  }

  private loadCustomerBookingCards(): void {
    this.loadingCustomerBookings = true;
    this.bookingsService.getBookings({ limit: 1000 }).subscribe({
      next: (response) => {
        this.customerBookings = response.data;
        this.loadingCustomerBookings = false;
      },
      error: (err) => {
        console.error('Failed to load booking history:', err);
        this.loadingCustomerBookings = false;
      },
    });
  }

  private isPastDate(dateStr: string | null): boolean {
    if (!dateStr) return false;
    const date = new Date(dateStr);
    date.setHours(0, 0, 0, 0);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return date < today;
  }

  private isFutureDate(dateStr: string | null): boolean {
    if (!dateStr) return false;
    const date = new Date(dateStr);
    date.setHours(0, 0, 0, 0);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return date > today;
  }

  get pastBookings(): Booking[] {
    return this.customerBookings
      .filter((b) => b.bookingStatusId === 'bookingStatus_completed' && this.isPastDate(b.dateTo))
      .sort((a, b) => (a.dateTo < b.dateTo ? 1 : -1))
      .slice(0, 10);
  }

  get upcomingBookings(): Booking[] {
    return this.customerBookings
      .filter((b) => b.bookingStatusId === 'bookingStatus_created' && this.isFutureDate(b.dateFrom))
      .sort((a, b) => (a.dateFrom < b.dateFrom ? -1 : 1));
  }

  formatBookingDate(dateStr: string | null): string {
    if (!dateStr) return '-';
    const date = new Date(dateStr);
    return date.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  formatBookingPrice(price: number | null): string {
    if (price === null) return '-';
    return `€${price.toFixed(2)}`;
  }

  private checkEmailVerification() {
    this.authService.user$.pipe(take(1)).subscribe((user) => {
      if (user) {
        this.verifiedEmail = user.email_verified;
      }
    });
  }
}
