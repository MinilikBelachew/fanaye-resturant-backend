-- Branch-scope inventory materials catalog.
-- 1) Add nullable branch_id
-- 2) Backfill from balances / oldest tenant branch
-- 3) Clone materials that have balances on other branches
-- 4) Enforce NOT NULL + new unique + FK

ALTER TABLE "inventory_materials" ADD COLUMN "branch_id" UUID;

-- Prefer a balance's branch; else the tenant's oldest active branch.
UPDATE "inventory_materials" m
SET "branch_id" = COALESCE(
  (
    SELECT b."branch_id"
    FROM "inventory_material_balances" b
    WHERE b."material_id" = m."id"
      AND b."branch_id" IS NOT NULL
    ORDER BY b."created_at" ASC
    LIMIT 1
  ),
  (
    SELECT br."id"
    FROM "branches" br
    WHERE br."tenant_id" = m."tenant_id"
      AND br."status" = 'ACTIVE'
    ORDER BY br."created_at" ASC
    LIMIT 1
  ),
  (
    SELECT br."id"
    FROM "branches" br
    WHERE br."tenant_id" = m."tenant_id"
    ORDER BY br."created_at" ASC
    LIMIT 1
  )
);

-- Clone catalog rows for balances on branches other than the material's assigned branch.
DO $$
DECLARE
  r RECORD;
  new_id UUID;
BEGIN
  FOR r IN
    SELECT DISTINCT
      m."id" AS old_material_id,
      m."tenant_id",
      bal."branch_id" AS other_branch_id,
      m."name",
      m."amharic_name",
      m."code",
      m."category",
      m."unit",
      m."is_reusable",
      m."image_url",
      m."description",
      m."sort_order",
      m."status"
    FROM "inventory_materials" m
    INNER JOIN "inventory_material_balances" bal
      ON bal."material_id" = m."id"
     AND bal."branch_id" IS NOT NULL
     AND bal."branch_id" <> m."branch_id"
  LOOP
    new_id := gen_random_uuid();

    INSERT INTO "inventory_materials" (
      "id",
      "tenant_id",
      "branch_id",
      "name",
      "amharic_name",
      "code",
      "category",
      "unit",
      "is_reusable",
      "image_url",
      "description",
      "sort_order",
      "status",
      "created_at",
      "updated_at"
    ) VALUES (
      new_id,
      r."tenant_id",
      r.other_branch_id,
      r."name",
      r."amharic_name",
      r."code",
      r."category",
      r."unit",
      r."is_reusable",
      r."image_url",
      r."description",
      r."sort_order",
      r."status",
      CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP
    );

    UPDATE "inventory_material_balances"
    SET "material_id" = new_id
    WHERE "material_id" = r.old_material_id
      AND "branch_id" = r.other_branch_id;

    UPDATE "order_material_issue_lines" l
    SET "material_id" = new_id
    FROM "order_material_issues" i
    WHERE l."issue_id" = i."id"
      AND l."material_id" = r.old_material_id
      AND i."branch_id" = r.other_branch_id;
  END LOOP;
END $$;

-- Any leftover nulls (no branches at all) should not exist; fail loudly if so.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "inventory_materials" WHERE "branch_id" IS NULL) THEN
    RAISE EXCEPTION 'inventory_materials.branch_id backfill left NULL rows; ensure every tenant has a branch';
  END IF;
END $$;

ALTER TABLE "inventory_materials" ALTER COLUMN "branch_id" SET NOT NULL;

DROP INDEX IF EXISTS "uq_inventory_materials__tenant_code";
ALTER TABLE "inventory_materials" DROP CONSTRAINT IF EXISTS "uq_inventory_materials__tenant_code";

CREATE UNIQUE INDEX "uq_inventory_materials__tenant_branch_code"
  ON "inventory_materials"("tenant_id", "branch_id", "code");

CREATE INDEX "ix_inventory_materials__tenant_branch_status"
  ON "inventory_materials"("tenant_id", "branch_id", "status");

ALTER TABLE "inventory_materials"
  ADD CONSTRAINT "inventory_materials_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
