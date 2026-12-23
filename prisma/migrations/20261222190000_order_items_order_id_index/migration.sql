-- Speeds up joins/lookups on order_items.order_id (e.g., cashier live tables, bill loading, order detail).
CREATE INDEX IF NOT EXISTS "ix_order_items__order" ON "order_items" ("order_id");
