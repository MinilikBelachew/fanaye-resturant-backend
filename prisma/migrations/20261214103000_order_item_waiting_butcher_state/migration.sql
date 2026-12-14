-- Allow butchery hold state + cannot-prepare on order_items.state
ALTER TABLE "order_items" DROP CONSTRAINT IF EXISTS "ck_order_items__state";

ALTER TABLE "order_items" ADD CONSTRAINT "ck_order_items__state"
  CHECK ("state" IN (
    'CONFIRMED',
    'WAITING_BUTCHER',
    'QUEUED',
    'ACKNOWLEDGED',
    'IN_PREPARATION',
    'READY',
    'SERVED',
    'CANCELLATION_REQUESTED',
    'CANCELLED',
    'CHANGE_REQUESTED',
    'BLOCKED',
    'REJECTED_BY_STATION',
    'CANNOT_PREPARE'
  ));
