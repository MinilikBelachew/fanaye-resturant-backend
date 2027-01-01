-- Food log worker is optional: staff can log food without naming who took it.
ALTER TABLE "inventory_food_logs"
ALTER COLUMN "worker_membership_id" DROP NOT NULL;

ALTER TABLE "inventory_food_logs"
DROP CONSTRAINT IF EXISTS "inventory_food_logs_worker_membership_id_fkey";

ALTER TABLE "inventory_food_logs"
ADD CONSTRAINT "inventory_food_logs_worker_membership_id_fkey"
FOREIGN KEY ("worker_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
