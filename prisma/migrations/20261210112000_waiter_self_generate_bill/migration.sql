-- Allow per-branch toggle so waiters can directly generate bills without a cashier queue
ALTER TABLE "branch_settings"
ADD COLUMN IF NOT EXISTS "waiter_can_generate_bill" BOOLEAN NOT NULL DEFAULT false;
