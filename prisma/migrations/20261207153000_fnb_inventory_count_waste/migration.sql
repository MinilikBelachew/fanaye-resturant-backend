-- Add granular inventory.count and inventory.waste permissions and update FNB_MANAGER role permissions
SELECT setval(
  pg_get_serial_sequence('permissions', 'id'),
  COALESCE((SELECT MAX("id") FROM "permissions"), 1),
  (SELECT COUNT(*) > 0 FROM "permissions")
);

INSERT INTO "permissions" ("code", "domain")
VALUES
  ('inventory.count', 'INVENTORY'),
  ('inventory.waste', 'INVENTORY')
ON CONFLICT ("code") DO UPDATE
SET "domain" = EXCLUDED."domain";

-- Grant inventory.count and inventory.waste to OWNER_ADMIN, MANAGER, STORE_MANAGER, and FNB_MANAGER
INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r."id", p."id", true
FROM "roles" r
JOIN "permissions" p ON p."code" IN ('inventory.count', 'inventory.waste')
WHERE r."code" IN ('OWNER_ADMIN', 'MANAGER', 'STORE_MANAGER', 'FNB_MANAGER')
ON CONFLICT ("role_id", "permission_id") DO UPDATE
SET "allowed" = true;

-- Grant read-only materials view to FNB_MANAGER
INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r."id", p."id", true
FROM "roles" r
JOIN "permissions" p ON p."code" = 'inventory.material.read'
WHERE r."code" = 'FNB_MANAGER'
ON CONFLICT ("role_id", "permission_id") DO UPDATE
SET "allowed" = true;

-- F&B Manager does not handle store supply/transfer requests
DELETE FROM "role_permissions" rp
USING "roles" r, "permissions" p
WHERE rp."role_id" = r."id"
  AND rp."permission_id" = p."id"
  AND r."code" = 'FNB_MANAGER'
  AND p."code" = 'inventory.supply.request';
