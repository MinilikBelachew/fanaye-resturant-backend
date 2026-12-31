import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CaslService } from '../../../casl/casl.service';
import { PrismaService } from '../../../database/prisma.service';
import { IdentityContextService } from '../../../identity/identity-context.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import { resolveWaiterFloorAccess } from '../../../common/waiter-floor-access';
import { SHIFT_OWNER_ROLES } from '../shared/order-item-mutations.constants';

@Injectable()
export class OrderItemMutationsAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async loadOwnedItem(context: AuthContextDto, orderItemId: string) {
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      include: {
        tableSession: true,
        roomSession: true,
        outsideOrder: { select: { createdByMembershipId: true } },
      },
    });
    if (!item) throw new NotFoundException('Order item not found.');
    const ownerMembershipId =
      item.tableSession?.primaryWaiterMembershipId ??
      item.roomSession?.primaryWaiterMembershipId ??
      item.outsideOrder?.createdByMembershipId ??
      null;
    if (
      SHIFT_OWNER_ROLES.includes(context.roleCode) &&
      ownerMembershipId !== context.staffMembershipId
    ) {
      throw new ForbiddenException('This is not your seating.');
    }
    if (['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_ITEM_NOT_MUTABLE',
        errors: { state: item.state },
      });
    }
    return item;
  }

  async assertBillEditableForItem(item: {
    id: string;
    tableSessionId: string | null;
    roomSessionId: string | null;
    outsideOrderId: string | null;
  }) {
    const line = await this.prisma.billLine.findFirst({
      where: { orderItemId: item.id, chargeStatus: 'CHARGED' },
      include: { bill: { select: { id: true, status: true, roomSessionId: true } } },
    });
    if (!line?.bill) return;
    if (!['GENERATED', 'PAYMENT_PENDING'].includes(line.bill.status)) {
      throw new ConflictException({
        status: 409,
        code: 'AUTHORIZED_ADJUSTMENT_REQUIRED',
        message: 'This bill has been settled. An authorized adjustment is required.',
        errors: { bill: 'AUTHORIZED_ADJUSTMENT_REQUIRED' },
      });
    }
    if (line.bill.roomSessionId) {
      const posted = await this.prisma.roomFolioCharge.findFirst({
        where: { billId: line.bill.id, voidedAt: null },
        select: { id: true },
      });
      if (posted) {
        throw new ConflictException({
          status: 409,
          code: 'AUTHORIZED_ADJUSTMENT_REQUIRED',
          message: 'This room bill is already posted to a guest folio.',
          errors: { bill: 'AUTHORIZED_ADJUSTMENT_REQUIRED' },
        });
      }
    }
  }

  async assertBillAdjustableByActor(
    context: AuthContextDto,
    item: {
      id: string;
      tableSessionId: string | null;
      roomSessionId: string | null;
      outsideOrderId: string | null;
    },
    settlementAction: 'NONE' | 'REFUND_EXCESS' | 'VOID_AND_REOPEN' = 'NONE',
  ) {
    if (settlementAction !== 'NONE') {
      if (!['OWNER_ADMIN', 'MANAGER'].includes(context.roleCode)) {
        throw new ForbiddenException(
          'Only a Manager or Owner can refund or void settled payments.',
        );
      }
    }
    const line = await this.prisma.billLine.findFirst({
      where: { orderItemId: item.id, chargeStatus: 'CHARGED' },
      include: { bill: { select: { id: true, status: true, roomSessionId: true } } },
    });
    if (!line?.bill) return;
    const isSettledBill = ['PAID', 'CLOSED', 'REOPENED'].includes(
      line.bill.status,
    );
    const isOpenBill = ['GENERATED', 'PAYMENT_PENDING'].includes(
      line.bill.status,
    );
    if (!isOpenBill && !(isSettledBill && settlementAction !== 'NONE')) {
      throw new ConflictException({
        status: 409,
        code: 'AUTHORIZED_ADJUSTMENT_REQUIRED',
        message: 'This bill has been settled. Choose refund or void payment as Manager/Owner.',
        errors: { bill: 'AUTHORIZED_ADJUSTMENT_REQUIRED' },
      });
    }
    if (isSettledBill && !['OWNER_ADMIN', 'MANAGER'].includes(context.roleCode)) {
      throw new ForbiddenException(
        'Only a Manager or Owner can adjust a paid or closed bill.',
      );
    }
    if (line.bill.roomSessionId) {
      const posted = await this.prisma.roomFolioCharge.findFirst({
        where: { billId: line.bill.id, voidedAt: null },
        select: { id: true },
      });
      if (posted) {
        throw new ConflictException({
          status: 409,
          code: 'AUTHORIZED_ADJUSTMENT_REQUIRED',
          message: 'This room bill is already posted to a guest folio.',
          errors: { bill: 'AUTHORIZED_ADJUSTMENT_REQUIRED' },
        });
      }
    }
  }

  assertVersion(current: number, expected: number) {
    if (current !== expected) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: current,
      });
    }
  }

  async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId || !context.staffMembershipId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  async requireWaiterOnShift(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'update',
      'Order',
      'Only waiters can change or cancel items.',
    );
    if (SHIFT_OWNER_ROLES.includes(context.roleCode)) {
      return (await resolveWaiterFloorAccess(this.prisma, context)).context;
    }
    return context;
  }

  async requireApprover(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (
      context.roleCode === 'OWNER_ADMIN' ||
      context.roleCode === 'MANAGER' ||
      context.roleCode === 'FNB_MANAGER'
    ) {
      return context;
    }
    if (context.roleCode === 'CASHIER') {
      const enabled = await this.isCashierBillCancellationEnabled(
        context.tenantId!,
        context.branchId!,
      );
      if (enabled) {
        return context;
      }
      throw new ForbiddenException(
        'Cashier approvals are disabled in branch settings.',
      );
    }
    this.casl.assertCan(
      context,
      'manage',
      'Approval',
      'Approvals are for managers.',
    );
    return context;
  }

  async isCashierBillCancellationEnabled(
    tenantId: string,
    branchId: string,
  ): Promise<boolean> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId,
        entitlementKey: 'CASHIER_DECIDE_BILL_CANCELLATIONS_BY_BRANCH',
      },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, boolean> | null) ?? {};
    return Boolean(map[branchId]);
  }
}
