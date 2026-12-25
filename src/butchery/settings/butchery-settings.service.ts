import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { ButcheryAccessService } from '../access/butchery-access.service';

@Injectable()
export class ButcherySettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ButcheryAccessService,
  ) {}

  async updateSettings(
    userId: string,
    dto: {
      branchId?: string;
      butcheryEnabled?: boolean;
      butcherTicketsEnabled?: boolean;
      butcheryCategoryId?: string | null;
      approveOnlyMembershipIds?: string[];
    },
  ) {
    const ctx = await this.access.requireContext(userId);
    if (!['OWNER_ADMIN', 'MANAGER', 'FNB_MANAGER'].includes(ctx.roleCode)) {
      throw new ForbiddenException(
        'Only Owner, Manager, or F&B Manager can update Butchery settings.',
      );
    }
    const targetBranchId = dto.branchId || ctx.branchId!;
    const branch = await this.prisma.branch.findFirst({
      where: { id: targetBranchId, tenantId: ctx.tenantId! },
      select: { id: true },
    });
    if (!branch) throw new NotFoundException('Branch not found.');

    let butcheryEnabled = false;
    let butcherTicketsEnabled = false;
    if (
      dto.butcheryEnabled !== undefined ||
      dto.butcherTicketsEnabled !== undefined
    ) {
      const updated = await this.prisma.branchSettings.upsert({
        where: { branchId: targetBranchId },
        create: {
          branchId: targetBranchId,
          tenantId: ctx.tenantId!,
          butcheryEnabled: Boolean(dto.butcheryEnabled ?? false),
          butcherTicketsEnabled: Boolean(dto.butcherTicketsEnabled ?? false),
          updatedByMembershipId: ctx.staffMembershipId ?? null,
        },
        update: {
          ...(dto.butcheryEnabled !== undefined
            ? { butcheryEnabled: Boolean(dto.butcheryEnabled) }
            : {}),
          ...(dto.butcherTicketsEnabled !== undefined
            ? { butcherTicketsEnabled: Boolean(dto.butcherTicketsEnabled) }
            : {}),
          updatedByMembershipId: ctx.staffMembershipId ?? null,
        },
        select: { butcheryEnabled: true, butcherTicketsEnabled: true },
      });
      butcheryEnabled = updated.butcheryEnabled;
      butcherTicketsEnabled = updated.butcherTicketsEnabled;
    } else {
      const existing = await this.prisma.branchSettings.findUnique({
        where: { branchId: targetBranchId },
        select: { butcheryEnabled: true, butcherTicketsEnabled: true },
      });
      butcheryEnabled = existing?.butcheryEnabled ?? false;
      butcherTicketsEnabled = existing?.butcherTicketsEnabled ?? false;
    }

    if (dto.butcheryCategoryId !== undefined) {
      await this.access.upsertBranchEntitlementMap(
        ctx.tenantId!,
        userId,
        'BUTCHERY_CATEGORY_BY_BRANCH',
        targetBranchId,
        dto.butcheryCategoryId || null,
      );
    }

    if (dto.approveOnlyMembershipIds !== undefined) {
      const butcherStaff = await this.access.listButcheryStaff(
        ctx.tenantId!,
        targetBranchId,
      );
      const allowed = new Set(butcherStaff.map((b) => b.membershipId));
      const cleaned = Array.from(
        new Set(
          dto.approveOnlyMembershipIds
            .map((id) => String(id).trim())
            .filter((id) => allowed.has(id)),
        ),
      );
      await this.access.upsertBranchEntitlementMap(
        ctx.tenantId!,
        userId,
        'BUTCHERY_APPROVE_ONLY_BY_BRANCH',
        targetBranchId,
        cleaned,
      );
    }

    const [butcheryCategoryId, approveOnlyMembershipIds, butchers] =
      await Promise.all([
        this.access.getButcheryCategoryId(ctx.tenantId!, targetBranchId),
        this.access.getApproveOnlyMembershipIds(ctx.tenantId!, targetBranchId),
        this.access.listButcheryStaff(ctx.tenantId!, targetBranchId),
      ]);

    return {
      branchId: targetBranchId,
      butcheryEnabled,
      butcherTicketsEnabled,
      butcheryCategoryId,
      approveOnlyMembershipIds,
      butchers,
    };
  }
}
