-- Add 'FNB_MANAGER' to roles check constraint and seed role id 12 with scoped F&B permissions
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
    'BUTCHER'
  ));

INSERT INTO "roles" ("id", "code", "name", "is_system")
VALUES (12, 'FNB_MANAGER', 'F&B Manager', true)
ON CONFLICT ("id") DO UPDATE
SET "code" = EXCLUDED."code",
    "name" = EXCLUDED."name";

INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r."id", p."id", true
FROM "roles" r
JOIN "permissions" p ON p."code" IN (
  'table.start_session',
  'table.view_assigned',
  'table.view_all',
  'table.reassign',
  'table.close_paid',
  'floor.manage',
  'order.create',
  'order.confirm',
  'order.change_eligible',
  'order.cancel_eligible',
  'order.request_protected_cancel',
  'order.serve',
  'order.send_kitchen',
  'order.update',
  'waiter_menu.read',
  'station.acknowledge',
  'station.start_preparation',
  'station.mark_ready',
  'station.report_cannot_prepare',
  'station.operate',
  'station.read',
  'station.manage',
  'menu.manage',
  'catalog.manage',
  'qr_menu.manage',
  'approval.manage',
  'report.manage',
  'waiter_performance.manage',
  'inventory.view',
  'inventory.supply.request'
)
WHERE r."code" = 'FNB_MANAGER'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
