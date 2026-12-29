-- AlterTable: TenantSettings (monthly payroll auto-draft schedule)
ALTER TABLE "tenant_settings"
ADD COLUMN IF NOT EXISTS "payroll_auto_draft_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "payroll_auto_draft_lead_days" INTEGER NOT NULL DEFAULT 2,
ADD COLUMN IF NOT EXISTS "payroll_auto_draft_scope" VARCHAR(24) NOT NULL DEFAULT 'PER_BRANCH';
