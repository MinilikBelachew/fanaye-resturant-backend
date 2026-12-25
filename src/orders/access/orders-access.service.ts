import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { resolveWaiterFloorAccess } from '../../common/waiter-floor-access';
import { ORDER_ROLES } from '../shared/orders.constants';

@Injectable()
export class OrdersAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
  ) {}

  async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  async requireWaiter(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    // Runtime: WAITER/DISPATCHER, or CASHIER only when branch is BAKERY.
    if (
      !ORDER_ROLES.includes(context.roleCode) &&
      !(
        context.roleCode === 'CASHIER' &&
        (
          await this.prisma.branch.findUnique({
            where: { id: context.branchId! },
            select: { serviceMode: true },
          })
        )?.serviceMode === 'BAKERY'
      )
    ) {
      throw new ForbiddenException('Waiter menu is for waiters only.');
    }
    return context;
  }

  async requireWaiterOnShift(userId: string): Promise<AuthContextDto> {
    const context = await this.requireWaiter(userId);
    return (await resolveWaiterFloorAccess(this.prisma, context)).context;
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
}
