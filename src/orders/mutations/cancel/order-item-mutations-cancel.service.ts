import {
  lockItem,
  cancelCharge,
  financialConflict,
} from '../../../billing/financial-guard';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CaslService } from '../../../casl/casl.service';
import { PrismaService } from '../../../database/prisma.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import { InventoryService } from '../../../inventory/inventory.service';
import { OpsEventType } from '../../../realtime/ops-events';
import { OpsNotifyService } from '../../../realtime/ops-notify.service';
import { managerRoom } from '../../../realtime/ops-rooms';
import { CancelOrderItemDto } from '../../dto/order-item-mutation.dto';
import { MutationDataResponseDto } from '../../dto/order-item-mutation-response.dto';
import { OrderItemMutationsAccessService } from '../access/order-item-mutations-access.service';
import {
  DIRECT_CANCEL_STATES,
  PROTECTED_CANCEL_STATES,
} from '../shared/order-item-mutations.constants';

@Injectable()
export class OrderItemMutationsCancelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly inventory: InventoryService,
    private readonly casl: CaslService,
    private readonly access: OrderItemMutationsAccessService,
  ) {}

  async directCancel(
    userId: string,
    orderItemId: string,
    dto: CancelOrderItemDto,
  ): Promise<MutationDataResponseDto> {
    const context = await this.access.requireWaiterOnShift(userId);
    const item = await this.access.loadOwnedItem(context, orderItemId);
    this.access.assertVersion(item.version, dto.expectedVersion);

    if (!DIRECT_CANCEL_STATES.includes(item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_ITEM_NOT_CANCELLABLE',
        errors: {
          state: item.state,
          hint: 'Use a cancellation request — item already started.',
        },
      });
    }

    return this.applyCancel(context, item, dto.reason.trim());
  }

  /** Manager daily-close: cancel any non-terminal ticket with a reason. */
  async forceCancel(
    userId: string,
    orderItemId: string,
    dto: CancelOrderItemDto,
  ): Promise<MutationDataResponseDto> {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Floor',
      'Only managers can force-cancel tickets.',
    );
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
    });
    if (!item) throw new NotFoundException('Order item not found.');
    this.access.assertVersion(item.version, dto.expectedVersion);
    if (['CANCELLED', 'SERVED'].includes(item.state) || item.cancelledAt) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_ITEM_NOT_CANCELLABLE',
        errors: { state: item.state },
      });
    }
    return this.applyCancel(context, item, dto.reason.trim());
  }

  async applyCancel(
    context: AuthContextDto,
    item: {
      version: number;
      id: string;
      tenantId: string;
      branchId: string;
      itemNameSnapshot: string;
    },
    reason: string,
  ): Promise<MutationDataResponseDto> {
    const updated = await this.prisma.$transaction(async (tx) => {
      const fresh = await lockItem(tx, item.id, item.version);
      if (['CANCELLATION_REQUESTED', 'CHANGE_REQUESTED'].includes(fresh.state))
        financialConflict('PENDING_ORDER_APPROVAL');
      await cancelCharge(tx, item.id, context.staffMembershipId!, reason);
      const cancelled = await tx.orderItem.update({
        where: { id: item.id, version: item.version },
        data: {
          state: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledByMembershipId: context.staffMembershipId!,
          cancellationReason: reason,
          version: { increment: 1 },
        },
      });
      await this.inventory.reverseForOrderItem(
        tx,
        {
          id: cancelled.id,
          tenantId: cancelled.tenantId,
          branchId: cancelled.branchId,
        },
        context.staffMembershipId,
      );

      // If nothing chargeable remains, clear ACTIVE_ORDER so the table can close.
      if (cancelled.tableSessionId) {
        const remaining = await tx.orderItem.count({
          where: {
            tableSessionId: cancelled.tableSessionId,
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
        });
        if (remaining === 0) {
          await tx.tableSession.updateMany({
            where: {
              id: cancelled.tableSessionId,
              status: 'ACTIVE_ORDER',
            },
            data: { status: 'OPEN', version: { increment: 1 } },
          });
        }
      }

      return cancelled;
    });
    await this.opsNotify.notify({
      type: OpsEventType.APPROVAL_DECIDED,
      tenantId: item.tenantId,
      branchId: item.branchId,
      title: 'Order item cancelled',
      severity: 'ATTENTION',
      payload: { orderItemId: item.id, orderId: updated.orderId },
    });

    return {
      data: {
        orderItemId: updated.id,
        state: updated.state,
        version: updated.version,
        itemName: updated.itemNameSnapshot,
        cancelledAt: updated.cancelledAt,
      },
    };
  }

  async requestCancellation(
    userId: string,
    orderItemId: string,
    dto: CancelOrderItemDto,
  ): Promise<MutationDataResponseDto> {
    const context = await this.access.requireWaiterOnShift(userId);
    const item = await this.access.loadOwnedItem(context, orderItemId);
    this.access.assertVersion(item.version, dto.expectedVersion);

    if (DIRECT_CANCEL_STATES.includes(item.state)) {
      return this.directCancel(userId, orderItemId, dto);
    }
    if (!PROTECTED_CANCEL_STATES.includes(item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_ITEM_NOT_CANCELLABLE',
        errors: { state: item.state },
      });
    }
    await this.access.assertBillEditableForItem(item);

    const pending = await this.prisma.cancellationRequest.findFirst({
      where: { orderItemId: item.id, status: 'PENDING' },
    });
    if (pending) {
      throw new ConflictException({
        status: 409,
        code: 'CANCELLATION_ALREADY_PENDING',
        errors: { cancellationRequestId: pending.id },
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await lockItem(tx, item.id, item.version, true);
      const request = await tx.cancellationRequest.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          orderItemId: item.id,
          requestedByMembershipId: context.staffMembershipId!,
          reason: dto.reason.trim(),
          stateAtRequest: item.state,
          status: 'PENDING',
        },
      });
      const updated = await tx.orderItem.update({
        where: { id: item.id, version: item.version },
        data: {
          state: 'CANCELLATION_REQUESTED',
          version: { increment: 1 },
        },
      });
      return { request, updated };
    });

    await this.opsNotify.notify({
      type: OpsEventType.APPROVAL_REQUESTED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'URGENT',
      title: `Cancel approval · ${result.updated.itemNameSnapshot}`,
      body: dto.reason.trim(),
      rooms: [managerRoom(context.branchId!)],
      relatedEntityType: 'CancellationRequest',
      relatedEntityId: result.request.id,
      payload: {
        requestType: 'CANCELLATION',
        requestId: result.request.id,
        orderItemId: result.updated.id,
        itemName: result.updated.itemNameSnapshot,
      },
    });

    return {
      data: {
        orderItemId: result.updated.id,
        state: result.updated.state,
        version: result.updated.version,
        itemName: result.updated.itemNameSnapshot,
        cancellationRequestId: result.request.id,
        status: result.request.status,
      },
    };
  }
}
