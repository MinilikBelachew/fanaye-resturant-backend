-- Allow credit bill and session statuses used by eat-now-pay-later.
ALTER TABLE "bills" DROP CONSTRAINT IF EXISTS "ck_bills__status";
ALTER TABLE "bills"
ADD CONSTRAINT "ck_bills__status"
CHECK ("status" IN (
  'GENERATED',
  'PAYMENT_PENDING',
  'ON_CREDIT',
  'PAID',
  'CLOSED',
  'REOPEN_REQUESTED',
  'REOPENED'
));

ALTER TABLE "table_sessions" DROP CONSTRAINT IF EXISTS "ck_table_sessions__status";
ALTER TABLE "table_sessions"
ADD CONSTRAINT "ck_table_sessions__status"
CHECK ("status" IN (
  'OPEN',
  'ACTIVE_ORDER',
  'ATTENTION_REQUIRED',
  'BILL_REQUESTED',
  'BILL_READY',
  'PAYMENT_PENDING',
  'CREDIT',
  'PAID',
  'CLOSED'
));
