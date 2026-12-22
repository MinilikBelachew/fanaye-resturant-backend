-- Allow MANAGER_FORCE_CLOSE source_type when managers force-close a cashier drawer and drop cash to safe.
ALTER TABLE "cash_ledger_entries"
  DROP CONSTRAINT IF EXISTS "ck_cash_ledger_entries__source_type";

ALTER TABLE "cash_ledger_entries"
  ADD CONSTRAINT "ck_cash_ledger_entries__source_type"
  CHECK ("source_type" IN (
    'PAYMENT',
    'CASH_DROP',
    'FINANCIAL_SESSION',
    'ADJUSTMENT',
    'SHIFT_HANDOVER',
    'WAITER_SHIFT_HANDOVER',
    'MANAGER_FORCE_CLOSE'
  ));
