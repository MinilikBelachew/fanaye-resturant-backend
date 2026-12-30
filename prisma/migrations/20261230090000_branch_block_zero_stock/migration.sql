-- AlterTable
ALTER TABLE "branch_settings"
ADD COLUMN IF NOT EXISTS "block_orders_on_zero_stock" BOOLEAN NOT NULL DEFAULT false;
