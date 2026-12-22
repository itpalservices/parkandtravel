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
  /** Received card: money taken from this booking in the period, and its parts. */
  receivedAmount?: number;
  paymentLines?: PaymentLine[];
  /** Pending card: price (incl. extra fee), money paid, discounts given, and what is still owed. */
  price?: number;
  paid?: number;
  discount?: number;
  balance?: number;
}

export type PaymentStage = 'booking' | 'update' | 'checkin' | 'checkout';
export type ReceivedMethod = 'online' | 'cash' | 'card';

/** One part of a booking's money received in the period, e.g. check-in, cash, EUR 40. */
export interface PaymentLine {
  stage: PaymentStage;
  method: ReceivedMethod;
  amount: number;
  /** First payment of this stage and method in the period, YYYY-MM-DD (Cyprus time). */
  date: string;
}

/** Period cards. Received: money taken in the period (by payment date). Pending: bookings
 *  checking out in the period that still owe money. */
export interface PeriodStats {
  receivedTotal: number;
  receivedBookings: number;
  receivedByMethod: { online: number; cash: number; card: number };
  pendingTotal: number;
  pendingBookings: number;
  /** Checking out in the period with no price yet. */
  pendingWithoutPrice: number;
  /** Still open with no check-out date (TBC): not counted in Pending. */
  pendingOpenEnded: number;
}

export type CardType =
  | 'total-cars'
  | 'today-check-ins'
  | 'today-check-outs'
  | 'wash-today'
  | 'wash-tomorrow'
  | 'period-received'
  | 'period-pending';

/** One key per sortable dashboard-details column. */
export type DashboardSortField = 'customerName' | 'plateNo' | 'vehicleModel' | 'parkPlace' | 'checkIn' | 'checkOut' | 'bookingStatus' | 'amount';

export type DashboardSortDirection = 'asc' | 'desc';