-- Migration: add_butchery_feature
-- 1. Add 'BUTCHER' to roles check constraint and seed role id 11
ALTER TABLE "roles" DROP CONSTRAINT IF EXISTS "ck_roles__code";
ALTER TABLE "roles" ADD CONSTRAINT "ck_roles__code"
  CHECK ("code" IN (
    'OWNER_ADMIN',
    'MANAGER',
    'WAITER',
    'CASHIER',
    'STATION_OPERATOR',
    'DISPATCHER',
    'STORE_MANAGER',
    'RECEPTIONIST',
    'DRIVER',
    'CHEF',
    'BUTCHER'
  ));

INSERT INTO "roles" ("id", "code", "name", "is_system")
VALUES (11, 'BUTCHER', 'Butcher', true)
ON CONFLICT ("id") DO UPDATE
SET "code" = EXCLUDED."code",
    "name" = EXCLUDED."name";

-- 2. Add butchery_enabled toggle to branch_settings
ALTER TABLE "branch_settings"
  ADD COLUMN IF NOT EXISTS "butchery_enabled" BOOLEAN NOT NULL DEFAULT false;

-- 3. Create isolated butchery_sales table for takeaway meat sales + 2nd butcher approval
CREATE TABLE IF NOT EXISTS "butchery_sales" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "branch_id" UUID NOT NULL,
  "business_date" DATE NOT NULL,
  "sale_number" VARCHAR(40) NOT NULL,
  "menu_item_id" UUID,
  "item_name_snapshot" VARCHAR(180) NOT NULL,
  "weight_kg" DECIMAL(12, 3) NOT NULL,
  "unit_price_per_kg" DECIMAL(19, 2) NOT NULL,
  "total_amount" DECIMAL(19, 2) NOT NULL,
  "currency_code" CHAR(3) NOT NULL DEFAULT 'ETB',
  "payment_method" VARCHAR(20) NOT NULL,
  "transfer_channel" VARCHAR(40),
  "transfer_reference" VARCHAR(120),
  "note" TEXT,
  "status" VARCHAR(32) NOT NULL DEFAULT 'PENDING_APPROVAL',
  "created_by_membership_id" UUID NOT NULL,
  "created_by_name_snapshot" VARCHAR(120) NOT NULL,
  "approved_by_membership_id" UUID,
  "approved_by_name_snapshot" VARCHAR(120),
  "approved_at" TIMESTAMPTZ(6),
  "rejection_reason" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "butchery_sales_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ix_butchery_sales__branch_date_status"
  ON "butchery_sales" ("tenant_id", "branch_id", "business_date", "status");
