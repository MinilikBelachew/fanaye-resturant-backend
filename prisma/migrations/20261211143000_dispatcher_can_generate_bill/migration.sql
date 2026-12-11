-- Per-branch toggle: dispatchers generate call-pickup bills without a cashier queue
ALTER TABLE "branch_settings"
ADD COLUMN IF NOT EXISTS "dispatcher_can_generate_bill" BOOLEAN NOT NULL DEFAULT false;
