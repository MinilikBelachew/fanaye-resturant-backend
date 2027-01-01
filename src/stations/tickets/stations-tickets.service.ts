import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { cancelCharge, lockSeat } from '../../billing/financial-guard';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import {
  branchRoom,
  managerRoom,
  stationRoom,
} from '../../realtime/ops-rooms';
import { OrderSlaQueueService } from '../../orders/queues/order-sla.queue';
import { StationsAccessService } from '../access/stations-access.service';
import { ExpectedVersionDto } from '../dto/expected-version.dto';
import { ReportCannotPrepareDto } from '../dto/report-cannot-prepare.dto';
import { StationQueueItemDto } from '../dto/station-queue-response.dto';
import { StationsMenuService } from '../menu/stations-menu.service';
import { ACTIVE_COOKING } from '../shared/stations-constants';
import {
  callPickupLabel,
  normalizeWorkflowMode,
  ticketInclude,
  toTicketDto,
  type TicketRecord,
} from '../shared/stations-format';

@Injectable()
export class StationsTicketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StationsAccessService,
    private readonly opsNotify: OpsNotifyService,
    private readonly orderSlaQueue: OrderSlaQueueService,
    private readonly menu: StationsMenuService,
  ) {}

  async assignChef(
    userId: string,
    orderItemId: string,
    chefMembershipId: string | null,
  ): Promise<StationQueueItemDto> {
    const context = await this.access.requireBranch(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: {
        id: orderItemId,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
      },
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    if (!item.currentPreparationStationId) {
      throw new NotFoundException('Order item not found.');
    }
    this.access.assertStationQueueAccess(context, item.currentPreparationStationId);

    if (chefMembershipId) {
      const chef = await this.prisma.tenantStaffMembership.findFirst({
        where: {
          id: chefMembershipId,
          tenantId: context.tenantId!,
          status: 'ACTIVE',
          roleAssignments: {
            some: { status: 'ACTIVE', role: { code: 'CHEF' } },
          },
        },
        select: { id: true },
      });
      if (!chef) {
        throw new NotFoundException('Selected chef was not found.');
      }
    }

    const updated = await this.prisma.orderItem.update({
      where: { id: item.id },
      data: {
        assignedChefMembershipId: chefMembershipId,
        chefAssignedAt: chefMembershipId ? new Date() : null,
        chefAssignedByMembershipId: chefMembershipId
          ? context.staffMembershipId
          : null,
        version: { increment: 1 },
      },
      include: ticketInclude,
    });

    const dto = toTicketDto(updated);
    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_UPDATED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: 'Chef assigned',
      body: dto.assignedChefName
        ? `${dto.itemName} → ${dto.assignedChefName}`
        : `${dto.itemName} unassigned`,
      rooms: [
        stationRoom(item.currentPreparationStationId),
        branchRoom(context.branchId!),
      ],
      relatedEntityType: 'OrderItem',
      relatedEntityId: dto.orderItemId,
      payload: { orderItemId: dto.orderItemId },
    });

    return dto;
  }

  async acknowledge(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    await this.access.assertNotWaitingButcher(userId, orderItemId);
    const result = await this.transition(
      userId,
      orderItemId,
      dto.expectedVersion,
      {
        from: ['QUEUED'],
        to: 'ACKNOWLEDGED',
        extra: { acknowledgedAt: new Date() },
      },
    );
    void this.orderSlaQueue.cancelUnacknowledgedTimer(orderItemId);
    return result;
  }

  async startPreparation(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    await this.access.assertNotWaitingButcher(userId, orderItemId);
    return this.transition(userId, orderItemId, dto.expectedVersion, {
      from: ['QUEUED', 'ACKNOWLEDGED'],
      to: 'IN_PREPARATION',
      extra: { preparationStartedAt: new Date() },
    });
  }

  async markReady(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    const context = await this.access.requireBranch(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      select: {
        currentPreparationStationId: true,
        tableSession: { select: { closedAt: true } },
        roomSession: { select: { closedAt: true } },
        outsideOrder: { select: { closedAt: true } },
      },
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    if (!item.currentPreparationStationId) {
      throw new NotFoundException('Order item not found.');
    }
    const station = await this.prisma.preparationStation.findFirst({
      where: {
        id: item.currentPreparationStationId,
        branchId: context.branchId!,
      },
      select: { workflowMode: true },
    });
    const quickServe =
      normalizeWorkflowMode(station?.workflowMode) === 'QUICK_SERVE';
    const seatingClosed = Boolean(
      item.tableSession?.closedAt ||
        item.roomSession?.closedAt ||
        item.outsideOrder?.closedAt,
    );

    const result = await this.transition(
      userId,
      orderItemId,
      dto.expectedVersion,
      {
        from:
          quickServe || seatingClosed
            ? ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION']
            : ['IN_PREPARATION'],
        to: 'READY',
        extra: { readyAt: new Date() },
      },
    );
    void this.orderSlaQueue.cancelAllItemTimers(orderItemId);
    return result;
  }

  async reportCannotPrepare(
    userId: string,
    orderItemId: string,
    dto: ReportCannotPrepareDto,
  ): Promise<StationQueueItemDto> {
    const loaded = await this.access.loadForMutation(
      userId,
      orderItemId,
      dto.expectedVersion,
    );
    if (!ACTIVE_COOKING.includes(loaded.item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_ITEM_STATE',
        errors: { state: loaded.item.state },
      });
    }

    const reason = dto.reasonDetail?.trim() || 'Cannot prepare';
    const stationId = loaded.item.currentPreparationStationId;
    const updated = await this.prisma.$transaction(async (tx) => {
      await lockSeat(tx, loaded.item);
      await tx.productionException.create({
        data: {
          tenantId: loaded.context.tenantId!,
          branchId: loaded.context.branchId!,
          orderItemId: loaded.item.id,
          stationId,
          reportedByMembershipId: loaded.context.staffMembershipId!,
          reasonCode: dto.reasonCode?.trim() || 'CANNOT_PREPARE',
          reasonDetail: reason,
          status: 'OPEN',
        },
      });
      const next = await tx.orderItem.update({
        where: { id: loaded.item.id },
        data: {
          state: 'CANNOT_PREPARE',
          version: { increment: 1 },
        },
        include: ticketInclude,
      });

      const hasChargedLine = await tx.billLine.findFirst({
        where: { orderItemId: next.id, chargeStatus: 'CHARGED' },
        select: { id: true },
      });
      if (hasChargedLine) {
        await cancelCharge(
          tx,
          next.id,
          loaded.context.staffMembershipId!,
          `Cannot prepare: ${reason}`,
        );
      }

      const now = new Date();
      if (next.tableSessionId) {
        const remaining = await tx.orderItem.count({
          where: {
            tableSessionId: next.tableSessionId,
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
        });
        if (remaining === 0) {
          await tx.billRequest.updateMany({
            where: {
              tableSessionId: next.tableSessionId,
              status: 'PENDING',
            },
            data: { status: 'CANCELLED', cancelledAt: now },
          });
          await tx.tableSession.updateMany({
            where: {
              id: next.tableSessionId,
              status: { in: ['ACTIVE_ORDER', 'BILL_REQUESTED'] },
            },
            data: {
              status: 'OPEN',
              billRequestedAt: null,
              version: { increment: 1 },
            },
          });
        }
      } else if (next.roomSessionId) {
        const remaining = await tx.orderItem.count({
          where: {
            roomSessionId: next.roomSessionId,
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
        });
        if (remaining === 0) {
          await tx.billRequest.updateMany({
            where: {
              roomSessionId: next.roomSessionId,
              status: 'PENDING',
            },
            data: { status: 'CANCELLED', cancelledAt: now },
          });
          await tx.roomSession.updateMany({
            where: {
              id: next.roomSessionId,
              status: { in: ['ACTIVE_ORDER', 'BILL_REQUESTED'] },
            },
            data: {
              status: 'OPEN',
              billRequestedAt: null,
              version: { increment: 1 },
            },
          });
        }
      } else if (next.outsideOrderId) {
        const remaining = await tx.orderItem.count({
          where: {
            outsideOrderId: next.outsideOrderId,
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
        });
        if (remaining === 0) {
          await tx.billRequest.updateMany({
            where: {
              outsideOrderId: next.outsideOrderId,
              status: 'PENDING',
            },
            data: { status: 'CANCELLED', cancelledAt: now },
          });
          await tx.outsideOrder.updateMany({
            where: {
              id: next.outsideOrderId,
              status: { in: ['ACTIVE_ORDER', 'BILL_REQUESTED'] },
            },
            data: {
              status: 'OPEN',
              version: { increment: 1 },
            },
          });
        }
      }

      return next;
    });

    const tableName = callPickupLabel(
      updated.tableSession,
      updated.roomSession,
    );
    await this.opsNotify.notify({
      type: OpsEventType.PRODUCTION_EXCEPTION,
      tenantId: loaded.context.tenantId!,
      branchId: loaded.context.branchId!,
      severity: 'URGENT',
      title: `Cannot prepare · ${tableName}`,
      body: `${updated.quantity}× ${updated.itemNameSnapshot} at ${updated.stationNameSnapshot}`,
      recipientMembershipId:
        updated.tableSession?.primaryWaiterMembershipId ??
        updated.roomSession?.primaryWaiterMembershipId ??
        undefined,
      rooms: [
        managerRoom(loaded.context.branchId!),
        stationRoom(stationId),
      ],
      relatedEntityType: 'OrderItem',
      relatedEntityId: updated.id,
      payload: {
        orderItemId: updated.id,
        tableSessionId: updated.tableSessionId,
        stationId,
        reason: dto.reasonDetail?.trim() || dto.reasonCode || 'CANNOT_PREPARE',
      },
    });

    void this.orderSlaQueue.cancelAllItemTimers(updated.id);

    if (dto.markSoldOut && updated.menuItemId) {
      const station = await this.prisma.preparationStation.findFirst({
        where: { id: stationId },
      });
      if (station) {
        await this.menu.applySoldOutOverride(
          loaded.context,
          updated.menuItemId,
          dto.reasonDetail?.trim() ||
            `Cannot prepare: ${updated.itemNameSnapshot}`,
        );
        await this.menu.notifyMenuAvailability(
          loaded.context,
          station,
          updated.itemNameSnapshot,
          {
            title: `Sold out · ${updated.itemNameSnapshot}`,
            body: `${station.name}: do not take new orders for ${updated.itemNameSnapshot}`,
            soldOut: true,
            remainingQty: null,
            state: 'SOLD_OUT',
          },
          updated.menuItemId,
        );
      }
    }

    return toTicketDto(updated);
  }

  async revertCannotPrepare(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    const loaded = await this.access.loadForMutation(
      userId,
      orderItemId,
      dto.expectedVersion,
    );
    if (loaded.item.state !== 'CANNOT_PREPARE') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_ITEM_STATE',
        errors: { state: loaded.item.state },
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await lockSeat(tx, loaded.item);

      const parentTable = loaded.item.tableSessionId
        ? await tx.tableSession.findUnique({
            where: { id: loaded.item.tableSessionId },
            include: { bill: true },
          })
        : null;
      const parentRoom = loaded.item.roomSessionId
        ? await tx.roomSession.findUnique({
            where: { id: loaded.item.roomSessionId },
            include: { bill: true },
          })
        : null;
      const parentOutside = loaded.item.outsideOrderId
        ? await tx.outsideOrder.findUnique({
            where: { id: loaded.item.outsideOrderId },
            include: { bills: { take: 1 } },
          })
        : null;
      const parent = parentTable ?? parentRoom ?? parentOutside;
      if (
        !parent ||
        parent.closedAt ||
        ['CLOSED', 'PAID'].includes(parent.status)
      ) {
        throw new ConflictException({
          status: 409,
          code: 'SESSION_CLOSED',
          message: 'Cannot revert an item on a closed or paid session.',
        });
      }

      const existingBill =
        parentTable?.bill ?? parentRoom?.bill ?? parentOutside?.bills?.[0];
      if (existingBill) {
        const code = ['PAID', 'CLOSED'].includes(existingBill.status)
          ? 'BILL_ALREADY_PAID'
          : 'BILL_ALREADY_GENERATED';
        throw new ConflictException({
          status: 409,
          code,
          message:
            'A bill already exists for this order. Add a new item instead of reverting.',
        });
      }

      const now = new Date();
      await tx.productionException.updateMany({
        where: { orderItemId: loaded.item.id, status: 'OPEN' },
        data: {
          status: 'RESOLVED',
          resolutionType: 'CONTINUE',
          resolvedByMembershipId: loaded.context.staffMembershipId!,
          resolvedAt: now,
        },
      });

      const next = await tx.orderItem.update({
        where: { id: loaded.item.id },
        data: {
          state: 'IN_PREPARATION',
          version: { increment: 1 },
        },
        include: ticketInclude,
      });

      if (next.tableSessionId && parentTable?.status === 'OPEN') {
        await tx.tableSession.update({
          where: { id: next.tableSessionId },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      } else if (next.roomSessionId && parentRoom?.status === 'OPEN') {
        await tx.roomSession.update({
          where: { id: next.roomSessionId },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      } else if (next.outsideOrderId && parentOutside?.status === 'OPEN') {
        await tx.outsideOrder.update({
          where: { id: next.outsideOrderId },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      }

      return next;
    });

    const tableName = callPickupLabel(
      updated.tableSession,
      updated.roomSession,
    );
    const stationId = loaded.item.currentPreparationStationId;
    await this.opsNotify.notify({
      type: OpsEventType.PRODUCTION_EXCEPTION,
      tenantId: loaded.context.tenantId!,
      branchId: loaded.context.branchId!,
      severity: 'ATTENTION',
      title: `Back in preparation · ${tableName}`,
      body: `${updated.quantity}× ${updated.itemNameSnapshot} at ${updated.stationNameSnapshot}`,
      recipientMembershipId:
        updated.tableSession?.primaryWaiterMembershipId ??
        updated.roomSession?.primaryWaiterMembershipId ??
        undefined,
      rooms: [
        managerRoom(loaded.context.branchId!),
        stationRoom(stationId),
      ],
      relatedEntityType: 'OrderItem',
      relatedEntityId: updated.id,
      payload: {
        orderItemId: updated.id,
        tableSessionId: updated.tableSessionId,
        stationId,
        reverted: true,
      },
    });

    // If this dish was marked sold out, make it available again for waiters.
    if (updated.menuItemId) {
      const station = await this.prisma.preparationStation.findFirst({
        where: { id: stationId },
      });
      await this.menu.clearAvailabilityOverrides(
        loaded.context,
        updated.menuItemId,
      );
      if (station) {
        await this.menu.notifyMenuAvailability(
          loaded.context,
          station,
          updated.itemNameSnapshot,
          {
            title: `Available again · ${updated.itemNameSnapshot}`,
            body: `${station.name}: ${updated.itemNameSnapshot} can be ordered again`,
            soldOut: false,
            remainingQty: null,
            state: 'AVAILABLE',
          },
          updated.menuItemId,
        );
      }
    }

    return toTicketDto(updated);
  }

  private async transition(
    userId: string,
    orderItemId: string,
    expectedVersion: number,
    spec: {
      from: string[];
      to: string;
      extra: Prisma.OrderItemUpdateInput;
    },
  ): Promise<StationQueueItemDto> {
    const loaded = await this.access.loadForMutation(
      userId,
      orderItemId,
      expectedVersion,
    );
    if (!spec.from.includes(loaded.item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_ITEM_STATE',
        errors: { state: loaded.item.state },
      });
    }
    const updated = await this.prisma.orderItem.update({
      where: { id: loaded.item.id },
      data: {
        ...spec.extra,
        state: spec.to,
        version: { increment: 1 },
      },
      include: ticketInclude,
    });

    await this.emitTicketTransition(loaded.context, updated, spec.to);

    return toTicketDto(updated);
  }

  private async emitTicketTransition(
    context: AuthContextDto,
    item: TicketRecord,
    toState: string,
  ) {
    const tableName = callPickupLabel(item.tableSession, item.roomSession);
    const stationId = item.currentPreparationStationId;
    if (!stationId) return;
    const tableId =
      item.tableSession?.tableId ?? item.roomSession?.hotelRoomId ?? null;
    const waiterMembershipId =
      item.tableSession?.primaryWaiterMembershipId ??
      item.roomSession?.primaryWaiterMembershipId ??
      null;
    const basePayload = {
      orderItemId: item.id,
      tableSessionId: item.tableSessionId,
      tableId,
      stationId,
      state: toState,
      itemName: item.itemNameSnapshot,
      quantity: item.quantity,
      tableDisplayName: tableName,
    };

    // READY is a waiter pickup alert — never fan out to the station that
    // just marked it (that was the old bug: kitchen notified itself).
    if (toState === 'READY') {
      this.opsNotify.broadcast({
        type: OpsEventType.TICKET_UPDATED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'INFO',
        title: `${item.itemNameSnapshot} → READY`,
        body: tableName,
        rooms: [managerRoom(context.branchId!)],
        relatedEntityType: 'OrderItem',
        relatedEntityId: item.id,
        payload: basePayload,
      });

      this.opsNotify.broadcast({
        type: OpsEventType.ITEM_READY,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `Ready · ${tableName}`,
        body: `${item.quantity}× ${item.itemNameSnapshot} from ${item.stationNameSnapshot}`,
        rooms: [branchRoom(context.branchId!)],
        relatedEntityType: 'OrderItem',
        relatedEntityId: item.id,
        payload: basePayload,
      });

      await this.opsNotify.notify({
        type: OpsEventType.ITEM_READY,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `Ready · ${tableName}`,
        body: `${item.quantity}× ${item.itemNameSnapshot} from ${item.stationNameSnapshot}`,
        recipientMembershipId: waiterMembershipId,
        relatedEntityType: 'OrderItem',
        relatedEntityId: item.id,
        payload: basePayload,
      });
      return;
    }

    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_UPDATED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: `${item.itemNameSnapshot} → ${toState}`,
      body: tableName,
      rooms: [
        stationRoom(stationId),
        managerRoom(context.branchId!),
        branchRoom(context.branchId!),
      ],
      relatedEntityType: 'OrderItem',
      relatedEntityId: item.id,
      payload: basePayload,
    });
  }
}
