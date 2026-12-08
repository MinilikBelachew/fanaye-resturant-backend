-- Day-use flat rate & hourly rate on hotel_rooms; stayMode, hours, and hourlyBilling on room_stays
ALTER TABLE "hotel_rooms"
  ADD COLUMN IF NOT EXISTS "day_use_rate" DECIMAL(19, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "hourly_rate" DECIMAL(19, 2) NOT NULL DEFAULT 0;

ALTER TABLE "room_stays"
  ADD COLUMN IF NOT EXISTS "stay_mode" VARCHAR(20) NOT NULL DEFAULT 'OVERNIGHT',
  ADD COLUMN IF NOT EXISTS "hours" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "hourly_billing" BOOLEAN NOT NULL DEFAULT false;
