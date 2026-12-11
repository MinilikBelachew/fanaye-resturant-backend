-- Global payment bank catalog + tenant/branch enablement + payment.bank_provider

CREATE TABLE IF NOT EXISTS "payment_banks" (
    "id" UUID NOT NULL,
    "key" VARCHAR(40) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "transfer_channel_hint" VARCHAR(24) NOT NULL DEFAULT 'BANK',
    "verifier_supported" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "payment_banks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "payment_banks_key_key" ON "payment_banks"("key");
CREATE INDEX IF NOT EXISTS "ix_payment_banks__active_sort" ON "payment_banks"("active", "sort_order");

INSERT INTO "payment_banks" ("id", "key", "label", "transfer_channel_hint", "verifier_supported", "sort_order", "active")
VALUES
  (gen_random_uuid(), 'cbe', 'CBE', 'BANK', true, 10, true),
  (gen_random_uuid(), 'telebirr', 'Telebirr', 'TELEBIRR', true, 20, true),
  (gen_random_uuid(), 'dashen', 'Dashen', 'BANK', true, 30, true),
  (gen_random_uuid(), 'awash', 'Awash', 'BANK', true, 40, true),
  (gen_random_uuid(), 'boa', 'Bank of Abyssinia', 'BANK', true, 50, true),
  (gen_random_uuid(), 'cbebirr', 'CBE Birr', 'BANK', true, 60, true),
  (gen_random_uuid(), 'other', 'Other', 'BANK', false, 90, true),
  (gen_random_uuid(), 'mpesa', 'M-Pesa', 'BANK', false, 100, false),
  (gen_random_uuid(), 'siinqee', 'Siinqee', 'BANK', false, 110, false),
  (gen_random_uuid(), 'kaafiebirr', 'Kaafi eBirr', 'BANK', false, 120, false)
ON CONFLICT ("key") DO NOTHING;

ALTER TABLE "tenant_settings"
  ADD COLUMN IF NOT EXISTS "enabled_payment_bank_keys" TEXT[] NOT NULL DEFAULT ARRAY['cbe','telebirr','dashen','awash','boa','cbebirr','other']::TEXT[];

UPDATE "tenant_settings"
SET "enabled_payment_bank_keys" = ARRAY['cbe','telebirr','dashen','awash','boa','cbebirr','other']::TEXT[]
WHERE cardinality("enabled_payment_bank_keys") = 0;

ALTER TABLE "branch_settings"
  ADD COLUMN IF NOT EXISTS "enabled_payment_bank_keys_json" JSONB;

ALTER TABLE "payments"
  ADD COLUMN IF NOT EXISTS "bank_provider" VARCHAR(40);

CREATE INDEX IF NOT EXISTS "ix_payments__bank_provider"
  ON "payments"("tenant_id", "branch_id", "bank_provider");

-- Best-effort backfill from transfer verification audit metadata
UPDATE "payments" p
SET "bank_provider" = LOWER(ae.bank)
FROM (
  SELECT DISTINCT ON ("entity_id")
    "entity_id",
    NULLIF(TRIM(metadata_json->>'bank'), '') AS bank
  FROM "audit_events"
  WHERE "entity_type" = 'PAYMENT'
    AND "action" = 'TRANSFER_PAYMENT_VERIFIED'
  ORDER BY "entity_id", "occurred_at" DESC
) ae
WHERE p."id" = ae."entity_id"
  AND p."bank_provider" IS NULL
  AND p."method" = 'TRANSFER'
  AND ae.bank IS NOT NULL;
