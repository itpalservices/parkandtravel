export interface CheckInOutItem {
  id: string;
  plateNo: string;
  customerName: string;
  phoneNumber: string;
  phoneCode: string | null;
  date: string;
  time: string;
  flightNumber: string;
}

export interface DashboardStats {
  totalCars: number;
  todayCheckIns: number;
  todayCheckInsAmount: number;
  todayCheckOuts: number;
  todayCheckOutsAmount: number;
  carsForWashToday: number;
  carsForWashTomorrow: number;
}

export interface DashboardDetailItem {
  id: string;
  customerName: string;
  phoneNumber: string;
  phoneCode: string | null;
  plateNo: string;
  vehicleModel: string;
  checkIn: string;
  checkOut: string;
  parkPlace?: string;
  /** Only for the period cards, which mix statuses. */
  bookingStatus?: string;
}

/** Totals for the chosen period (check-in / check-out dates, any status except deleted). */
export interface PeriodStats {
  checkIns: number;
  checkInsAmount: number;
  checkInsWithoutPrice: number;
  checkOuts: number;
  checkOutsAmount: number;
  checkOutsWithoutPrice: number;
}

export type CardType =
  | 'total-cars'
  | 'today-check-ins'
  | 'today-check-outs'
  | 'wash-today'
  | 'wash-tomorrow'
  | 'period-check-ins'
  | 'period-check-outs';

/** One key per sortable dashboard-details column. */
export type DashboardSortField = 'customerName' | 'plateNo' | 'vehicleModel' | 'parkPlace' | 'checkIn' | 'checkOut' | 'bookingStatus';

export type DashboardSortDirection = 'asc' | 'desc';