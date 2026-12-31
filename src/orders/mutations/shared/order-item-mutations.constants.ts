export const DIRECT_CANCEL_STATES = ['CONFIRMED', 'QUEUED', 'ACKNOWLEDGED'];
export const PROTECTED_CANCEL_STATES = ['IN_PREPARATION', 'READY', 'SERVED'];
export const DIRECT_CHANGE_STATES = ['QUEUED', 'ACKNOWLEDGED'];
export const PROTECTED_CHANGE_STATES = ['IN_PREPARATION', 'READY', 'SERVED'];
export const COOKED_WASTE_PREFIX = '[COOKED_WASTE] ';
export const SHIFT_OWNER_ROLES = ['WAITER', 'DISPATCHER'];

export type ApprovalPeriod = 'day' | 'week' | 'month';

export const approvalItemInclude = {
  requestedBy: true,
  decidedBy: true,
  orderItem: {
    include: {
      tableSession: { include: { table: true } },
      roomSession: { include: { hotelRoom: true } },
    },
  },
} as const;
