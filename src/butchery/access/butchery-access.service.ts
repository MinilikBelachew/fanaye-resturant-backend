import {
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { IdentityContextService } from '../../identity/identity-context.service';

@Injectable()
export class ButcheryAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
  ) {}

  async requireContext(userId: string): Promise<AuthContextDto> {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId || !ctx.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return ctx;
  }

  async getBranchTimezone(branchId: string): Promise<string> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true },
    });
    return branch?.timezone || 'Africa/Addis_Ababa';
  }

  async assertButcheryEnabled(branchId: string) {
    const settings = await this.prisma.branchSettings.findUnique({
      where: { branchId },
      select: { butcheryEnabled: true },
    });
    if (!settings?.butcheryEnabled) {
      throw new ForbiddenException(
        'Butchery feature is disabled for this branch. Enable it in Owner Settings.',
      );
    }
  }

  assertCanOperateButchery(ctx: AuthContextDto) {
    if (!['BUTCHER', 'MANAGER', 'OWNER_ADMIN'].includes(ctx.roleCode)) {
      throw new ForbiddenException(
        'Only Butcher, Manager, or Owner can perform this action.',
      );
    }
    if (!ctx.staffMembershipId) {
      throw new ForbiddenException('Staff membership required.');
    }
  }

  async getButcheryCategoryId(
    tenantId: string,
    branchId: string,
  ): Promise<string | null> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: { tenantId, entitlementKey: 'BUTCHERY_CATEGORY_BY_BRANCH' },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, string | null> | null) ?? {};
    return map[branchId] ?? null;
  }

  async getApproveOnlyMembershipIds(
    tenantId: string,
    branchId: string,
  ): Promise<string[]> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId,
        entitlementKey: 'BUTCHERY_APPROVE_ONLY_BY_BRANCH',
      },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, string[]> | null) ?? {};
    const list = map[branchId];
    return Array.isArray(list) ? list.filter(Boolean) : [];
  }

  async listButcheryStaff(tenantId: string, branchId: string) {
    // Butcher role only — same branch on the role row, or tenant-wide (null branch).
    const rows = await this.prisma.staffRoleAssignment.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        role: { code: 'BUTCHER' },
        membership: { status: 'ACTIVE' },
        OR: [{ branchId }, { branchId: null }],
      },
      select: {
        staffMembershipId: true,
        membership: {
          select: {
            employeeDisplayName: true,
            user: { select: { email: true } },
          },
        },
      },
      orderBy: { grantedAt: 'desc' },
    });
    const seen = new Set<string>();
    const out: Array<{
      membershipId: string;
      name: string;
      email?: string | null;
    }> = [];
    for (const row of rows) {
      if (seen.has(row.staffMembershipId)) continue;
      seen.add(row.staffMembershipId);
      out.push({
        membershipId: row.staffMembershipId,
        name: row.membership.employeeDisplayName,
        email: row.membership.user?.email ?? null,
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  async assertCanSellButchery(ctx: AuthContextDto) {
    this.assertCanOperateButchery(ctx);
    // Managers / owners always sell + approve
    if (['MANAGER', 'OWNER_ADMIN'].includes(ctx.roleCode)) return;
    const approveOnly = await this.getApproveOnlyMembershipIds(
      ctx.tenantId!,
      ctx.branchId!,
    );
    if (ctx.staffMembershipId && approveOnly.includes(ctx.staffMembershipId)) {
      throw new ForbiddenException(
        'This butcher is set to Approve only — cannot record sales or send kitchen orders. Change this in Owner Settings → Butchery.',
      );
    }
  }

  async upsertBranchEntitlementMap(
    tenantId: string,
    userId: string,
    entitlementKey: string,
    branchId: string,
    value: Prisma.InputJsonValue | null,
  ) {
    const existingRow = await this.prisma.tenantEntitlement.findFirst({
      where: { tenantId, entitlementKey },
      orderBy: { createdAt: 'desc' },
    });
    const prevMap =
      (existingRow?.valueJson as Record<
        string,
        Prisma.InputJsonValue | null
      > | null) ?? {};
    const nextMap = {
      ...prevMap,
      [branchId]: value,
    } as Prisma.InputJsonObject;
    if (existingRow) {
      await this.prisma.tenantEntitlement.update({
        where: { id: existingRow.id },
        data: { valueJson: nextMap, changedByUserId: userId },
      });
    } else {
      await this.prisma.tenantEntitlement.create({
        data: {
          tenantId,
          entitlementKey,
          valueJson: nextMap,
          effectiveFrom: new Date(),
          changedByUserId: userId,
        },
      });
    }
  }
}
