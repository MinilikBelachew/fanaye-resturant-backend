-- AlterTable
ALTER TABLE "branch_settings"
ADD COLUMN IF NOT EXISTS "butcher_tickets_enabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE IF NOT EXISTS "butcher_tickets" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "ticket_number" INTEGER NOT NULL,
    "order_item_id" UUID NOT NULL,
    "source" VARCHAR(24) NOT NULL DEFAULT 'WAITER_TABLE',
    "issued_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issued_by_membership_id" UUID,
    "printed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "butcher_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "butcher_tickets_order_item_id_key"
ON "butcher_tickets"("order_item_id");

CREATE UNIQUE INDEX IF NOT EXISTS "uq_butcher_tickets__branch_date_number"
ON "butcher_tickets"("tenant_id", "branch_id", "business_date", "ticket_number");

CREATE INDEX IF NOT EXISTS "ix_butcher_tickets__branch_date"
ON "butcher_tickets"("tenant_id", "branch_id", "business_date");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "butcher_tickets"
    ADD CONSTRAINT "butcher_tickets_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "butcher_tickets"
    ADD CONSTRAINT "butcher_tickets_branch_id_fkey"
    FOREIGN KEY ("branch_id") REFERENCES "branches"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "butcher_tickets"
    ADD CONSTRAINT "butcher_tickets_order_item_id_fkey"
    FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "butcher_tickets"
    ADD CONSTRAINT "butcher_tickets_issued_by_membership_id_fkey"
    FOREIGN KEY ("issued_by_membership_id") REFERENCES "tenant_staff_memberships"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
