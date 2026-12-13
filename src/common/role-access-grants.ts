import type { PrismaService } from '../database/prisma.service';
import {
  ENTITLEMENT_CASHIER_MAY_ASSIGN_TABLES,
  ENTITLEMENT_SUPERVISOR_MAY_ASSIGN_TABLES,
  ENTITLEMENT_SUPERVISOR_MAY_MANAGE_FLOOR,
  getBranchBoolEntitlement,
  setBranchBoolEntitlement,
  type FloorGrants,
} from './floor-grants';

export const ENTITLEMENT_CASHIER_DECIDE_BILL_CANCELLATIONS =
  'CASHIER_DECIDE_BILL_CANCELLATIONS_BY_BRANCH';

/** Extra role-access entitlements (branch bool maps). */
export const ENTITLEMENT_CASHIER_MAY_FINANCE = 'CASHIER_MAY_FINANCE_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_INVENTORY =
  'CASHIER_MAY_INVENTORY_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_MENU = 'CASHIER_MAY_MENU_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_REPORTS = 'CASHIER_MAY_REPORTS_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_PAYROLL = 'CASHIER_MAY_PAYROLL_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_SETTINGS =
  'CASHIER_MAY_SETTINGS_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_STAFF_HR =
  'CASHIER_MAY_STAFF_HR_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_SCHEDULING =
  'CASHIER_MAY_SCHEDULING_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_STATIONS =
  'CASHIER_MAY_STATIONS_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_RESERVATIONS =
  'CASHIER_MAY_RESERVATIONS_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_PROMOTIONS =
  'CASHIER_MAY_PROMOTIONS_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_AUDIT = 'CASHIER_MAY_AUDIT_BY_BRANCH';
export const ENTITLEMENT_CASHIER_MAY_MULTI_BRANCH =
  'CASHIER_MAY_MULTI_BRANCH_BY_BRANCH';

export const ENTITLEMENT_SUPERVISOR_MAY_FINANCE =
  'SUPERVISOR_MAY_FINANCE_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_INVENTORY =
  'SUPERVISOR_MAY_INVENTORY_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_MENU =
  'SUPERVISOR_MAY_MENU_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_REPORTS =
  'SUPERVISOR_MAY_REPORTS_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_PAYROLL =
  'SUPERVISOR_MAY_PAYROLL_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_SETTINGS =
  'SUPERVISOR_MAY_SETTINGS_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_STAFF_HR =
  'SUPERVISOR_MAY_STAFF_HR_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_SCHEDULING =
  'SUPERVISOR_MAY_SCHEDULING_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_STATIONS =
  'SUPERVISOR_MAY_STATIONS_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_APPROVALS =
  'SUPERVISOR_MAY_APPROVALS_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_RESERVATIONS =
  'SUPERVISOR_MAY_RESERVATIONS_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_PROMOTIONS =
  'SUPERVISOR_MAY_PROMOTIONS_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_AUDIT =
  'SUPERVISOR_MAY_AUDIT_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_MULTI_BRANCH =
  'SUPERVISOR_MAY_MULTI_BRANCH_BY_BRANCH';
export const ENTITLEMENT_FNB_MAY_VIEW_INVENTORY_COST =
  'FNB_MAY_VIEW_INVENTORY_COST_BY_BRANCH';
export const ENTITLEMENT_STOREKEEPER_MAY_VIEW_INVENTORY_COST =
  'STOREKEEPER_MAY_VIEW_INVENTORY_COST_BY_BRANCH';

export type RoleAccessGrants = FloorGrants & {
  cashierMayDecideBillCancellations: boolean;
  cashierMayFinance: boolean;
  cashierMayInventory: boolean;
  cashierMayMenu: boolean;
  cashierMayReports: boolean;
  cashierMayPayroll: boolean;
  cashierMaySettings: boolean;
  cashierMayStaffHr: boolean;
  cashierMayScheduling: boolean;
  cashierMayStations: boolean;
  cashierMayReservations: boolean;
  cashierMayPromotions: boolean;
  cashierMayAudit: boolean;
  cashierMayMultiBranch: boolean;
  supervisorMayFinance: boolean;
  supervisorMayInventory: boolean;
  supervisorMayMenu: boolean;
  supervisorMayReports: boolean;
  supervisorMayPayroll: boolean;
  supervisorMaySettings: boolean;
  supervisorMayStaffHr: boolean;
  supervisorMayScheduling: boolean;
  supervisorMayStations: boolean;
  supervisorMayApprovals: boolean;
  supervisorMayReservations: boolean;
  supervisorMayPromotions: boolean;
  supervisorMayAudit: boolean;
  supervisorMayMultiBranch: boolean;
  fnbMayViewInventoryCost: boolean;
  storekeeperMayViewInventoryCost: boolean;
};

/** Toggle keys persisted via chef-settings PATCH (excludes nested objects). */
export type RoleAccessGrantKey = {
  [K in keyof RoleAccessGrants]: RoleAccessGrants[K] extends boolean
    ? K
    : never;
}[keyof RoleAccessGrants];

const EXTRA_GRANT_ENTITLEMENTS: {
  key: Exclude<
    RoleAccessGrantKey,
    | 'cashierMayDecideBillCancellations'
    | 'cashierMayAssignTables'
    | 'supervisorMayAssignTables'
    | 'supervisorMayManageFloor'
  >;
  entitlementKey: string;
}[] = [
  { key: 'cashierMayFinance', entitlementKey: ENTITLEMENT_CASHIER_MAY_FINANCE },
  {
    key: 'cashierMayInventory',
    entitlementKey: ENTITLEMENT_CASHIER_MAY_INVENTORY,
  },
  { key: 'cashierMayMenu', entitlementKey: ENTITLEMENT_CASHIER_MAY_MENU },
  { key: 'cashierMayReports', entitlementKey: ENTITLEMENT_CASHIER_MAY_REPORTS },
  { key: 'cashierMayPayroll', entitlementKey: ENTITLEMENT_CASHIER_MAY_PAYROLL },
  {
    key: 'cashierMaySettings',
    entitlementKey: ENTITLEMENT_CASHIER_MAY_SETTINGS,
  },
  { key: 'cashierMayStaffHr', entitlementKey: ENTITLEMENT_CASHIER_MAY_STAFF_HR },
  {
    key: 'cashierMayScheduling',
    entitlementKey: ENTITLEMENT_CASHIER_MAY_SCHEDULING,
  },
  {
    key: 'cashierMayStations',
    entitlementKey: ENTITLEMENT_CASHIER_MAY_STATIONS,
  },
  {
    key: 'cashierMayReservations',
    entitlementKey: ENTITLEMENT_CASHIER_MAY_RESERVATIONS,
  },
  {
    key: 'cashierMayPromotions',
    entitlementKey: ENTITLEMENT_CASHIER_MAY_PROMOTIONS,
  },
  { key: 'cashierMayAudit', entitlementKey: ENTITLEMENT_CASHIER_MAY_AUDIT },
  {
    key: 'cashierMayMultiBranch',
    entitlementKey: ENTITLEMENT_CASHIER_MAY_MULTI_BRANCH,
  },
  {
    key: 'supervisorMayFinance',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_FINANCE,
  },
  {
    key: 'supervisorMayInventory',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_INVENTORY,
  },
  { key: 'supervisorMayMenu', entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_MENU },
  {
    key: 'supervisorMayReports',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_REPORTS,
  },
  {
    key: 'supervisorMayPayroll',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_PAYROLL,
  },
  {
    key: 'supervisorMaySettings',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_SETTINGS,
  },
  {
    key: 'supervisorMayStaffHr',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_STAFF_HR,
  },
  {
    key: 'supervisorMayScheduling',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_SCHEDULING,
  },
  {
    key: 'supervisorMayStations',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_STATIONS,
  },
  {
    key: 'supervisorMayApprovals',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_APPROVALS,
  },
  {
    key: 'supervisorMayReservations',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_RESERVATIONS,
  },
  {
    key: 'supervisorMayPromotions',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_PROMOTIONS,
  },
  {
    key: 'supervisorMayAudit',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_AUDIT,
  },
  {
    key: 'supervisorMayMultiBranch',
    entitlementKey: ENTITLEMENT_SUPERVISOR_MAY_MULTI_BRANCH,
  },
  {
    key: 'fnbMayViewInventoryCost',
    entitlementKey: ENTITLEMENT_FNB_MAY_VIEW_INVENTORY_COST,
  },
  {
    key: 'storekeeperMayViewInventoryCost',
    entitlementKey: ENTITLEMENT_STOREKEEPER_MAY_VIEW_INVENTORY_COST,
  },
];

type EntitlementDb = Pick<PrismaService, 'tenantEntitlement'>;

const FINANCE_PERMS = [
  'finance.summary.read',
  'finance.entry.manage',
  'finance.category.manage',
  'daily_close.prepare',
  'daily_close.approve',
] as const;
const INVENTORY_PERMS = [
  'inventory.view',
  'inventory.manage',
  'inventory.count',
  'inventory.waste',
  'inventory.catalog',
  'inventory.view_cost',
  'inventory.receive_purchase',
  'inventory.transfer.receive',
  'inventory.supply.request',
  'inventory.material.read',
  'inventory.material.issue',
  'inventory.material.return',
  'inventory.material.approve',
] as const;
const MENU_PERMS = ['menu.manage', 'catalog.manage', 'qr_menu.manage'] as const;
const REPORTS_PERMS = ['report.view', 'report.manage'] as const;
const PAYROLL_PERMS = [
  'finance.summary.read',
  'finance.entry.manage',
  'staff.manage',
] as const;
const SETTINGS_PERMS = ['site.manage'] as const;
const STAFF_HR_PERMS = ['staff.manage', 'shift.manage'] as const;
const SCHEDULING_PERMS = ['shift.manage', 'staff.manage'] as const;
const STATIONS_PERMS = ['station.manage', 'station.read'] as const;
const APPROVALS_PERMS = ['approval.manage'] as const;
const RESERVATIONS_PERMS = [
  'rooms.read',
  'rooms.operate',
  'rooms.admin',
] as const;
const PROMOTIONS_PERMS = ['marketing.read', 'marketing.manage'] as const;
const AUDIT_PERMS = ['audit.view', 'audit.manage'] as const;
const ASSIGN_TABLES_PERMS = [
  'staff.manage',
  'shift.manage',
  'table.reassign',
] as const;
const MANAGE_FLOOR_PERMS = [
  'floor.manage',
  'table.view_all',
  'table.reassign',
] as const;

/** Permission codes unlocked when a grant is on (merged into session abilities). */
export const ROLE_ACCESS_PERMISSION_PACKS: Partial<
  Record<RoleAccessGrantKey, readonly string[]>
> = {
  cashierMayDecideBillCancellations: APPROVALS_PERMS,
  cashierMayAssignTables: ASSIGN_TABLES_PERMS,
  cashierMayFinance: FINANCE_PERMS,
  cashierMayInventory: INVENTORY_PERMS,
  cashierMayMenu: MENU_PERMS,
  cashierMayReports: REPORTS_PERMS,
  cashierMayPayroll: PAYROLL_PERMS,
  cashierMaySettings: SETTINGS_PERMS,
  cashierMayStaffHr: STAFF_HR_PERMS,
  cashierMayScheduling: SCHEDULING_PERMS,
  cashierMayStations: STATIONS_PERMS,
  cashierMayReservations: RESERVATIONS_PERMS,
  cashierMayPromotions: PROMOTIONS_PERMS,
  cashierMayAudit: AUDIT_PERMS,
  supervisorMayAssignTables: ASSIGN_TABLES_PERMS,
  supervisorMayManageFloor: MANAGE_FLOOR_PERMS,
  supervisorMayFinance: FINANCE_PERMS,
  supervisorMayInventory: INVENTORY_PERMS,
  supervisorMayMenu: MENU_PERMS,
  supervisorMayReports: REPORTS_PERMS,
  supervisorMayPayroll: PAYROLL_PERMS,
  supervisorMaySettings: SETTINGS_PERMS,
  supervisorMayStaffHr: STAFF_HR_PERMS,
  supervisorMayScheduling: SCHEDULING_PERMS,
  supervisorMayStations: STATIONS_PERMS,
  supervisorMayApprovals: APPROVALS_PERMS,
  supervisorMayReservations: RESERVATIONS_PERMS,
  supervisorMayPromotions: PROMOTIONS_PERMS,
  supervisorMayAudit: AUDIT_PERMS,
  fnbMayViewInventoryCost: ['inventory.view_cost'],
  storekeeperMayViewInventoryCost: ['inventory.view_cost'],
};

export async function loadRoleAccessGrants(
  prisma: EntitlementDb,
  tenantId: string,
  branchId: string,
): Promise<RoleAccessGrants> {
  const [
    cashierMayDecideBillCancellations,
    cashierMayAssignTables,
    supervisorMayAssignTables,
    supervisorMayManageFloor,
    ...extraVals
  ] = await Promise.all([
    getBranchBoolEntitlement(
      prisma,
      tenantId,
      branchId,
      ENTITLEMENT_CASHIER_DECIDE_BILL_CANCELLATIONS,
    ),
    getBranchBoolEntitlement(
      prisma,
      tenantId,
      branchId,
      ENTITLEMENT_CASHIER_MAY_ASSIGN_TABLES,
    ),
    getBranchBoolEntitlement(
      prisma,
      tenantId,
      branchId,
      ENTITLEMENT_SUPERVISOR_MAY_ASSIGN_TABLES,
    ),
    getBranchBoolEntitlement(
      prisma,
      tenantId,
      branchId,
      ENTITLEMENT_SUPERVISOR_MAY_MANAGE_FLOOR,
    ),
    ...EXTRA_GRANT_ENTITLEMENTS.map(({ entitlementKey }) =>
      getBranchBoolEntitlement(prisma, tenantId, branchId, entitlementKey),
    ),
  ]);

  const extras = Object.fromEntries(
    EXTRA_GRANT_ENTITLEMENTS.map(({ key }, i) => [key, extraVals[i] ?? false]),
  ) as Omit<
    RoleAccessGrants,
    | 'cashierMayDecideBillCancellations'
    | 'cashierMayAssignTables'
    | 'supervisorMayAssignTables'
    | 'supervisorMayManageFloor'
  >;

  return {
    cashierMayDecideBillCancellations,
    cashierMayAssignTables,
    supervisorMayAssignTables,
    supervisorMayManageFloor,
    ...extras,
  };
}

export async function setRoleAccessGrant(
  prisma: EntitlementDb,
  args: {
    tenantId: string;
    branchId: string;
    key: RoleAccessGrantKey;
    value: boolean;
    changedByUserId: string;
  },
): Promise<void> {
  const entitlementKey =
    args.key === 'cashierMayDecideBillCancellations'
      ? ENTITLEMENT_CASHIER_DECIDE_BILL_CANCELLATIONS
      : args.key === 'cashierMayAssignTables'
        ? ENTITLEMENT_CASHIER_MAY_ASSIGN_TABLES
        : args.key === 'supervisorMayAssignTables'
          ? ENTITLEMENT_SUPERVISOR_MAY_ASSIGN_TABLES
          : args.key === 'supervisorMayManageFloor'
            ? ENTITLEMENT_SUPERVISOR_MAY_MANAGE_FLOOR
            : EXTRA_GRANT_ENTITLEMENTS.find((e) => e.key === args.key)
                ?.entitlementKey;
  if (!entitlementKey) return;
  await setBranchBoolEntitlement(prisma, {
    tenantId: args.tenantId,
    branchId: args.branchId,
    entitlementKey,
    value: Boolean(args.value),
    changedByUserId: args.changedByUserId,
  });
}

/** Merge grant packs into the session permission list (deduped). */
export function permissionsFromRoleAccessGrants(
  roleCode: string | null | undefined,
  grants: RoleAccessGrants,
): string[] {
  const out = new Set<string>();
  const prefix =
    roleCode === 'SUPERVISOR'
      ? 'supervisorMay'
      : roleCode === 'CASHIER'
        ? 'cashierMay'
        : roleCode === 'FNB_MANAGER'
          ? 'fnbMay'
          : roleCode === 'STORE_MANAGER'
            ? 'storekeeperMay'
            : null;
  if (!prefix) return [];

  for (const [key, pack] of Object.entries(ROLE_ACCESS_PERMISSION_PACKS)) {
    if (!key.startsWith(prefix)) continue;
    if (!(grants as Record<string, boolean>)[key]) continue;
    for (const code of pack ?? []) out.add(code);
  }
  return [...out];
}

export { EXTRA_GRANT_ENTITLEMENTS };
