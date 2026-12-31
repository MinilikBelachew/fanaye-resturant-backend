export type AppRole = 'all' | 'api' | 'worker';

export function getAppRole(): AppRole {
  const raw = (process.env.APP_ROLE || 'all').trim().toLowerCase();
  if (raw === 'api' || raw === 'worker' || raw === 'all') {
    return raw;
  }
  return 'all';
}

export function isApiRoleEnabled(): boolean {
  const role = getAppRole();
  return role === 'all' || role === 'api';
}

export function isWorkerRoleEnabled(): boolean {
  const role = getAppRole();
  return role === 'all' || role === 'worker';
}

