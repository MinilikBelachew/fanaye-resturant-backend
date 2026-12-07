ALTER TABLE "preparation_stations"
  ADD COLUMN IF NOT EXISTS "direct_order_enabled" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "outside_orders"
  ADD COLUMN IF NOT EXISTS "station_id" UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'outside_orders_station_id_fkey'
  ) THEN
    ALTER TABLE "outside_orders"
      ADD CONSTRAINT "outside_orders_station_id_fkey"
      FOREIGN KEY ("station_id") REFERENCES "preparation_stations"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "ix_outside_orders__station_status"
  ON "outside_orders"("station_id", "status");
