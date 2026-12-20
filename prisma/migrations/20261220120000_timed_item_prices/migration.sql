ALTER TABLE "menu_price_rule_targets" ADD COLUMN "fixed_price" DECIMAL(19,2) CHECK ("fixed_price" >= 0 AND "menu_item_id" IS NOT NULL OR "fixed_price" IS NULL);
