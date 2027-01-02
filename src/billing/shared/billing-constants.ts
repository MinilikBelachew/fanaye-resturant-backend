export const REQUEST_COMMAND = 'bill.request';
export const GENERATE_COMMAND = 'bill.generate';
export const WAITER_GENERATE_COMMAND = 'bill.waiter_generate_table';
export const WAITER_GENERATE_OUTSIDE_COMMAND = 'bill.waiter_generate_outside';
export const CASH_COMMAND = 'payment.cash';
export const TRANSFER_COMMAND = 'payment.transfer';

export const REQUESTABLE = ['OPEN', 'ACTIVE_ORDER', 'ATTENTION_REQUIRED'];
export const PAYABLE_BILL_STATUSES = ['GENERATED', 'PAYMENT_PENDING', 'ON_CREDIT'];
/** Waiter-like roles that own a table session (not a CASL subject — ownership). */
export const SHIFT_OWNER_ROLES = ['WAITER', 'DISPATCHER'];
export const CHARGEABLE_ITEM = (state: string, cancelledAt: Date | null) =>
  !cancelledAt && !['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(state);
