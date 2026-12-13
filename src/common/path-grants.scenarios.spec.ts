/**
 * Mirrors frontend roleAllowsPath grant scenarios for cashier/supervisor.
 * Kept here so CI can run without a FE test runner.
 */
type Grants = Record<string, boolean | undefined>;

const SUPERVISOR_BASE = [
  '/manager/notifications',
  '/manager/profile',
  '/manager/live',
  '/manager/waiters',
];

const SUPERVISOR_MAP: Record<string, string[]> = {
  supervisorMayAssignTables: ['/manager/staff'],
  supervisorMayManageFloor: ['/manager/tables'],
  supervisorMayApprovals: ['/manager/approvals'],
  supervisorMayFinance: ['/manager/finance'],
  supervisorMayInventory: ['/manager/inventory'],
  supervisorMayMenu: ['/manager/menu'],
  supervisorMayReports: ['/manager/reports'],
  supervisorMayPayroll: ['/manager/finance/payroll'],
  supervisorMaySettings: ['/manager/settings'],
  supervisorMayStaffHr: ['/manager/talent'],
  supervisorMayScheduling: ['/manager/staff/schedule'],
  supervisorMayStations: ['/manager/stations'],
  supervisorMayReservations: ['/manager/front-desk'],
  supervisorMayPromotions: ['/manager/marketing'],
  supervisorMayAudit: ['/manager/audit'],
};

function supervisorAllows(path: string, grants: Grants): boolean {
  if (path === '/manager') return true;
  const allowed = [...SUPERVISOR_BASE];
  for (const [key, prefixes] of Object.entries(SUPERVISOR_MAP)) {
    if (grants[key] === true) allowed.push(...prefixes);
  }
  return allowed.some((p) => path === p || path.startsWith(`${p}/`));
}

function cashierAllows(path: string, grants: Grants): boolean {
  if (path.startsWith('/cashier/staff')) {
    return grants.cashierMayAssignTables === true;
  }
  if (path.startsWith('/cashier/approvals')) {
    return grants.cashierMayDecideBillCancellations === true;
  }
  if (path.startsWith('/manager/finance') && grants.cashierMayFinance === true) {
    return true;
  }
  return path === '/cashier' || path.startsWith('/cashier/');
}

describe('path grant scenarios (FE mirror)', () => {
  it('should supervisor: dashboard always; finance never without grant', () => {
    expect(supervisorAllows('/manager', {})).toBe(true);
    expect(
      supervisorAllows('/manager/finance', {
        supervisorMayAssignTables: true,
        supervisorMayManageFloor: true,
      }),
    ).toBe(false);
    expect(
      supervisorAllows('/manager/finance', { supervisorMayFinance: true }),
    ).toBe(true);
  });

  it('should supervisor: staff only with assign grant', () => {
    expect(supervisorAllows('/manager/staff', {})).toBe(false);
    expect(
      supervisorAllows('/manager/staff', { supervisorMayAssignTables: true }),
    ).toBe(true);
  });

  it('should supervisor: tables only with floor grant', () => {
    expect(supervisorAllows('/manager/tables', {})).toBe(false);
    expect(
      supervisorAllows('/manager/tables', { supervisorMayManageFloor: true }),
    ).toBe(true);
  });

  it('should supervisor: settings / menu / inventory gated', () => {
    expect(supervisorAllows('/manager/settings', {})).toBe(false);
    expect(
      supervisorAllows('/manager/settings', { supervisorMaySettings: true }),
    ).toBe(true);
    expect(
      supervisorAllows('/manager/menu', { supervisorMayMenu: true }),
    ).toBe(true);
    expect(
      supervisorAllows('/manager/inventory', {
        supervisorMayInventory: true,
      }),
    ).toBe(true);
  });

  it('should cashier: staff only with assign grant; bills always', () => {
    expect(cashierAllows('/cashier/staff', {})).toBe(false);
    expect(
      cashierAllows('/cashier/staff', { cashierMayAssignTables: true }),
    ).toBe(true);
    expect(cashierAllows('/cashier/bills', {})).toBe(true);
  });

  it('should cashier: finance with grant', () => {
    expect(cashierAllows('/manager/finance', {})).toBe(false);
    expect(
      cashierAllows('/manager/finance', { cashierMayFinance: true }),
    ).toBe(true);
  });
});
