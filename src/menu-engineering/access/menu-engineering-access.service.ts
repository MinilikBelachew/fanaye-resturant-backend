import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { PLATFORM_ROLE_CODE } from '../../identity/identity.constants';
import { MenuEngineeringTargetsDto } from '../dto/menu-engineering.dto';
import {
  DEFAULT_FOOD_COST_ALERT_PERCENT,
  DEFAULT_TARGET_FOOD_COST_PERCENT,
  MENU_ENGINEERING_ROLES,
} from '../shared/menu-engineering.constants';
import { num } from '../shared/menu-engineering.helpers';

@Injectable()
export class MenuEngineeringAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
  ) {}

  async loadTargets(tenantId: string): Promise<MenuEngineeringTargetsDto> {
    const row = await this.prisma.tenantSettings.findUnique({
      where: { tenantId },
      select: {
        targetFoodCostPercent: true,
        foodCostAlertPercent: true,
      },
    });

    return {
      targetFoodCostPercent: row
        ? num(row.targetFoodCostPercent)
        : DEFAULT_TARGET_FOOD_COST_PERCENT,
      foodCostAlertPercent: row
        ? num(row.foodCostAlertPercent)
        : DEFAULT_FOOD_COST_ALERT_PERCENT,
    };
  }

  async resolveScope(userId: string): Promise<{
    tenantId: string;
    scopedBranchId: string | null;
    roleCode: string;
  }> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('Tenant context required.');
    }
    if (!MENU_ENGINEERING_ROLES.includes(context.roleCode)) {
      throw new ForbiddenException(
        'Only managers and owners can access menu engineering.',
      );
    }

    const membership = context.staffMembershipId
      ? await this.prisma.tenantStaffMembership.findUnique({
          where: { id: context.staffMembershipId },
          include: {
            branchAssignments: {
              where: { status: 'ACTIVE', releasedAt: null },
              select: { branchId: true },
            },
          },
        })
      : null;

    const assignedBranchIds =
      membership?.branchAssignments.map((a) => a.branchId) ?? [];

    const managesAllBranches =
      context.roleCode === 'OWNER_ADMIN' ||
      context.roleCode === PLATFORM_ROLE_CODE ||
      assignedBranchIds.length !== 1;

    return {
      tenantId: context.tenantId,
      scopedBranchId: managesAllBranches
        ? null
        : (assignedBranchIds[0] ?? context.branchId),
      roleCode: context.roleCode,
    };
  }
}
