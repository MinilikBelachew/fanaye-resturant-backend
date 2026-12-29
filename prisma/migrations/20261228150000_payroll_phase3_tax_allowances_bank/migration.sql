-- AlterTable: TenantSettings (configurable transport tax exempt cap, ETB 600 default)
ALTER TABLE "tenant_settings"
ADD COLUMN IF NOT EXISTS "transport_tax_exempt_cap" DECIMAL(10, 2) NOT NULL DEFAULT 600;

-- AlterTable: TenantStaffMembership (bank, Telebirr account, TIN, pension exemption)
ALTER TABLE "tenant_staff_memberships"
ADD COLUMN IF NOT EXISTS "bank_name" VARCHAR(80),
ADD COLUMN IF NOT EXISTS "bank_account_number" VARCHAR(60),
ADD COLUMN IF NOT EXISTS "tin_number" VARCHAR(40),
ADD COLUMN IF NOT EXISTS "pension_exempt" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: PayrollRun (allowances, income tax, employee & employer pension totals)
ALTER TABLE "payroll_runs"
ADD COLUMN IF NOT EXISTS "total_allowances" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "total_income_tax" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "total_employee_pension" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "total_employer_pension" DECIMAL(14, 2) NOT NULL DEFAULT 0;

-- AlterTable: PayrollLine (bank/TIN snapshot, allowances, taxable income, tax & pension breakdown)
ALTER TABLE "payroll_lines"
ADD COLUMN IF NOT EXISTS "bank_name" VARCHAR(80),
ADD COLUMN IF NOT EXISTS "bank_account_number" VARCHAR(60),
ADD COLUMN IF NOT EXISTS "tin_number" VARCHAR(40),
ADD COLUMN IF NOT EXISTS "pension_exempt" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "transport_allowance" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "meal_allowance" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "housing_allowance" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "bonus_amount" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "taxable_income" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "income_tax" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "employee_pension" DECIMAL(14, 2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "employer_pension" DECIMAL(14, 2) NOT NULL DEFAULT 0;
