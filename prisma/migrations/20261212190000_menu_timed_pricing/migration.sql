-- Timed menu pricing (Happy Hour / peak). Branch-scoped rules + order-item snapshots.

CREATE TABLE "menu_price_rules" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "name" VARCHAR(140) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
    "schedule_kind" VARCHAR(20) NOT NULL,
    "days_of_week" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "start_local_time" TIME(0),
    "end_local_time" TIME(0),
    "starts_at" TIMESTAMPTZ(6),
    "ends_at" TIMESTAMPTZ(6),
    "adjustment_kind" VARCHAR(24) NOT NULL,
    "adjustment_value" DECIMAL(19,2) NOT NULL,
    "scope_kind" VARCHAR(20) NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "created_by_membership_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "menu_price_rules_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "menu_price_rule_targets" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "rule_id" UUID NOT NULL,
    "menu_item_id" UUID,
    "menu_category_id" UUID,
    CONSTRAINT "menu_price_rule_targets_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ix_menu_price_rules__branch_status" ON "menu_price_rules"("tenant_id", "branch_id", "status");
CREATE INDEX "ix_menu_price_rule_targets__rule" ON "menu_price_rule_targets"("rule_id");
CREATE INDEX "ix_menu_price_rule_targets__item" ON "menu_price_rule_targets"("menu_item_id");
CREATE INDEX "ix_menu_price_rule_targets__category" ON "menu_price_rule_targets"("menu_category_id");

ALTER TABLE "menu_price_rules"
  ADD CONSTRAINT "menu_price_rules_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "menu_price_rules"
  ADD CONSTRAINT "menu_price_rules_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "menu_price_rules"
  ADD CONSTRAINT "menu_price_rules_created_by_membership_id_fkey"
  FOREIGN KEY ("created_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "menu_price_rule_targets"
  ADD CONSTRAINT "menu_price_rule_targets_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "menu_price_rule_targets"
  ADD CONSTRAINT "menu_price_rule_targets_rule_id_fkey"
  FOREIGN KEY ("rule_id") REFERENCES "menu_price_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "menu_price_rule_targets"
  ADD CONSTRAINT "menu_price_rule_targets_menu_item_id_fkey"
  FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "menu_price_rule_targets"
  ADD CONSTRAINT "menu_price_rule_targets_menu_category_id_fkey"
  FOREIGN KEY ("menu_category_id") REFERENCES "menu_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "order_items"
  ADD COLUMN "price_rule_id" UUID,
  ADD COLUMN "price_rule_name_snapshot" VARCHAR(140);

ALTER TABLE "order_items"
  ADD CONSTRAINT "order_items_price_rule_id_fkey"
  FOREIGN KEY ("price_rule_id") REFERENCES "menu_price_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;
