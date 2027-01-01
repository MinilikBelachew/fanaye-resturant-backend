-- Food log: manager/owner (and permitted cashier) record menu food taken by staff.
CREATE TABLE IF NOT EXISTS "inventory_food_logs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "menu_item_id" UUID,
    "menu_item_name" VARCHAR(180) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "reason" VARCHAR(24) NOT NULL DEFAULT 'STAFF_MEAL',
    "note" VARCHAR(255),
    "worker_membership_id" UUID NOT NULL,
    "logged_by_membership_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_food_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ix_inventory_food_logs__branch_created"
ON "inventory_food_logs" ("tenant_id", "branch_id", "created_at");

CREATE INDEX IF NOT EXISTS "ix_inventory_food_logs__worker_created"
ON "inventory_food_logs" ("worker_membership_id", "created_at");

ALTER TABLE "inventory_food_logs"
ADD CONSTRAINT "inventory_food_logs_tenant_id_fkey"
FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "inventory_food_logs"
ADD CONSTRAINT "inventory_food_logs_branch_id_fkey"
FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "inventory_food_logs"
ADD CONSTRAINT "inventory_food_logs_menu_item_id_fkey"
FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "inventory_food_logs"
ADD CONSTRAINT "inventory_food_logs_worker_membership_id_fkey"
FOREIGN KEY ("worker_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "inventory_food_logs"
ADD CONSTRAINT "inventory_food_logs_logged_by_membership_id_fkey"
FOREIGN KEY ("logged_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
