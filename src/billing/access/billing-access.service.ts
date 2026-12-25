import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { CaslService } from '../../casl/casl.service';
import { resolveWaiterFloorAccess } from '../../common/waiter-floor-access';
import { SHIFT_OWNER_ROLES } from '../shared/billing-constants';

@Injectable()
export class BillingAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  assertCollectorForBill(
    context: AuthContextDto,
    bill: {
      tableSession: {
        primaryWaiterMembershipId: string;
        sessionKind: string;
      } | null;
      roomSession: {
        primaryWaiterMembershipId: string;
      } | null;
      outsideOrder?: {
        createdByMembershipId: string;
        stationId?: string | null;
        station?: { id: string; directOrderEnabled: boolean } | null;
      } | null;
    },
  ) {
    if (context.roleCode === 'CASHIER') {
      return;
    }
    if (context.roleCode === 'STATION_OPERATOR') {
      if (
        !bill.outsideOrder?.stationId ||
        bill.outsideOrder.stationId !== context.stationId ||
        !bill.outsideOrder.station?.directOrderEnabled ||
        bill.outsideOrder.createdByMembershipId !== context.staffMembershipId
      ) {
        throw new ForbiddenException(
          'Only direct counter orders owned by your station can be collected here.',
        );
      }
      return;
    }
    if (SHIFT_OWNER_ROLES.includes(context.roleCode)) {
      const ownerId =
        bill.tableSession?.primaryWaiterMembershipId ??
        bill.roomSession?.primaryWaiterMembershipId ??
        bill.outsideOrder?.createdByMembershipId ??
        null;
      if (ownerId !== context.staffMembershipId) {
        throw new ForbiddenException('This is not your seating.');
      }
    }
  }

  assertPrimaryWaiter(
    context: AuthContextDto,
    session: { primaryWaiterMembershipId: string },
  ) {
    if (
      session.primaryWaiterMembershipId !== context.staffMembershipId &&
      SHIFT_OWNER_ROLES.includes(context.roleCode)
    ) {
      throw new ForbiddenException('This is not your table.');
    }
  }

  async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  async requireWaiterOnShift(
    userId: string,
    allowDirectStation = false,
  ): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    // Runtime historically: only WAITER/DISPATCHER (not manager) request bills.
    // Station operators on direct-order stations can request bills on their own bar tabs.
    const isDirectStation =
      allowDirectStation && context.roleCode === 'STATION_OPERATOR';
    if (!SHIFT_OWNER_ROLES.includes(context.roleCode) && !isDirectStation) {
      throw new ForbiddenException('Only the waiter can request the bill.');
    }
    if (SHIFT_OWNER_ROLES.includes(context.roleCode)) {
      return (await resolveWaiterFloorAccess(this.prisma, context)).context;
    }
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        message: 'You must clock in to an active shift before requesting a bill.',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }
    return context;
  }

  async requireCashierOnShift(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    // Counter sale: cashier queue readers (cashier/manager/owner), not dispatcher.
    this.casl.assertCan(
      context,
      'read',
      'BillQueue',
      'Only the cashier can start a counter sale.',
    );
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        message: 'You must clock in to an active shift before requesting a bill.',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }
    return context;
  }

  async requireCollectorOnShift(
    userId: string,
  ): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    // Waiter/dispatcher/manager/owner, cashier, or station operator (direct counter orders).
    if (
      context.roleCode !== 'STATION_OPERATOR' &&
      !this.casl.can(context, 'collect', 'Payment') &&
      !this.casl.can(context, 'read', 'BillQueue')
    ) {
      this.casl.assertCan(
        context,
        'collect',
        'Payment',
        'Only the waiter can collect payment.',
      );
    }
    if (SHIFT_OWNER_ROLES.includes(context.roleCode)) {
      return (await resolveWaiterFloorAccess(this.prisma, context)).context;
    }
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        message: 'You must clock in to an active shift before requesting a bill.',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }
    return context;
  }
}
