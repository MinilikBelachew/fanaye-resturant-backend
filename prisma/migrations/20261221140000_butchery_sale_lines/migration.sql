ALTER TABLE "butchery_sales"
  ADD COLUMN "items_snapshot" JSONB,
  DROP CONSTRAINT "butchery_sales_pricing_mode",
  ADD CONSTRAINT "butchery_sales_pricing_mode" CHECK (
    ("quantity" IS NULL AND "unit_price" IS NULL AND "weight_kg" IS NOT NULL AND "unit_price_per_kg" IS NOT NULL AND "items_snapshot" IS NULL)
    OR ("quantity" IS NOT NULL AND "quantity" > 0 AND "weight_kg" IS NULL AND "unit_price_per_kg" IS NULL
      AND ("unit_price" IS NOT NULL OR ("items_snapshot" IS NOT NULL AND jsonb_typeof("items_snapshot") = 'array' AND jsonb_array_length("items_snapshot") > 1)))
  );
