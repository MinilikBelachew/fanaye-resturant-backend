-- Allow SUPERVISOR in roles check constraint and seed the role row.
ALTER TABLE "roles" DROP CONSTRAINT IF EXISTS "ck_roles__code";
ALTER TABLE "roles" ADD CONSTRAINT "ck_roles__code"
  CHECK ("code" IN (
    'OWNER_ADMIN',
    'MANAGER',
    'FNB_MANAGER',
    'WAITER',
    'CASHIER',
    'STATION_OPERATOR',
    'DISPATCHER',
    'STORE_MANAGER',
    'RECEPTIONIST',
    'DRIVER',
    'CHEF',
    'BUTCHER',
    'PURCHASER',
    'SUPERVISOR'
  ));

INSERT INTO "roles" ("id", "code", "name", "is_system")
VALUES (14, 'SUPERVISOR', 'Supervisor', true)
ON CONFLICT ("id") DO UPDATE
SET "code" = EXCLUDED."code",
    "name" = EXCLUDED."name";

SELECT setval(
  pg_get_serial_sequence('roles', 'id'),
  COALESCE((SELECT MAX("id") FROM "roles"), 1),
  (SELECT COUNT(*) > 0 FROM "roles")
);
