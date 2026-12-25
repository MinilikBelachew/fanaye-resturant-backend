import { UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import {
  businessDateUtc,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../../common/business-date';

export function num(
  value: Prisma.Decimal | number | string | null | undefined,
): number {
  if (value === null || value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function generateReservationCode(): string {
  const ymd = calendarYmd(new Date(), DEFAULT_BRANCH_TIMEZONE).replace(/-/g, '');
  const suffix = randomBytes(2).toString('hex').toUpperCase();
  return `RES-${ymd.slice(2)}-${suffix}`;
}

export function computeFolioTotals(row: {
  stayMode?: string;
  nights: number;
  hours?: number;
  hourlyBilling?: boolean;
  mealPlan: string;
  ratePerNightSnapshot: Prisma.Decimal | number;
  breakfastRateSnapshot: Prisma.Decimal | number;
  discountAmount: Prisma.Decimal | number;
  folioCharges?: Array<{
    chargeType: string;
    totalAmount: Prisma.Decimal | number;
  }>;
  payments?: Array<{
    paymentStage: string;
    amount: Prisma.Decimal | number;
  }>;
}) {
  const isDayUse = row.stayMode === 'DAY_USE';
  const nights = Math.max(1, row.nights || 1);
  const hours = Math.max(1, row.hours || 1);
  const rate = num(row.ratePerNightSnapshot);
  const roomChargesTotal = isDayUse
    ? row.hourlyBilling
      ? round2(hours * rate)
      : round2(rate)
    : round2(nights * rate);
  const breakfastChargesTotal =
    row.mealPlan === 'BREAKFAST'
      ? round2((isDayUse ? 1 : nights) * num(row.breakfastRateSnapshot))
      : 0;

  let foodChargesTotal = 0;
  let extraChargesTotal = 0;
  let creditAdjustmentsTotal = 0;
  for (const c of row.folioCharges ?? []) {
    const amt = num(c.totalAmount);
    if (c.chargeType === 'ROOM_SERVICE') foodChargesTotal += amt;
    else if (c.chargeType === 'DISCOUNT')
      creditAdjustmentsTotal += Math.abs(amt);
    else extraChargesTotal += amt;
  }
  foodChargesTotal = round2(foodChargesTotal);
  extraChargesTotal = round2(extraChargesTotal);
  const discountTotal = round2(
    num(row.discountAmount) + creditAdjustmentsTotal,
  );
  const subtotal = round2(
    roomChargesTotal +
      breakfastChargesTotal +
      foodChargesTotal +
      extraChargesTotal,
  );
  const totalDue = Math.max(0, round2(subtotal - discountTotal));

  let amountPaid = 0;
  for (const p of row.payments ?? []) {
    const raw = num(p.amount);
    amountPaid += p.paymentStage === 'REFUND' ? -Math.abs(raw) : raw;
  }
  amountPaid = round2(amountPaid);
  const balanceRemaining = round2(totalDue - amountPaid);

  const paymentStatus: 'PAID' | 'PARTIAL' | 'UNPAID' =
    totalDue <= 0.009 || balanceRemaining <= 0.009
      ? 'PAID'
      : amountPaid > 0.009
        ? 'PARTIAL'
        : 'UNPAID';

  return {
    roomChargesTotal,
    breakfastChargesTotal,
    foodChargesTotal,
    extraChargesTotal,
    discountTotal,
    subtotal,
    totalDue,
    amountPaid,
    balanceRemaining,
    paymentStatus,
  };
}

export function startOfLocalDay(
  date = new Date(),
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  return businessDateUtc(date, timeZone);
}

export function localYmd(
  date: Date,
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): string {
  if (date instanceof Date && !isNaN(date.getTime())) {
    return date.toISOString().slice(0, 10);
  }
  return calendarYmd(new Date(), timeZone);
}

export function parseCheckIn(raw: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split('-').map(Number);
    return new Date(y, m - 1, d, 14, 0, 0, 0);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new UnprocessableEntityException('Invalid check-in date.');
  }
  return parsed;
}

export function parseCheckout(raw: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split('-').map(Number);
    return new Date(y, m - 1, d, 12, 0, 0, 0);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new UnprocessableEntityException('Invalid checkout date.');
  }
  return parsed;
}

export function computeNights(startAt: Date, endAt: Date): number {
  const s = startOfLocalDay(startAt).getTime();
  const e = startOfLocalDay(endAt).getTime();
  const diffDays = Math.round((e - s) / (24 * 60 * 60 * 1000));
  return Math.max(1, diffDays);
}

export function computeHours(startAt: Date, endAt: Date): number {
  const diffMs = Math.max(0, endAt.getTime() - startAt.getTime());
  return Math.max(1, Math.ceil(diffMs / (60 * 60 * 1000)));
}

/** Nights from check-in calendar day through the day before planned checkout. */
export function eachBusinessNight(
  checkInAt: Date,
  plannedCheckOutAt: Date,
): Date[] {
  const nights: Date[] = [];
  const cursor = startOfLocalDay(checkInAt);
  const lastNight = startOfLocalDay(plannedCheckOutAt);
  lastNight.setDate(lastNight.getDate() - 1);
  while (cursor <= lastNight) {
    nights.push(new Date(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return nights;
}

export function isWithinLocalWindow(
  fromHm: string,
  toHm: string,
  now = new Date(),
): boolean {
  const [fh, fm] = fromHm.split(':').map(Number);
  const [th, tm] = toHm.split(':').map(Number);
  const minutes = now.getHours() * 60 + now.getMinutes();
  const from = fh * 60 + fm;
  const to = th * 60 + tm;
  if (from <= to) return minutes >= from && minutes <= to;
  return minutes >= from || minutes <= to;
}

export function toRoomDto(row: {
  id: string;
  roomNumber: string;
  roomType: string;
  floor: string | null;
  wing: string | null;
  pricePerNight: Prisma.Decimal | number;
  dayUseRate: Prisma.Decimal | number;
  hourlyRate: Prisma.Decimal | number;
  breakfastRatePerNight: Prisma.Decimal | number;
  maxGuests: number;
  notes: string | null;
  status: string;
  sortOrder: number;
  defaultWaiterMembershipId: string | null;
  defaultWaiter: { id: string; employeeDisplayName: string } | null;
  stays: Array<{
    id: string;
    status: string;
    guestName: string;
    mealPlan: string;
    checkInAt: Date;
    plannedCheckInAt: Date | null;
    plannedCheckOutAt: Date;
    reservationCode: string | null;
  }>;
}) {
  const inHouse = row.stays.find((s) => s.status === 'IN_HOUSE') ?? null;
  const upcoming = row.stays
    .filter((s) => s.status === 'RESERVED')
    .sort(
      (a, b) =>
        (a.plannedCheckInAt ?? a.checkInAt).getTime() -
        (b.plannedCheckInAt ?? b.checkInAt).getTime(),
    );
  const nextRes = upcoming[0] ?? null;

  return {
    id: row.id,
    roomNumber: row.roomNumber,
    roomType: row.roomType,
    floor: row.floor,
    wing: row.wing,
    pricePerNight: num(row.pricePerNight),
    dayUseRate: num(row.dayUseRate),
    hourlyRate: num(row.hourlyRate),
    breakfastRatePerNight: num(row.breakfastRatePerNight),
    maxGuests: row.maxGuests,
    notes: row.notes,
    status: row.status,
    sortOrder: row.sortOrder,
    defaultWaiterMembershipId: row.defaultWaiterMembershipId,
    defaultWaiterName: row.defaultWaiter?.employeeDisplayName ?? null,
    stayId: inHouse?.id ?? null,
    guestName: inHouse?.guestName ?? null,
    mealPlan: inHouse?.mealPlan ?? null,
    upcomingReservationsCount: upcoming.length,
    nextReservation: nextRes
      ? {
          id: nextRes.id,
          reservationCode: nextRes.reservationCode,
          guestName: nextRes.guestName,
          plannedCheckInAt: nextRes.plannedCheckInAt ?? nextRes.checkInAt,
          plannedCheckOutAt: nextRes.plannedCheckOutAt,
        }
      : null,
  };
}

export function toStayDto(row: {
  id: string;
  hotelRoomId: string;
  guestName: string;
  guestPhone: string | null;
  adults: number;
  kids: number;
  stayMode: string;
  mealPlan: string;
  status: string;
  reservationCode: string | null;
  guestIdImageUrl: string | null;
  plannedCheckInAt: Date | null;
  checkInAt: Date;
  plannedCheckOutAt: Date;
  checkedOutAt: Date | null;
  ratePerNightSnapshot: Prisma.Decimal | number;
  breakfastRateSnapshot: Prisma.Decimal | number;
  nights: number;
  hours: number;
  hourlyBilling: boolean;
  discountAmount: Prisma.Decimal | number;
  notes: string | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  hotelRoom: {
    roomNumber: string;
    roomType: string;
    floor: string | null;
    wing: string | null;
    status: string;
  };
  entitlements?: Array<{
    id: string;
    mealType: string;
    businessDate: Date;
    qtyAllowed: number;
    qtyUsed: number;
  }>;
  folioCharges?: Array<{
    chargeType: string;
    totalAmount: Prisma.Decimal | number;
  }>;
  payments?: Array<{
    paymentStage: string;
    amount: Prisma.Decimal | number;
  }>;
  sessions?: Array<{
    id: string;
    status: string;
    version: number;
  }>;
}) {
  const totals = computeFolioTotals(row);
  const openSession = row.sessions?.[0] ?? null;
  return {
    id: row.id,
    reservationCode: row.reservationCode,
    hotelRoomId: row.hotelRoomId,
    roomNumber: row.hotelRoom.roomNumber,
    roomType: row.hotelRoom.roomType,
    floor: row.hotelRoom.floor,
    wing: row.hotelRoom.wing,
    roomStatus: row.hotelRoom.status,
    guestName: row.guestName,
    guestPhone: row.guestPhone,
    adults: row.adults,
    kids: row.kids,
    stayMode: row.stayMode || 'OVERNIGHT',
    mealPlan: row.mealPlan,
    status: row.status,
    plannedCheckInAt: row.plannedCheckInAt ?? row.checkInAt,
    checkInAt: row.checkInAt,
    plannedCheckOutAt: row.plannedCheckOutAt,
    checkedOutAt: row.checkedOutAt,
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
    guestIdImageUrl: row.guestIdImageUrl ?? null,
    notes: row.notes,
    nights: row.nights,
    hours: row.hours,
    hourlyBilling: row.hourlyBilling,
    ratePerNight: num(row.ratePerNightSnapshot),
    breakfastRatePerNight: num(row.breakfastRateSnapshot),
    discountAmount: num(row.discountAmount),
    ...totals,
    openSessionId: openSession?.id ?? null,
    openSessionStatus: openSession?.status ?? null,
    openSessionVersion: openSession?.version ?? null,
    entitlements: (row.entitlements ?? []).map((e) => ({
      id: e.id,
      mealType: e.mealType,
      businessDate: localYmd(e.businessDate),
      qtyAllowed: e.qtyAllowed,
      qtyUsed: e.qtyUsed,
      qtyRemaining: Math.max(0, e.qtyAllowed - e.qtyUsed),
    })),
  };
}
