-- Packaging items (foil, box) can be sold without a kitchen station or ticket.
ALTER TABLE "menu_items"
ADD COLUMN "requires_preparation" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "menu_items"
ALTER COLUMN "preparation_station_id" DROP NOT NULL;

ALTER TABLE "order_items"
ALTER COLUMN "original_preparation_station_id" DROP NOT NULL;

ALTER TABLE "order_items"
ALTER COLUMN "current_preparation_station_id" DROP NOT NULL;
