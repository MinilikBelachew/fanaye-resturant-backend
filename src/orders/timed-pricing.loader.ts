import type { PrismaService } from '../database/prisma.service';
import {
  asTimedAdjustmentKind,
  asTimedRuleStatus,
  asTimedScheduleKind,
  asTimedScopeKind,
  type TimedPriceRuleLike,
} from './timed-pricing.util';

/** Prisma client or transaction client with menuPriceRule access. */
type PriceRuleDb = Pick<PrismaService, 'menuPriceRule' | 'branch'>;

export async function loadBranchPriceRules(
  prisma: PriceRuleDb,
  tenantId: string,
  branchId: string,
  statuses: string[] = ['ACTIVE'],
): Promise<TimedPriceRuleLike[]> {
  const rows = await prisma.menuPriceRule.findMany({
    where: {
      tenantId,
      branchId,
      status: { in: statuses },
    },
    include: {
      targets: {
        select: { menuItemId: true, menuCategoryId: true, fixedPrice: true },
      },
    },
    orderBy: [{ priority: 'desc' }, { updatedAt: 'desc' }],
  });

  return rows.map(
    (row): TimedPriceRuleLike => ({
      id: row.id,
      name: row.name,
      status: asTimedRuleStatus(row.status),
      scheduleKind: asTimedScheduleKind(row.scheduleKind),
      daysOfWeek: row.daysOfWeek ?? [],
      startLocalTime: row.startLocalTime,
      endLocalTime: row.endLocalTime,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      adjustmentKind: asTimedAdjustmentKind(row.adjustmentKind),
      adjustmentValue: row.adjustmentValue,
      scopeKind: asTimedScopeKind(row.scopeKind),
      priority: row.priority,
      updatedAt: row.updatedAt,
      targets: row.targets,
    }),
  );
}

export async function loadBranchTimezone(
  prisma: Pick<PrismaService, 'branch'>,
  branchId: string,
): Promise<string> {
  const branch = await prisma.branch.findUnique({
    where: { id: branchId },
    select: { timezone: true },
  });
  return branch?.timezone || 'Africa/Addis_Ababa';
}
