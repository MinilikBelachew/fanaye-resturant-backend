import { ForbiddenException, Injectable } from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import {
  resolveStationDirectOrderShift,
  resolveWaiterFloorAccess,
} from '../../common/waiter-floor-access';

@Injectable()
export class CashCustodyAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  async requireWaiterOnShift(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (context.roleCode === 'STATION_OPERATOR' && context.stationId) {
      const station = await this.prisma.preparationStation.findFirst({
        where: { id: context.stationId, branchId: context.branchId! },
        select: { directOrderEnabled: true },
      });
      if (!station?.directOrderEnabled) {
        throw new ForbiddenException('Cash pouch is not enabled for this station.');
      }
      const withSession = await resolveStationDirectOrderShift(
        this.prisma,
        context,
        { directOrderEnabled: true, require: true },
      );
      if (!withSession.staffMembershipId || !withSession.shiftSessionId) {
        throw new ForbiddenException({
          status: 403,
          code: 'SHIFT_REQUIRED',
          errors: { shift: 'SHIFT_REQUIRED' },
        });
      }
      return withSession;
    }
    this.casl.assertCan(
      context,
      'read',
      'CashPouch',
      'Cash pouch is for waiters.',
    );
    const { context: withSession } = await resolveWaiterFloorAccess(
      this.prisma,
      context,
    );
    return withSession;
  }

  async requireCashier(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'CashDrop',
      'Cash drops queue is for cashiers.',
    );
    return context;
  }

  async requireCashierOnShift(userId: string): Promise<AuthContextDto> {
    const context = await this.requireCashier(userId);
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }
    return context;
  }
}
