import { type WaiterFloorMode } from '../../common/waiter-floor-access';
import { type WeekdayCode } from '../../common/business-date';

export const OPEN_SESSION = {
  closedAt: null,
  status: { not: 'CLOSED' },
} as const;

/** Waiting at station — not cooking yet. */
export const QUEUED_STATES = ['QUEUED', 'CONFIRMED'];
/** Station has started the dish. */
export const COOKING_STATES = ['ACKNOWLEDGED', 'IN_PREPARATION'];
export const READY_STATE = 'READY';
export const START_COMMAND = 'table_session.start';
export const CLOSE_COMMAND = 'table_session.close';
export const CALL_PICKUP_LOCATION = 'CALL_PICKUP';

export type BranchBusinessDay = {
  now: Date;
  timeZone: string;
  cutoffHour: number;
  dayCode: WeekdayCode;
  ymd: string;
  businessDate: Date;
  waiterFloorMode: WaiterFloorMode;
};
