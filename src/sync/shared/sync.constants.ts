export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SYNC_ALLOWED_ROLES = new Set([
  'PLATFORM_SUPER_ADMIN',
  'OWNER_ADMIN',
  'MANAGER',
]);
