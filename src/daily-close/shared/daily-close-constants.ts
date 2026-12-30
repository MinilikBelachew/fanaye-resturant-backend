import { Prisma } from '@prisma/client';
import {
  DailyCloseBlockerDto,
  DailyCloseStationLineDto,
  DailyCloseSummaryDto,
  DailyCloseWaiterLineDto,
} from '../dto/daily-close-response.dto';

export const CREATE_COMMAND = 'daily_close.create';
export const LOCK_COMMAND = 'daily_close.lock';
export const OPEN_KITCHEN_STATES = [
  'CONFIRMED',
  'QUEUED',
  'ACKNOWLEDGED',
  'IN_PREPARATION',
  'READY',
  'DELAYED',
] as const;
export const DAY_CLOSE_ABANDON_REASON = 'Day closed – abandoned kitchen ticket';

const NON_BLOCKING_CLOSE_WARNING_CODES = new Set([
  'OPEN_KITCHEN_TICKET',
  'NEGATIVE_INVENTORY_BALANCE',
  'PENDING_STATION_TRANSFER',
]);

/** Kitchen tickets auto-cancel on lock; inventory/transfer issues stay non-blocking warnings. */
export function hardBlockers(
  blockers: DailyCloseBlockerDto[],
): DailyCloseBlockerDto[] {
  return blockers.filter(
    (blocker) => !NON_BLOCKING_CLOSE_WARNING_CODES.has(blocker.code),
  );
}

export type Snapshot = {
  summary: DailyCloseSummaryDto;
  waiters: DailyCloseWaiterLineDto[];
  stations: DailyCloseStationLineDto[];
  blockers: DailyCloseBlockerDto[];
  tableCount: number;
  orderCount: number;
  itemCount: number;
  managerOverrideCount: number;
  raw: {
    grossOrderValue: Prisma.Decimal;
    cancelledValue: Prisma.Decimal;
    netBilledSales: Prisma.Decimal;
    cashSales: Prisma.Decimal;
    verifiedTransferSales: Prisma.Decimal;
    pendingTransferAmount: Prisma.Decimal;
    suspiciousTransferAmount: Prisma.Decimal;
    cashierExpectedCash: Prisma.Decimal;
    cashierCountedCash: Prisma.Decimal;
    cashierVariance: Prisma.Decimal;
    undroppedWaiterCash: Prisma.Decimal;
    kitchenTicketValue: Prisma.Decimal;
  };
};
