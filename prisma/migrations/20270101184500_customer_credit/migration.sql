-- Branch toggle for customer credit (eat now, pay later).
ALTER TABLE "branch_settings"
ADD COLUMN IF NOT EXISTS "customer_credit_enabled" BOOLEAN NOT NULL DEFAULT false;

-- Credit fields on bills.
ALTER TABLE "bills"
ADD COLUMN IF NOT EXISTS "credit_status" VARCHAR(24) NOT NULL DEFAULT 'NONE';
ALTER TABLE "bills"
ADD COLUMN IF NOT EXISTS "credit_customer_id" UUID;
ALTER TABLE "bills"
ADD COLUMN IF NOT EXISTS "credit_opened_at" TIMESTAMPTZ(6);
ALTER TABLE "bills"
ADD COLUMN IF NOT EXISTS "credit_approved_by_membership_id" UUID;

CREATE TABLE IF NOT EXISTS "credit_customers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "customer_type" VARCHAR(16) NOT NULL DEFAULT 'PERSON',
    "name" VARCHAR(160) NOT NULL,
    "phone" VARCHAR(40) NOT NULL,
    "tin_number" VARCHAR(40),
    "credit_limit" DECIMAL(19, 2),
    "status" VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    "created_by_membership_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "credit_customers_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "credit_approval_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "bill_id" UUID NOT NULL,
    "credit_customer_id" UUID NOT NULL,
    "requested_by_membership_id" UUID NOT NULL,
    "status" VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by_membership_id" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_reason" VARCHAR(300),
    CONSTRAINT "credit_approval_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_credit_customers__branch_phone"
ON "credit_customers"("branch_id", "phone");

CREATE INDEX IF NOT EXISTS "ix_credit_customers__branch_status_name"
ON "credit_customers"("branch_id", "status", "name");

CREATE INDEX IF NOT EXISTS "ix_bills__branch_credit_status"
ON "bills"("branch_id", "credit_status");

CREATE INDEX IF NOT EXISTS "ix_bills__credit_customer_status"
ON "bills"("credit_customer_id", "credit_status");

CREATE INDEX IF NOT EXISTS "ix_credit_approval_requests__branch_status"
ON "credit_approval_requests"("branch_id", "status", "requested_at");

CREATE INDEX IF NOT EXISTS "ix_credit_approval_requests__bill_status"
ON "credit_approval_requests"("bill_id", "status");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_customers_tenant_id_fkey'
  ) THEN
    ALTER TABLE "credit_customers"
    ADD CONSTRAINT "credit_customers_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_customers_branch_id_fkey'
  ) THEN
    ALTER TABLE "credit_customers"
    ADD CONSTRAINT "credit_customers_branch_id_fkey"
    FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_customers_created_by_membership_id_fkey'
  ) THEN
    ALTER TABLE "credit_customers"
    ADD CONSTRAINT "credit_customers_created_by_membership_id_fkey"
    FOREIGN KEY ("created_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'bills_credit_customer_id_fkey'
  ) THEN
    ALTER TABLE "bills"
    ADD CONSTRAINT "bills_credit_customer_id_fkey"
    FOREIGN KEY ("credit_customer_id") REFERENCES "credit_customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'bills_credit_approved_by_membership_id_fkey'
  ) THEN
    ALTER TABLE "bills"
    ADD CONSTRAINT "bills_credit_approved_by_membership_id_fkey"
    FOREIGN KEY ("credit_approved_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_approval_requests_tenant_id_fkey'
  ) THEN
    ALTER TABLE "credit_approval_requests"
    ADD CONSTRAINT "credit_approval_requests_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_approval_requests_branch_id_fkey'
  ) THEN
    ALTER TABLE "credit_approval_requests"
    ADD CONSTRAINT "credit_approval_requests_branch_id_fkey"
    FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_approval_requests_bill_id_fkey'
  ) THEN
    ALTER TABLE "credit_approval_requests"
    ADD CONSTRAINT "credit_approval_requests_bill_id_fkey"
    FOREIGN KEY ("bill_id") REFERENCES "bills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_approval_requests_credit_customer_id_fkey'
  ) THEN
    ALTER TABLE "credit_approval_requests"
    ADD CONSTRAINT "credit_approval_requests_credit_customer_id_fkey"
    FOREIGN KEY ("credit_customer_id") REFERENCES "credit_customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_approval_requests_requested_by_membership_id_fkey'
  ) THEN
    ALTER TABLE "credit_approval_requests"
    ADD CONSTRAINT "credit_approval_requests_requested_by_membership_id_fkey"
    FOREIGN KEY ("requested_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_approval_requests_decided_by_membership_id_fkey'
  ) THEN
    ALTER TABLE "credit_approval_requests"
    ADD CONSTRAINT "credit_approval_requests_decided_by_membership_id_fkey"
    FOREIGN KEY ("decided_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
