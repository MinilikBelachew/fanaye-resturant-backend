-- Dispatcher vs waiter outside orders (no fake call-pickup tables).
ALTER TABLE "outside_orders"
ADD COLUMN IF NOT EXISTS "source" VARCHAR(24) NOT NULL DEFAULT 'WAITER';

CREATE INDEX IF NOT EXISTS "ix_outside_orders__branch_source_status"
ON "outside_orders" ("branch_id", "source", "status");
