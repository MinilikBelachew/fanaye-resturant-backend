-- Add 'PURCHASER' role, purchase handover permission, and handover tables
ALTER TABLE "roles" DROP CONSTRAINT IF EXISTS "ck_roles__code";
ALTER TABLE "roles" ADD CONSTRAINT "ck_roles__code"
  CHECK ("code" IN (
    'OWNER_ADMIN',
    'MANAGER',
    'FNB_MANAGER',
    'WAITER',
    'CASHIER',
    'STATION_OPERATOR',
    'DISPATCHER',
    'STORE_MANAGER',
    'RECEPTIONIST',
    'DRIVER',
    'CHEF',
    'BUTCHER',
    'PURCHASER'
  ));

INSERT INTO "roles" ("id", "code", "name", "is_system")
VALUES (13, 'PURCHASER', 'Purchaser', true)
ON CONFLICT ("id") DO UPDATE
SET "code" = EXCLUDED."code",
    "name" = EXCLUDED."name";

SELECT setval(
  pg_get_serial_sequence('roles', 'id'),
  COALESCE((SELECT MAX("id") FROM "roles"), 1),
  (SELECT COUNT(*) > 0 FROM "roles")
);

SELECT setval(
  pg_get_serial_sequence('permissions', 'id'),
  COALESCE((SELECT MAX("id") FROM "permissions"), 1),
  (SELECT COUNT(*) > 0 FROM "permissions")
);

INSERT INTO "permissions" ("code", "domain")
VALUES ('inventory.purchase.submit', 'INVENTORY')
ON CONFLICT ("code") DO UPDATE
SET "domain" = EXCLUDED."domain";

INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r."id", p."id", true
FROM "roles" r
JOIN "permissions" p ON p."code" IN (
  'inventory.view',
  'inventory.catalog',
  'inventory.purchase.submit'
)
WHERE r."code" = 'PURCHASER'
ON CONFLICT ("role_id", "permission_id") DO UPDATE
SET "allowed" = true;

INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r."id", p."id", true
FROM "roles" r
JOIN "permissions" p ON p."code" = 'inventory.purchase.submit'
WHERE r."code" IN ('OWNER_ADMIN', 'MANAGER', 'STORE_MANAGER')
ON CONFLICT ("role_id", "permission_id") DO UPDATE
SET "allowed" = true;

CREATE TABLE IF NOT EXISTS "inventory_purchase_handovers" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "vendor_id" UUID,
    "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    "invoice_ref" VARCHAR(80),
    "receipt_url" VARCHAR(512),
    "note" VARCHAR(255),
    "rejection_reason" VARCHAR(300),
    "purchased_by_membership_id" UUID,
    "decided_by_membership_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMPTZ(6),

    CONSTRAINT "inventory_purchase_handovers_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "inventory_purchase_handover_lines" (
    "id" UUID NOT NULL,
    "handover_id" UUID NOT NULL,
    "ingredient_id" UUID NOT NULL,
    "quantity" DECIMAL(19,4) NOT NULL,
    "unit" VARCHAR(20),
    "unit_cost" DECIMAL(19,4),

    CONSTRAINT "inventory_purchase_handover_lines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ix_inventory_purchase_handovers__tenant_status"
  ON "inventory_purchase_handovers"("tenant_id", "status", "created_at");

CREATE INDEX IF NOT EXISTS "ix_inventory_purchase_handovers__location_status"
  ON "inventory_purchase_handovers"("tenant_id", "location_id", "status");

CREATE INDEX IF NOT EXISTS "ix_inventory_purchase_handovers__purchaser"
  ON "inventory_purchase_handovers"("purchased_by_membership_id", "created_at");

CREATE INDEX IF NOT EXISTS "ix_inventory_purchase_handover_lines__handover"
  ON "inventory_purchase_handover_lines"("handover_id");

DO $$ BEGIN
  ALTER TABLE "inventory_purchase_handovers"
    ADD CONSTRAINT "inventory_purchase_handovers_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "inventory_purchase_handovers"
    ADD CONSTRAINT "inventory_purchase_handovers_location_id_fkey"
    FOREIGN KEY ("location_id") REFERENCES "inventory_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "inventory_purchase_handovers"
    ADD CONSTRAINT "inventory_purchase_handovers_vendor_id_fkey"
    FOREIGN KEY ("vendor_id") REFERENCES "vendors"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "inventory_purchase_handovers"
    ADD CONSTRAINT "inventory_purchase_handovers_purchased_by_membership_id_fkey"
    FOREIGN KEY ("purchased_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "inventory_purchase_handovers"
    ADD CONSTRAINT "inventory_purchase_handovers_decided_by_membership_id_fkey"
    FOREIGN KEY ("decided_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "inventory_purchase_handover_lines"
    ADD CONSTRAINT "inventory_purchase_handover_lines_handover_id_fkey"
    FOREIGN KEY ("handover_id") REFERENCES "inventory_purchase_handovers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "inventory_purchase_handover_lines"
    ADD CONSTRAINT "inventory_purchase_handover_lines_ingredient_id_fkey"
    FOREIGN KEY ("ingredient_id") REFERENCES "inventory_ingredients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
