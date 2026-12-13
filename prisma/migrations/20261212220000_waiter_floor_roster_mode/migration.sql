-- Waiter floor mode: SHIFT (clock-in) vs ROSTER (daily table assign, no clock-in UI).
-- business_day_cutoff_hour: local hour when the business day rolls (0 = midnight, 6 = after late night).

ALTER TABLE "branch_settings"
  ADD COLUMN IF NOT EXISTS "waiter_floor_mode" VARCHAR(16) NOT NULL DEFAULT 'SHIFT';

ALTER TABLE "branch_settings"
  ADD COLUMN IF NOT EXISTS "business_day_cutoff_hour" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "branch_settings"
  DROP CONSTRAINT IF EXISTS "chk_branch_settings__waiter_floor_mode";

ALTER TABLE "branch_settings"
  ADD CONSTRAINT "chk_branch_settings__waiter_floor_mode"
  CHECK ("waiter_floor_mode" IN ('SHIFT', 'ROSTER'));

ALTER TABLE "branch_settings"
  DROP CONSTRAINT IF EXISTS "chk_branch_settings__business_day_cutoff_hour";

ALTER TABLE "branch_settings"
  ADD CONSTRAINT "chk_branch_settings__business_day_cutoff_hour"
  CHECK ("business_day_cutoff_hour" >= 0 AND "business_day_cutoff_hour" <= 23);
