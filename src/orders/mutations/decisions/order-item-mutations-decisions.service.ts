import {
  lockItem,
  cancelCharge,
  financialConflict,
} from '../../../billing/financial-guard';
import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { InventoryService } from '../../../inventory/inventory.service';
import { OpsEventType } from '../../../realtime/ops-events';
import { OpsNotifyService } from '../../../realtime/ops-notify.service';
import {
  COOKED_WASTE_PREFIX,
} from '../shared/order-item-mutations.constants';
import {
  DecideCancellationDto,
  DecideChangeDto,
} from '../../dto/order-item-mutation.dto';
import { MutationDataResponseDto } from '../../dto/order-item-mutation-response.dto';
import { OrderItemMutationsAccessService } from '../access/order-item-mutations-access.service';
import { OrderItemMutationsChangeService } from '../change/order-item-mutations-change.service';

@Injectable()
export class OrderItemMutationsDecisionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly inventory: InventoryService,
    private readonly access: OrderItemMutationsAccessService,
    private readonly change: OrderItemMutationsChangeService,
  ) {}

  async approveCancellation(
    userId: string,
    requestId: string,
    dto: DecideCancellationDto,
  ): Promise<MutationDataResponseDto> {
    return this.decideCancellation(userId, requestId, dto, true);
  }

  async rejectCancellation(
    userId: string,
    requestId: string,
    dto: DecideCancellationDto,
  ): Promise<MutationDataResponseDto> {
    return this.decideCancellation(userId, requestId, dto, false);
  }

  async approveChange(
    userId: string,
    requestId: string,
    dto: DecideChangeDto,
  ): Promise<MutationDataResponseDto> {
    return this.decideChange(userId, requestId, dto, true);
  }

  async rejectChange(
    userId: string,
    requestId: string,
    dto: DecideChangeDto,
  ): Promise<MutationDataResponseDto> {
    return this.decideChange(userId, requestId, dto, false);
  }

  async decideCancellation(
    userId: string,
    requestId: string,
    dto: DecideCancellationDto,
    approve: boolean,
  ): Promise<MutationDataResponseDto> {
    const context = await this.access.requireApprover(userId);
    const request = await this.prisma.cancellationRequest.findFirst({
      where: { id: requestId, branchId: context.branchId! },
      include: { orderItem: true },
    });
    if (!request)
      throw new NotFoundException('Cancellation request not found.');

    if (request.status !== 'PENDING') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CANCELLATION_NOT_PENDING',
        errors: { status: request.status },
      });
    }
    this.access.assertVersion(request.orderItem.version, dto.expectedOrderItemVersion);

    const now = new Date();
    const disposition = dto.disposition;
    const isCookedWaste = disposition === 'COOKED_WASTE';
    const finalReason = isCookedWaste
      ? `${COOKED_WASTE_PREFIX}${request.reason}`
      : request.reason;

    const result = await this.prisma.$transaction(async (tx) => {
      const fresh = await lockItem(
        tx,
        request.orderItemId,
        dto.expectedOrderItemVersion,
        true,
      );
      if (fresh.state !== 'CANCELLATION_REQUESTED')
        financialConflict('CANCELLATION_NOT_PENDING');
      if (approve)
        await cancelCharge(
          tx,
          request.orderItemId,
          context.staffMembershipId!,
          finalReason,
          disposition,
        );
      await tx.cancellationRequest.update({
        where: { id: request.id, status: 'PENDING' },
        data: {
          status: approve ? 'APPROVED' : 'REJECTED',
          decidedByMembershipId: context.staffMembershipId!,
          decidedAt: now,
          decisionReason: dto.decisionReason?.trim() || null,
        },
      });

      if (approve) {
        const updated = await tx.orderItem.update({
          where: {
            id: request.orderItemId,
            version: dto.expectedOrderItemVersion,
          },
          data: {
            state: 'CANCELLED',
            cancelledAt: now,
            cancelledByMembershipId: context.staffMembershipId!,
            cancellationReason: finalReason,
            version: { increment: 1 },
          },
        });
        if (isCookedWaste) {
          await this.inventory.recordWasteForOrderItemAdjustment(
            tx,
            {
              id: updated.id,
              tenantId: updated.tenantId,
              branchId: updated.branchId,
            },
            updated.id,
            {
              previousQty: updated.quantity,
              wasteQty: updated.quantity,
              note: finalReason,
            },
            context.staffMembershipId,
          );
        } else {
          await this.inventory.reverseForOrderItem(
            tx,
            {
              id: updated.id,
              tenantId: updated.tenantId,
              branchId: updated.branchId,
            },
            context.staffMembershipId,
          );
        }
        if (updated.tableSessionId) {
          const remaining = await tx.orderItem.count({
            where: {
              tableSessionId: updated.tableSessionId,
              cancelledAt: null,
              state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
            },
          });
          if (remaining === 0) {
            await tx.tableSession.updateMany({
              where: {
                id: updated.tableSessionId,
                status: 'ACTIVE_ORDER',
              },
              data: { status: 'OPEN', version: { increment: 1 } },
            });
          }
        }
        return updated;
      }

      return tx.orderItem.update({
        where: {
          id: request.orderItemId,
          version: dto.expectedOrderItemVersion,
        },
        data: {
          state: request.stateAtRequest,
          version: { increment: 1 },
        },
      });
    });

    await this.opsNotify.notify({
      type: OpsEventType.APPROVAL_DECIDED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'ATTENTION',
      title: approve
        ? `Cancel approved · ${result.itemNameSnapshot}`
        : `Cancel rejected · ${result.itemNameSnapshot}`,
      body: dto.decisionReason?.trim() || null,
      recipientMembershipId: request.requestedByMembershipId,
      relatedEntityType: 'CancellationRequest',
      relatedEntityId: request.id,
      payload: {
        requestType: 'CANCELLATION',
        requestId: request.id,
        orderItemId: result.id,
        status: approve ? 'APPROVED' : 'REJECTED',
      },
    });

    return {
      data: {
        orderItemId: result.id,
        state: result.state,
        version: result.version,
        itemName: result.itemNameSnapshot,
        cancellationRequestId: request.id,
        status: approve ? 'APPROVED' : 'REJECTED',
        cancelledAt: result.cancelledAt,
      },
    };
  }

  async decideChange(
    userId: string,
    requestId: string,
    dto: DecideChangeDto,
    approve: boolean,
  ): Promise<MutationDataResponseDto> {
    const context = await this.access.requireApprover(userId);
    const request = await this.prisma.orderChangeRequest.findFirst({
      where: { id: requestId, branchId: context.branchId! },
      include: { orderItem: true },
    });
    if (!request) throw new NotFoundException('Change request not found.');
    if (request.status !== 'PENDING') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CHANGE_NOT_PENDING',
        errors: { status: request.status },
      });
    }
    this.access.assertVersion(request.orderItem.version, dto.expectedOrderItemVersion);

    const now = new Date();
    if (!approve) {
      const updated = await this.prisma.$transaction(async (tx) => {
        await tx.orderChangeRequest.update({
          where: { id: request.id },
          data: {
            status: 'REJECTED',
            decidedByMembershipId: context.staffMembershipId!,
            decidedAt: now,
            decisionReason: dto.decisionReason?.trim() || null,
          },
        });
        return tx.orderItem.update({
          where: {
            id: request.orderItemId,
            version: dto.expectedOrderItemVersion,
          },
          data: {
            state: request.stateAtRequest,
            version: { increment: 1 },
          },
        });
      });
      await this.opsNotify.notify({
        type: OpsEventType.APPROVAL_DECIDED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `Change rejected · ${updated.itemNameSnapshot}`,
        body: dto.decisionReason?.trim() || null,
        recipientMembershipId: request.requestedByMembershipId,
        relatedEntityType: 'OrderChangeRequest',
        relatedEntityId: request.id,
        payload: {
          requestType: 'CHANGE',
          requestId: request.id,
          orderItemId: updated.id,
          status: 'REJECTED',
        },
      });
      return {
        data: {
          orderItemId: updated.id,
          state: updated.state,
          version: updated.version,
          itemName: updated.itemNameSnapshot,
          changeRequestId: request.id,
          status: 'REJECTED',
          applied: false,
        },
      };
    }

    const change = (request.requestedChangeJson ?? {}) as {
      menuItemId?: string;
      specialInstruction?: string | null;
      newQuantity?: number;
      previousQuantity?: number;
    };
    const isQtyReduction = change.newQuantity !== undefined;
    const disposition = dto.disposition ?? 'NOT_COOKED';
    const applied = isQtyReduction
      ? await this.change.applyQuantityAdjustment(context, request.orderItem, {
          newQuantity: change.newQuantity!,
          disposition,
          reason:
            request.reason ||
            `Reduce quantity ${request.orderItem.quantity} → ${change.newQuantity}`,
          restoreState: request.stateAtRequest,
        })
      : await this.change.applyChange(
          context,
          request.orderItem,
          change,
          request.reason,
          false,
        );

    await this.prisma.orderChangeRequest.update({
      where: { id: request.id },
      data: {
        status: 'APPLIED',
        ...(isQtyReduction
          ? {
              requestedChangeJson: {
                ...change,
                disposition,
              } as Prisma.InputJsonValue,
            }
          : {}),
        decidedByMembershipId: context.staffMembershipId!,
        decidedAt: now,
        decisionReason: dto.decisionReason?.trim() || null,
      },
    });

    await this.opsNotify.notify({
      type: OpsEventType.APPROVAL_DECIDED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'ATTENTION',
      title: `Change approved · ${applied.itemName}`,
      body: dto.decisionReason?.trim() || null,
      recipientMembershipId: request.requestedByMembershipId,
      relatedEntityType: 'OrderChangeRequest',
      relatedEntityId: request.id,
      payload: {
        requestType: 'CHANGE',
        requestId: request.id,
        orderItemId: applied.orderItemId,
        status: 'APPLIED',
      },
    });

    return {
      data: {
        ...applied,
        changeRequestId: request.id,
        status: 'APPLIED',
      },
    };
  }
}
