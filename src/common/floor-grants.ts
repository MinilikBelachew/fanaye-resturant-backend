import type { PrismaService } from '../database/prisma.service';

export const ENTITLEMENT_CASHIER_MAY_ASSIGN_TABLES =
  'CASHIER_MAY_ASSIGN_TABLES_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_ASSIGN_TABLES =
  'SUPERVISOR_MAY_ASSIGN_TABLES_BY_BRANCH';
export const ENTITLEMENT_SUPERVISOR_MAY_MANAGE_FLOOR =
  'SUPERVISOR_MAY_MANAGE_FLOOR_BY_BRANCH';

export type FloorGrants = {
  cashierMayAssignTables: boolean;
  supervisorMayAssignTables: boolean;
  supervisorMayManageFloor: boolean;
};

type EntitlementDb = Pick<PrismaService, 'tenantEntitlement'>;

const FULL_FLOOR_ROLES = new Set([
  'OWNER_ADMIN',
  'MANAGER',
  'FNB_MANAGER',
]);

export async function getBranchBoolEntitlement(
  prisma: EntitlementDb,
  tenantId: string,
  branchId: string,
  entitlementKey: string,
): Promise<boolean> {
  const row = await prisma.tenantEntitlement.findFirst({
    where: { tenantId, entitlementKey },
    orderBy: { createdAt: 'desc' },
  });
  const map = (row?.valueJson as Record<string, boolean> | null) ?? {};
  return Boolean(map[branchId]);
}

export async function setBranchBoolEntitlement(
  prisma: EntitlementDb,
  args: {
    tenantId: string;
    branchId: string;
    entitlementKey: string;
    value: boolean;
    changedByUserId: string;
  },
): Promise<void> {
  const existingRow = await prisma.tenantEntitlement.findFirst({
    where: {
      tenantId: args.tenantId,
      entitlementKey: args.entitlementKey,
    },
    orderBy: { createdAt: 'desc' },
  });
  const prevMap =
    (existingRow?.valueJson as Record<string, boolean> | null) ?? {};
  const nextMap = {
    ...prevMap,
    [args.branchId]: Boolean(args.value),
  };
  if (existingRow) {
    await prisma.tenantEntitlement.update({
      where: { id: existingRow.id },
      data: { valueJson: nextMap, changedByUserId: args.changedByUserId },
    });
  } else {
    await prisma.tenantEntitlement.create({
      data: {
        tenantId: args.tenantId,
        entitlementKey: args.entitlementKey,
        valueJson: nextMap,
        effectiveFrom: new Date(),
        changedByUserId: args.changedByUserId,
      },
    });
  }
}

export async function loadFloorGrants(
  prisma: EntitlementDb,
  tenantId: string,
  branchId: string,
): Promise<FloorGrants> {
  const [
    cashierMayAssignTables,
    supervisorMayAssignTables,
    supervisorMayManageFloor,
  ] = await Promise.all([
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
  ]);
  return {
    cashierMayAssignTables,
    supervisorMayAssignTables,
    supervisorMayManageFloor,
  };
}

/** Manager-class roles always; cashier/supervisor only when branch grant is on. */
export function actorMayAssignTables(
  roleCode: string | null | undefined,
  grants: Pick<
    FloorGrants,
    'cashierMayAssignTables' | 'supervisorMayAssignTables'
  >,
): boolean {
  if (!roleCode) return false;
  if (FULL_FLOOR_ROLES.has(roleCode)) return true;
  if (roleCode === 'SUPERVISOR') return grants.supervisorMayAssignTables;
  if (roleCode === 'CASHIER') return grants.cashierMayAssignTables;
  return false;
}

/** Manager-class roles always; supervisor only when floor-manage grant is on. */
export function actorMayManageFloor(
  roleCode: string | null | undefined,
  grants: Pick<FloorGrants, 'supervisorMayManageFloor'>,
): boolean {
  if (!roleCode) return false;
  if (FULL_FLOOR_ROLES.has(roleCode)) return true;
  if (roleCode === 'SUPERVISOR') return grants.supervisorMayManageFloor;
  return false;
}
