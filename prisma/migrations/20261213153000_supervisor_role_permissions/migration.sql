-- Ensure SUPERVISOR has its default permission links (role row already exists).
INSERT INTO "role_permissions" ("role_id", "permission_id", "allowed")
SELECT r.id, p.id, true
FROM "roles" r
CROSS JOIN "permissions" p
WHERE r.code = 'SUPERVISOR'
  AND p.code IN (
    'table.view_all',
    'table.view_assigned',
    'table.reassign',
    'floor.manage',
    'report.view',
    'dashboard.manage',
    'waiter_performance.manage',
    'shift.manage'
  )
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
