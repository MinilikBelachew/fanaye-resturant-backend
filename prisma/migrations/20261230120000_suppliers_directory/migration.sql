-- CreateTable
CREATE TABLE IF NOT EXISTS "suppliers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(180) NOT NULL,
    "slug" VARCHAR(180) NOT NULL,
    "logo_url" TEXT,
    "contact_person" VARCHAR(160),
    "phone" VARCHAR(40),
    "alt_phone" VARCHAR(40),
    "whatsapp" VARCHAR(40),
    "email" VARCHAR(160),
    "website" VARCHAR(255),
    "city" VARCHAR(100),
    "area" VARCHAR(120),
    "address" VARCHAR(255),
    "delivery_included" BOOLEAN NOT NULL DEFAULT false,
    "delivery_note" VARCHAR(255),
    "admin_rating" DECIMAL(3,2),
    "average_rating" DECIMAL(3,2) NOT NULL DEFAULT 0,
    "rating_count" INTEGER NOT NULL DEFAULT 0,
    "description" TEXT,
    "is_verified" BOOLEAN NOT NULL DEFAULT true,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "supplier_products" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "supplier_id" UUID NOT NULL,
    "market_item_id" UUID,
    "market_unit_id" UUID,
    "name" VARCHAR(180) NOT NULL,
    "photo_url" TEXT,
    "unit_label" VARCHAR(60) NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "discount_percent" DECIMAL(5,2),
    "discount_price" DECIMAL(12,2),
    "delivery_included" BOOLEAN,
    "min_order_note" VARCHAR(120),
    "description" TEXT,
    "in_stock" BOOLEAN NOT NULL DEFAULT true,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "supplier_ratings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "supplier_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "rated_by_user_id" UUID NOT NULL,
    "rated_by_name" VARCHAR(160),
    "tenant_name" VARCHAR(180),
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_ratings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "suppliers_slug_key" ON "suppliers"("slug");
CREATE INDEX IF NOT EXISTS "ix_suppliers__active_sort" ON "suppliers"("is_active", "sort_order");
CREATE INDEX IF NOT EXISTS "ix_supplier_products__supplier_active" ON "supplier_products"("supplier_id", "is_active", "sort_order");
CREATE INDEX IF NOT EXISTS "ix_supplier_products__market_item" ON "supplier_products"("market_item_id", "is_active");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_supplier_ratings__supplier_tenant" ON "supplier_ratings"("supplier_id", "tenant_id");
CREATE INDEX IF NOT EXISTS "ix_supplier_ratings__supplier_updated" ON "supplier_ratings"("supplier_id", "updated_at" DESC);

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "supplier_products" ADD CONSTRAINT "supplier_products_supplier_id_fkey"
    FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "supplier_products" ADD CONSTRAINT "supplier_products_market_item_id_fkey"
    FOREIGN KEY ("market_item_id") REFERENCES "market_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "supplier_products" ADD CONSTRAINT "supplier_products_market_unit_id_fkey"
    FOREIGN KEY ("market_unit_id") REFERENCES "market_units"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "supplier_ratings" ADD CONSTRAINT "supplier_ratings_supplier_id_fkey"
    FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "supplier_ratings" ADD CONSTRAINT "supplier_ratings_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
