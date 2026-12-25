import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  CreateSubscriptionPlanDto,
  DeletePlanResponseDto,
  SubscriptionPlanDto,
  SubscriptionPlanListResponseDto,
  UpdateSubscriptionPlanDto,
} from '../dto/super-admin-dashboard.dto';
import {
  BRANCH_MAX_KEY,
  parseBranchMax,
} from '../shared/super-admin-format';

@Injectable()
export class SuperAdminPlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  private mapPlanDto(plan: {
    id: string;
    code: string;
    name: string;
    status: string;
    entitlements: Array<{ entitlementKey: string; valueJson: unknown }>;
    _count: { subscriptions: number };
  }): SubscriptionPlanDto {
    const maxRaw = plan.entitlements.find(
      (row) => row.entitlementKey === BRANCH_MAX_KEY,
    )?.valueJson;
    return {
      id: plan.id,
      code: plan.code,
      name: plan.name,
      status: plan.status,
      maxBranches: parseBranchMax(maxRaw),
      tenantCount: plan._count.subscriptions,
    };
  }

  private async loadPlanDto(planId: string): Promise<SubscriptionPlanDto> {
    const plan = await this.prisma.subscriptionPlan.findUnique({
      where: { id: planId },
      include: {
        entitlements: true,
        _count: { select: { subscriptions: true } },
      },
    });
    if (!plan) {
      throw new NotFoundException('Plan not found.');
    }
    return this.mapPlanDto(plan);
  }

  async listPlans(userId: string): Promise<SubscriptionPlanListResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const plans = await this.prisma.subscriptionPlan.findMany({
      where: { status: 'ACTIVE' },
      include: {
        entitlements: true,
        _count: { select: { subscriptions: true } },
      },
      orderBy: { code: 'asc' },
    });

    return { data: plans.map((plan) => this.mapPlanDto(plan)) };
  }

  async createPlan(
    userId: string,
    dto: CreateSubscriptionPlanDto,
  ): Promise<SubscriptionPlanDto> {
    await this.access.verifySuperAdminAccess(userId);

    const code = dto.code.trim().toUpperCase();
    const clash = await this.prisma.subscriptionPlan.findFirst({
      where: { code, version: 1 },
    });
    if (clash) {
      throw new ConflictException(`Plan code "${code}" already exists.`);
    }

    const created = await this.prisma.subscriptionPlan.create({
      data: {
        code,
        name: dto.name.trim(),
        status: 'ACTIVE',
        version: 1,
        entitlements: {
          create: {
            entitlementKey: BRANCH_MAX_KEY,
            valueJson: dto.maxBranches,
          },
        },
      },
    });

    return this.loadPlanDto(created.id);
  }

  async updatePlan(
    userId: string,
    planId: string,
    dto: UpdateSubscriptionPlanDto,
  ): Promise<SubscriptionPlanDto> {
    await this.access.verifySuperAdminAccess(userId);

    const existing = await this.prisma.subscriptionPlan.findUnique({
      where: { id: planId },
    });
    if (!existing) {
      throw new NotFoundException('Plan not found.');
    }

    const nextCode = dto.code?.trim().toUpperCase();
    if (nextCode && nextCode !== existing.code) {
      const clash = await this.prisma.subscriptionPlan.findFirst({
        where: {
          code: nextCode,
          version: existing.version,
          NOT: { id: planId },
        },
      });
      if (clash) {
        throw new ConflictException(`Plan code "${nextCode}" already exists.`);
      }
    }

    await this.prisma.$transaction(async (tx) => {
      if (dto.name?.trim() || nextCode) {
        await tx.subscriptionPlan.update({
          where: { id: planId },
          data: {
            ...(dto.name?.trim() ? { name: dto.name.trim() } : {}),
            ...(nextCode ? { code: nextCode } : {}),
          },
        });
      }
      if (dto.maxBranches != null) {
        await tx.planEntitlement.upsert({
          where: {
            planId_entitlementKey: {
              planId,
              entitlementKey: BRANCH_MAX_KEY,
            },
          },
          update: { valueJson: dto.maxBranches },
          create: {
            planId,
            entitlementKey: BRANCH_MAX_KEY,
            valueJson: dto.maxBranches,
          },
        });
      }
    });

    return this.loadPlanDto(planId);
  }

  async deletePlan(
    userId: string,
    planId: string,
  ): Promise<DeletePlanResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const existing = await this.prisma.subscriptionPlan.findUnique({
      where: { id: planId },
      include: { _count: { select: { subscriptions: true } } },
    });
    if (!existing) {
      throw new NotFoundException('Plan not found.');
    }
    if (existing._count.subscriptions > 0) {
      throw new ConflictException(
        `Cannot delete "${existing.name}" while ${existing._count.subscriptions} tenant(s) still use it. Move them to another plan first.`,
      );
    }

    await this.prisma.subscriptionPlan.delete({ where: { id: planId } });
    return { ok: true, deletedPlanId: planId };
  }
}
