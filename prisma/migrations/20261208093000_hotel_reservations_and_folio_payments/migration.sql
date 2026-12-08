-- Hotel rooms pricing, types, capacity, and cleaning status support
ALTER TABLE "hotel_rooms"
  ADD COLUMN IF NOT EXISTS "room_type" VARCHAR(40) NOT NULL DEFAULT 'STANDARD',
  ADD COLUMN IF NOT EXISTS "price_per_night" DECIMAL(19, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "breakfast_rate_per_night" DECIMAL(19, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "max_guests" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS "notes" VARCHAR(300);

-- Room stays: advance reservations, snapshots, nights, discounts, cancellation metadata
ALTER TABLE "room_stays"
  ADD COLUMN IF NOT EXISTS "reservation_code" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "planned_check_in_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "rate_per_night_snapshot" DECIMAL(19, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "breakfast_rate_snapshot" DECIMAL(19, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "nights" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "discount_amount" DECIMAL(19, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "notes" VARCHAR(400),
  ADD COLUMN IF NOT EXISTS "cancelled_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "cancel_reason" VARCHAR(300);

UPDATE "room_stays"
SET "planned_check_in_at" = "check_in_at"
WHERE "planned_check_in_at" IS NULL;

-- Room folio charges (posted room-service bills + extras / late checkout)
CREATE TABLE IF NOT EXISTS "room_folio_charges" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "branch_id" UUID NOT NULL,
  "room_stay_id" UUID NOT NULL,
  "charge_type" VARCHAR(32) NOT NULL DEFAULT 'EXTRA',
  "description" VARCHAR(240) NOT NULL,
  "quantity" DECIMAL(12, 2) NOT NULL DEFAULT 1,
  "unit_amount" DECIMAL(19, 2) NOT NULL,
  "total_amount" DECIMAL(19, 2) NOT NULL,
  "bill_id" UUID,
  "business_date" DATE NOT NULL,
  "created_by_membership_id" UUID,
  "voided_at" TIMESTAMPTZ(6),
  "void_reason" VARCHAR(240),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "room_folio_charges_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "room_folio_charges_bill_id_key"
  ON "room_folio_charges"("bill_id");

CREATE INDEX IF NOT EXISTS "ix_room_folio_charges__branch_date"
  ON "room_folio_charges"("tenant_id", "branch_id", "business_date");

CREATE INDEX IF NOT EXISTS "ix_room_folio_charges__stay"
  ON "room_folio_charges"("room_stay_id");

DO $$ BEGIN
  ALTER TABLE "room_folio_charges"
    ADD CONSTRAINT "room_folio_charges_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_folio_charges"
    ADD CONSTRAINT "room_folio_charges_branch_id_fkey"
    FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_folio_charges"
    ADD CONSTRAINT "room_folio_charges_room_stay_id_fkey"
    FOREIGN KEY ("room_stay_id") REFERENCES "room_stays"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_folio_charges"
    ADD CONSTRAINT "room_folio_charges_bill_id_fkey"
    FOREIGN KEY ("bill_id") REFERENCES "bills"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_folio_charges"
    ADD CONSTRAINT "room_folio_charges_created_by_membership_id_fkey"
    FOREIGN KEY ("created_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Room stay payments (deposits, check-in, mid-stay partial, check-out, refunds)
CREATE TABLE IF NOT EXISTS "room_stay_payments" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "branch_id" UUID NOT NULL,
  "room_stay_id" UUID NOT NULL,
  "business_date" DATE NOT NULL,
  "payment_stage" VARCHAR(24) NOT NULL DEFAULT 'CHECK_IN',
  "method" VARCHAR(20) NOT NULL,
  "bank_provider" VARCHAR(32),
  "reference_number" VARCHAR(120),
  "receipt_image_url" VARCHAR(500),
  "amount" DECIMAL(19, 2) NOT NULL,
  "note" VARCHAR(240),
  "collected_by_membership_id" UUID,
  "voided_at" TIMESTAMPTZ(6),
  "void_reason" VARCHAR(240),
  "paid_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "room_stay_payments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ix_room_stay_payments__branch_date"
  ON "room_stay_payments"("tenant_id", "branch_id", "business_date");

CREATE INDEX IF NOT EXISTS "ix_room_stay_payments__stay"
  ON "room_stay_payments"("room_stay_id");

DO $$ BEGIN
  ALTER TABLE "room_stay_payments"
    ADD CONSTRAINT "room_stay_payments_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_stay_payments"
    ADD CONSTRAINT "room_stay_payments_branch_id_fkey"
    FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_stay_payments"
    ADD CONSTRAINT "room_stay_payments_room_stay_id_fkey"
    FOREIGN KEY ("room_stay_id") REFERENCES "room_stays"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_stay_payments"
    ADD CONSTRAINT "room_stay_payments_collected_by_membership_id_fkey"
    FOREIGN KEY ("collected_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Receptionist cash handovers to manager/owner
CREATE TABLE IF NOT EXISTS "room_cash_handovers" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "branch_id" UUID NOT NULL,
  "business_date" DATE NOT NULL,
  "amount" DECIMAL(19, 2) NOT NULL,
  "note" VARCHAR(300),
  "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  "handed_over_by_membership_id" UUID,
  "received_by_membership_id" UUID,
  "handed_over_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "confirmed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "room_cash_handovers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ix_room_cash_handovers__branch_date"
  ON "room_cash_handovers"("tenant_id", "branch_id", "business_date");

DO $$ BEGIN
  ALTER TABLE "room_cash_handovers"
    ADD CONSTRAINT "room_cash_handovers_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_cash_handovers"
    ADD CONSTRAINT "room_cash_handovers_branch_id_fkey"
    FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_cash_handovers"
    ADD CONSTRAINT "room_cash_handovers_handed_over_by_membership_id_fkey"
    FOREIGN KEY ("handed_over_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "room_cash_handovers"
    ADD CONSTRAINT "room_cash_handovers_received_by_membership_id_fkey"
    FOREIGN KEY ("received_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Grant rooms.admin to RECEPTIONIST so Receptionist, Manager, and Owner can all manage rooms & rates
INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r."id", p."id", true
FROM "roles" r
JOIN "permissions" p ON p."code" = 'rooms.admin'
WHERE r."code" = 'RECEPTIONIST'
ON CONFLICT ("role_id", "permission_id") DO UPDATE
SET "allowed" = true;
