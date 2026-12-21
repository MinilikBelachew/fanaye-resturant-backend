ALTER TABLE "butchery_sales"
  ADD COLUMN "quantity" INTEGER,
  ADD COLUMN "unit_price" DECIMAL(19, 2),
  ALTER COLUMN "weight_kg" DROP NOT NULL,
  ALTER COLUMN "unit_price_per_kg" DROP NOT NULL,
  ADD CONSTRAINT "butchery_sales_pricing_mode" CHECK (
    ("quantity" IS NULL AND "unit_price" IS NULL AND "weight_kg" IS NOT NULL AND "unit_price_per_kg" IS NOT NULL)
    OR ("quantity" IS NOT NULL AND "quantity" > 0 AND "unit_price" IS NOT NULL AND "weight_kg" IS NULL AND "unit_price_per_kg" IS NULL)
  );
