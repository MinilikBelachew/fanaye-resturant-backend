import { Prisma } from '@prisma/client';

/** Full include for single-stay folio / mutations that need rich graphs. */
export const STAY_SUMMARY_INCLUDE = {
  hotelRoom: true,
  entitlements: {
    orderBy: { businessDate: 'asc' as const },
  },
  folioCharges: {
    where: { voidedAt: null },
    orderBy: { createdAt: 'asc' as const },
  },
  payments: {
    where: { voidedAt: null },
    orderBy: { paidAt: 'asc' as const },
  },
  sessions: {
    where: { status: { not: 'CLOSED' } },
    take: 1,
    orderBy: { openedAt: 'desc' as const },
    select: { id: true, status: true, version: true },
  },
} satisfies Prisma.RoomStayInclude;

/**
 * Slim include for Front Desk lists + KPI summary.
 * Enough for computeFolioTotals / toStayDto without shipping full charge rows.
 */
export const STAY_LIST_INCLUDE = {
  hotelRoom: {
    select: {
      roomNumber: true,
      roomType: true,
      floor: true,
      wing: true,
      status: true,
    },
  },
  entitlements: {
    orderBy: { businessDate: 'asc' as const },
    select: {
      id: true,
      mealType: true,
      businessDate: true,
      qtyAllowed: true,
      qtyUsed: true,
    },
  },
  folioCharges: {
    where: { voidedAt: null },
    select: { chargeType: true, totalAmount: true },
  },
  payments: {
    where: { voidedAt: null },
    select: { paymentStage: true, amount: true },
  },
  sessions: {
    where: { status: { not: 'CLOSED' } },
    take: 1,
    orderBy: { openedAt: 'desc' as const },
    select: { id: true, status: true, version: true },
  },
} satisfies Prisma.RoomStayInclude;
