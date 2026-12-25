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

/** Kitchen tickets are auto-cancelled on lock; they must not block readiness. */
export function hardBlockers(
  blockers: DailyCloseBlockerDto[],
): DailyCloseBlockerDto[] {
  return blockers.filter((blocker) => blocker.code !== 'OPEN_KITCHEN_TICKET');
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
