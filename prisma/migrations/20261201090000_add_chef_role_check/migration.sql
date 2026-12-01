-- Migration: add_chef_role_check
-- Updates check constraint on roles table to include 'CHEF'
-- Inserts role id 10 for 'CHEF' (id 9 is already DRIVER)

ALTER TABLE "roles" DROP CONSTRAINT IF EXISTS "ck_roles__code";
ALTER TABLE "roles" ADD CONSTRAINT "ck_roles__code"
  CHECK ("code" IN (
    'OWNER_ADMIN',
    'MANAGER',
    'WAITER',
    'CASHIER',
    'STATION_OPERATOR',
    'DISPATCHER',
    'STORE_MANAGER',
    'RECEPTIONIST',
    'DRIVER',
    'CHEF'
  ));

INSERT INTO "roles" ("id", "code", "name", "is_system")
VALUES (10, 'CHEF', 'Chef', true)
ON CONFLICT ("id") DO UPDATE
SET "code" = EXCLUDED."code",
    "name" = EXCLUDED."name";
