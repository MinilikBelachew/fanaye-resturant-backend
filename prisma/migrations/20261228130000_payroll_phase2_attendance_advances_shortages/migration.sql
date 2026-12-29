-- Phase 2: LeaveType.is_paid, PayrollLine attendance/proration & itemized deductions, StaffAdvance, and shortage link columns
ALTER TABLE "leave_types"
  ADD COLUMN IF NOT EXISTS "is_paid" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "payroll_lines"
  ADD COLUMN IF NOT EXISTS "scheduled_days" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "payable_days" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "worked_days" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "paid_leave_days" DECIMAL(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "unpaid_leave_days" DECIMAL(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "absent_days" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "absence_status" VARCHAR(16) NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS "absence_deduction" DECIMAL(14, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "advance_deduction" DECIMAL(14, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "shortage_deduction" DECIMAL(14, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "other_deductions" DECIMAL(14, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "prorated_note" VARCHAR(200);

-- Preserve existing manual deductions into other_deductions when migrating
UPDATE "payroll_lines"
  SET "other_deductions" = "deductions"
  WHERE "deductions" <> 0 AND "other_deductions" = 0;

CREATE TABLE IF NOT EXISTS "staff_advances" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID,
    "staff_membership_id" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "pay_method" VARCHAR(16) NOT NULL DEFAULT 'CASH',
    "given_date" DATE NOT NULL,
    "notes" VARCHAR(300),
    "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    "payroll_line_id" UUID,
    "recorded_by_membership_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_advances_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ix_staff_advances__tenant_member_status"
  ON "staff_advances"("tenant_id", "staff_membership_id", "status");
CREATE INDEX IF NOT EXISTS "ix_staff_advances__payroll_line"
  ON "staff_advances"("payroll_line_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_advances_tenant_id_fkey') THEN
    ALTER TABLE "staff_advances"
      ADD CONSTRAINT "staff_advances_tenant_id_fkey"
      FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_advances_branch_id_fkey') THEN
    ALTER TABLE "staff_advances"
      ADD CONSTRAINT "staff_advances_branch_id_fkey"
      FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_advances_staff_membership_id_fkey') THEN
    ALTER TABLE "staff_advances"
      ADD CONSTRAINT "staff_advances_staff_membership_id_fkey"
      FOREIGN KEY ("staff_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_advances_recorded_by_membership_id_fkey') THEN
    ALTER TABLE "staff_advances"
      ADD CONSTRAINT "staff_advances_recorded_by_membership_id_fkey"
      FOREIGN KEY ("recorded_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_advances_payroll_line_id_fkey') THEN
    ALTER TABLE "staff_advances"
      ADD CONSTRAINT "staff_advances_payroll_line_id_fkey"
      FOREIGN KEY ("payroll_line_id") REFERENCES "payroll_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "cashier_reconciliations"
  ADD COLUMN IF NOT EXISTS "shortage_payroll_line_id" UUID,
  ADD COLUMN IF NOT EXISTS "shortage_settled_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "ix_cashier_reconciliations__shortage_line"
  ON "cashier_reconciliations"("shortage_payroll_line_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cashier_reconciliations_shortage_payroll_line_id_fkey') THEN
    ALTER TABLE "cashier_reconciliations"
      ADD CONSTRAINT "cashier_reconciliations_shortage_payroll_line_id_fkey"
      FOREIGN KEY ("shortage_payroll_line_id") REFERENCES "payroll_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "daily_close_waiter_lines"
  ADD COLUMN IF NOT EXISTS "shortage_payroll_line_id" UUID,
  ADD COLUMN IF NOT EXISTS "shortage_settled_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "ix_daily_close_waiter_lines__shortage_line"
  ON "daily_close_waiter_lines"("shortage_payroll_line_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'daily_close_waiter_lines_shortage_payroll_line_id_fkey') THEN
    ALTER TABLE "daily_close_waiter_lines"
      ADD CONSTRAINT "daily_close_waiter_lines_shortage_payroll_line_id_fkey"
      FOREIGN KEY ("shortage_payroll_line_id") REFERENCES "payroll_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
