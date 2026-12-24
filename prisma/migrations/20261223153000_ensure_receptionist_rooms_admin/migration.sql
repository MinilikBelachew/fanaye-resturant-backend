-- Ensure RECEPTIONIST keeps rooms.admin in both local and production databases (including when seed previously pruned it).
INSERT INTO "permissions" ("code", "domain")
VALUES ('rooms.admin', 'ROOM')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r."id", p."id", true
FROM "roles" r
JOIN "permissions" p ON p."code" = 'rooms.admin'
WHERE r."code" = 'RECEPTIONIST'
ON CONFLICT ("role_id", "permission_id") DO UPDATE
SET "allowed" = true;
