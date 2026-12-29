-- Tenant & Branch payroll/calendar override toggles + PayrollRun setting snapshots
ALTER TABLE "tenant_settings"
  ADD COLUMN IF NOT EXISTS "payroll_mode" VARCHAR(24) NOT NULL DEFAULT 'SIMPLE_NET';

ALTER TABLE "branch_settings"
  ADD COLUMN IF NOT EXISTS "calendar_preference_override" VARCHAR(24),
  ADD COLUMN IF NOT EXISTS "payroll_mode_override" VARCHAR(24);

ALTER TABLE "payroll_runs"
  ADD COLUMN IF NOT EXISTS "calendar_mode" VARCHAR(24),
  ADD COLUMN IF NOT EXISTS "payroll_mode" VARCHAR(24);
