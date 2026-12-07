-- Add inventory.catalog permission for ingredient and category management
INSERT INTO "permissions" ("code", "domain")
VALUES ('inventory.catalog', 'INVENTORY')
ON CONFLICT ("code") DO UPDATE
SET "domain" = EXCLUDED."domain";

INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r."id", p."id", true
FROM "roles" r
JOIN "permissions" p ON p."code" = 'inventory.catalog'
WHERE r."code" IN ('OWNER_ADMIN', 'MANAGER', 'STORE_MANAGER', 'FNB_MANAGER')
ON CONFLICT ("role_id", "permission_id") DO UPDATE
SET "allowed" = true;
