-- CreateTable
CREATE TABLE IF NOT EXISTS "butchery_cash_handovers" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "amount" DECIMAL(19,2) NOT NULL,
    "note" VARCHAR(300),
    "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    "handed_over_by_membership_id" UUID,
    "received_by_membership_id" UUID,
    "handed_over_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "butchery_cash_handovers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ix_butchery_cash_handovers__branch_date" ON "butchery_cash_handovers"("tenant_id", "branch_id", "business_date");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "butchery_cash_handovers" ADD CONSTRAINT "butchery_cash_handovers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "butchery_cash_handovers" ADD CONSTRAINT "butchery_cash_handovers_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "butchery_cash_handovers" ADD CONSTRAINT "butchery_cash_handovers_handed_over_by_membership_id_fkey" FOREIGN KEY ("handed_over_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "butchery_cash_handovers" ADD CONSTRAINT "butchery_cash_handovers_received_by_membership_id_fkey" FOREIGN KEY ("received_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
