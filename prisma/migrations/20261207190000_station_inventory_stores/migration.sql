-- Add station_inventory_enabled toggle on branch_settings, station_id on inventory_locations, and rejection_reason on inventory_transfers
ALTER TABLE "branch_settings"
  ADD COLUMN IF NOT EXISTS "station_inventory_enabled" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "inventory_locations"
  ADD COLUMN IF NOT EXISTS "station_id" UUID;

CREATE INDEX IF NOT EXISTS "ix_inventory_locations__branch_station"
  ON "inventory_locations"("branch_id", "station_id");

DO $$ BEGIN
  ALTER TABLE "inventory_locations"
    ADD CONSTRAINT "inventory_locations_station_id_fkey"
    FOREIGN KEY ("station_id") REFERENCES "preparation_stations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "inventory_transfers"
  ADD COLUMN IF NOT EXISTS "rejection_reason" VARCHAR(300);
