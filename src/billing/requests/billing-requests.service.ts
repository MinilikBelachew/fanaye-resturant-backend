import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { BillingAccessService } from '../access/billing-access.service';
import { BillingIdempotencyService } from '../shared/billing-idempotency.service';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { BillRequestCreatedDto } from '../dto/billing-response.dto';
import {
  ExpectedOutsideOrderVersionDto,
  ExpectedRoomSessionVersionDto,
  ExpectedTableSessionVersionDto,
} from '../dto/expected-table-session-version.dto';
import { OpsEventType } from '../../realtime/ops-events';
import {
  CHARGEABLE_ITEM,
  REQUEST_COMMAND,
  REQUESTABLE,
} from '../shared/billing-constants';

@Injectable()
export class BillingRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BillingAccessService,
    private readonly idempotency: BillingIdempotencyService,
    private readonly opsNotify: OpsNotifyService,
  ) {}

  async requestBill(
    userId: string,
    tableSessionId: string,
    dto: ExpectedTableSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillRequestCreatedDto> {
    const context = await this.access.requireWaiterOnShift(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(context, REQUEST_COMMAND, key, {
      tableSessionId,
      ...dto,
    });
    if (existing) return existing as unknown as BillRequestCreatedDto;

    const session = await this.prisma.tableSession.findFirst({
      where: { id: tableSessionId, branchId: context.branchId! },
      include: {
        orders: {
          include: {
            items: { include: { modifiers: true } },
          },
        },
        bill: true,
        billRequests: {
          where: { status: 'PENDING' },
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!session) throw new NotFoundException('Table session not found.');

    this.access.assertPrimaryWaiter(context, session);
    if (session.version !== dto.expectedTableSessionVersion) {
      this.idempotency.staleVersion(session.version);
    }
    if (!REQUESTABLE.includes(session.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SESSION_NOT_BILLABLE',
        errors: { status: session.status },
      });
    }
    if (session.bill) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_ALREADY_EXISTS',
        errors: { bill: 'BILL_ALREADY_EXISTS' },
      });
    }
    if (session.billRequests.length > 0) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_REQUEST_PENDING',
        errors: { billRequest: 'BILL_REQUEST_PENDING' },
      });
    }

    const chargeable = session.orders.flatMap((order) =>
      order.items.filter((item) =>
        CHARGEABLE_ITEM(item.state, item.cancelledAt),
      ),
    );
    if (chargeable.length === 0) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_REQUEST_EMPTY',
        errors: { items: 'BILL_REQUEST_EMPTY' },
      });
    }

    const now = new Date();
    const payload = await this.prisma.$transaction(async (tx) => {
      const request = await tx.billRequest.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: session.businessDate,
          tableSessionId: session.id,
          requestedByMembershipId: context.staffMembershipId!,
          requestedAt: now,
          status: 'PENDING',
        },
      });
      const updated = await tx.tableSession.update({
        where: { id: session.id },
        data: {
          status: 'BILL_REQUESTED',
          billRequestedAt: now,
          version: { increment: 1 },
        },
      });
      const created: BillRequestCreatedDto = {
        billRequestId: request.id,
        status: request.status,
        requestedAt: request.requestedAt,
        tableSession: {
          status: updated.status,
          version: updated.version,
        },
      };
      await this.idempotency.storeIdempotent(
        tx,
        context,
        REQUEST_COMMAND,
        key,
        { tableSessionId, ...dto },
        created,
        request.id,
      );
      return created;
    });

    const table = await this.prisma.diningTable.findUnique({
      where: { id: session.tableId },
      select: { displayName: true, displayNumber: true },
    });
    const tableLabel = table?.displayNumber ?? table?.displayName ?? 'Table';

    await this.opsNotify.notifyCashiers({
      type: OpsEventType.BILL_REQUEST_CREATED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'URGENT',
      title: `Bill request · ${tableLabel}`,
      body: 'Waiter requested a bill at cashier.',
      relatedEntityType: 'BillRequest',
      relatedEntityId: payload.billRequestId,
      payload: {
        billRequestId: payload.billRequestId,
        tableSessionId: session.id,
        tableId: session.tableId,
      },
    });

    return payload;
  }

  async requestBillForRoom(
    userId: string,
    roomSessionId: string,
    dto: ExpectedRoomSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillRequestCreatedDto> {
    const context = await this.access.requireWaiterOnShift(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(context, REQUEST_COMMAND, key, {
      roomSessionId,
      ...dto,
    });
    if (existing) return existing as unknown as BillRequestCreatedDto;

    const session = await this.prisma.roomSession.findFirst({
      where: { id: roomSessionId, branchId: context.branchId! },
      include: {
        hotelRoom: true,
        orders: {
          include: {
            items: { include: { modifiers: true } },
          },
        },
        bill: true,
        billRequests: {
          where: { status: 'PENDING' },
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!session) throw new NotFoundException('Room session not found.');

    this.access.assertPrimaryWaiter(context, session);
    if (session.version !== dto.expectedRoomSessionVersion) {
      this.idempotency.staleVersion(session.version);
    }
    if (!REQUESTABLE.includes(session.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SESSION_NOT_BILLABLE',
        errors: { status: session.status },
      });
    }
    if (session.bill) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_ALREADY_EXISTS',
        errors: { bill: 'BILL_ALREADY_EXISTS' },
      });
    }
    if (session.billRequests.length > 0) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_REQUEST_PENDING',
        errors: { billRequest: 'BILL_REQUEST_PENDING' },
      });
    }

    const chargeable = session.orders.flatMap((order) =>
      order.items.filter((item) =>
        CHARGEABLE_ITEM(item.state, item.cancelledAt),
      ),
    );
    if (chargeable.length === 0) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_REQUEST_EMPTY',
        errors: { items: 'BILL_REQUEST_EMPTY' },
      });
    }

    const now = new Date();
    const payload = await this.prisma.$transaction(async (tx) => {
      const request = await tx.billRequest.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: session.businessDate,
          roomSessionId: session.id,
          requestedByMembershipId: context.staffMembershipId!,
          requestedAt: now,
          status: 'PENDING',
        },
      });
      const updated = await tx.roomSession.update({
        where: { id: session.id },
        data: {
          status: 'BILL_REQUESTED',
          billRequestedAt: now,
          version: { increment: 1 },
        },
      });
      const created: BillRequestCreatedDto = {
        billRequestId: request.id,
        status: request.status,
        requestedAt: request.requestedAt,
        roomSession: {
          status: updated.status,
          version: updated.version,
        },
      };
      await this.idempotency.storeIdempotent(
        tx,
        context,
        REQUEST_COMMAND,
        key,
        { roomSessionId, ...dto },
        created,
        request.id,
      );
      return created;
    });

    await this.opsNotify.notifyCashiers({
      type: OpsEventType.BILL_REQUEST_CREATED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'URGENT',
      title: `Bill request · Room ${session.hotelRoom.roomNumber}`,
      body: 'Waiter requested a room-service bill at cashier.',
      relatedEntityType: 'BillRequest',
      relatedEntityId: payload.billRequestId,
      payload: {
        billRequestId: payload.billRequestId,
        roomSessionId: session.id,
        hotelRoomId: session.hotelRoomId,
      },
    });

    return payload;
  }

  async requestBillForOutsideOrder(
    userId: string,
    outsideOrderId: string,
    dto: ExpectedOutsideOrderVersionDto,
    idempotencyKey?: string,
  ): Promise<BillRequestCreatedDto> {
    const context = await this.access.requireWaiterOnShift(userId, true);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(context, REQUEST_COMMAND, key, {
      outsideOrderId,
      ...dto,
    });
    if (existing) return existing as unknown as BillRequestCreatedDto;

    const order = await this.prisma.outsideOrder.findFirst({
      where: { id: outsideOrderId, branchId: context.branchId! },
      include: {
        station: { select: { id: true, directOrderEnabled: true } },
        orders: {
          include: {
            items: { include: { modifiers: true } },
          },
        },
        bills: { take: 1 },
        billRequests: {
          where: { status: 'PENDING' },
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!order) throw new NotFoundException('Outside order not found.');

    if (context.roleCode === 'STATION_OPERATOR') {
      if (
        !order.stationId ||
        order.stationId !== context.stationId ||
        !order.station?.directOrderEnabled ||
        order.createdByMembershipId !== context.staffMembershipId
      ) {
        throw new ForbiddenException(
          'Only direct counter orders owned by your station can request a bill here.',
        );
      }
    } else {
      this.access.assertPrimaryWaiter(context, {
        primaryWaiterMembershipId: order.createdByMembershipId,
      });
    }
    if (order.version !== dto.expectedOutsideOrderVersion) {
      this.idempotency.staleVersion(order.version);
    }
    if (!REQUESTABLE.includes(order.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SESSION_NOT_BILLABLE',
        errors: { status: order.status },
      });
    }
    if (order.bills.length > 0) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_ALREADY_EXISTS',
        errors: { bill: 'BILL_ALREADY_EXISTS' },
      });
    }
    if (order.billRequests.length > 0) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_REQUEST_PENDING',
        errors: { billRequest: 'BILL_REQUEST_PENDING' },
      });
    }

    const chargeable = order.orders.flatMap((o) =>
      o.items.filter((item) => CHARGEABLE_ITEM(item.state, item.cancelledAt)),
    );
    if (chargeable.length === 0) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_REQUEST_EMPTY',
        errors: { items: 'BILL_REQUEST_EMPTY' },
      });
    }

    const now = new Date();
    const payload = await this.prisma.$transaction(async (tx) => {
      const request = await tx.billRequest.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: order.businessDate,
          outsideOrderId: order.id,
          requestedByMembershipId: context.staffMembershipId!,
          requestedAt: now,
          status: 'PENDING',
        },
      });
      const updated = await tx.outsideOrder.update({
        where: { id: order.id },
        data: {
          status: 'BILL_REQUESTED',
          version: { increment: 1 },
        },
      });
      const created: BillRequestCreatedDto = {
        billRequestId: request.id,
        status: request.status,
        requestedAt: request.requestedAt,
        outsideOrder: {
          status: updated.status,
          version: updated.version,
        },
      };
      await this.idempotency.storeIdempotent(
        tx,
        context,
        REQUEST_COMMAND,
        key,
        { outsideOrderId, ...dto },
        created,
        request.id,
      );
      return created;
    });

    await this.opsNotify.notifyCashiers({
      type: OpsEventType.BILL_REQUEST_CREATED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'URGENT',
      title: `Bill request · Outside (${order.destinationName})`,
      body: 'Waiter requested an outside-order bill at cashier.',
      relatedEntityType: 'BillRequest',
      relatedEntityId: payload.billRequestId,
      payload: {
        billRequestId: payload.billRequestId,
        outsideOrderId: order.id,
      },
    });

    return payload;
  }

  async cancelBillRequest(
    userId: string,
    billRequestId: string,
  ): Promise<BillRequestCreatedDto> {
    const context = await this.access.requireWaiterOnShift(userId, true);
    const request = await this.prisma.billRequest.findFirst({
      where: { id: billRequestId, branchId: context.branchId! },
      include: {
        tableSession: true,
        roomSession: true,
        outsideOrder: {
          include: {
            station: { select: { id: true, directOrderEnabled: true } },
          },
        },
      },
    });
    if (!request) throw new NotFoundException('Bill request not found.');
    const seating =
      request.tableSession ??
      request.roomSession ??
      (request.outsideOrder
        ? {
            primaryWaiterMembershipId:
              request.outsideOrder.createdByMembershipId,
          }
        : null);
    if (!seating) throw new NotFoundException('Bill request seating missing.');
    if (context.roleCode === 'STATION_OPERATOR') {
      if (
        !request.outsideOrder?.stationId ||
        request.outsideOrder.stationId !== context.stationId ||
        !request.outsideOrder.station?.directOrderEnabled ||
        request.outsideOrder.createdByMembershipId !== context.staffMembershipId
      ) {
        throw new ForbiddenException(
          'Only your station bill requests can be cancelled here.',
        );
      }
    } else {
      this.access.assertPrimaryWaiter(context, seating);
    }
    if (request.status !== 'PENDING') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_REQUEST_NOT_PENDING',
        errors: { status: request.status },
      });
    }

    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const cancelled = await tx.billRequest.update({
        where: { id: request.id },
        data: { status: 'CANCELLED', cancelledAt: now },
      });
      if (request.tableSessionId) {
        const hasOrders = await tx.order.count({
          where: { tableSessionId: request.tableSessionId },
        });
        const updated = await tx.tableSession.update({
          where: { id: request.tableSessionId },
          data: {
            status: hasOrders > 0 ? 'ACTIVE_ORDER' : 'OPEN',
            billRequestedAt: null,
            version: { increment: 1 },
          },
        });
        return {
          billRequestId: cancelled.id,
          status: cancelled.status,
          requestedAt: cancelled.requestedAt,
          tableSession: {
            status: updated.status,
            version: updated.version,
          },
        };
      }
      if (request.roomSessionId) {
        const hasOrders = await tx.order.count({
          where: { roomSessionId: request.roomSessionId },
        });
        const updated = await tx.roomSession.update({
          where: { id: request.roomSessionId },
          data: {
            status: hasOrders > 0 ? 'ACTIVE_ORDER' : 'OPEN',
            billRequestedAt: null,
            version: { increment: 1 },
          },
        });
        return {
          billRequestId: cancelled.id,
          status: cancelled.status,
          requestedAt: cancelled.requestedAt,
          roomSession: {
            status: updated.status,
            version: updated.version,
          },
        };
      }
      const hasOrders = await tx.order.count({
        where: { outsideOrderId: request.outsideOrderId! },
      });
      const updated = await tx.outsideOrder.update({
        where: { id: request.outsideOrderId! },
        data: {
          status: hasOrders > 0 ? 'ACTIVE_ORDER' : 'OPEN',
          version: { increment: 1 },
        },
      });
      return {
        billRequestId: cancelled.id,
        status: cancelled.status,
        requestedAt: cancelled.requestedAt,
        outsideOrder: {
          status: updated.status,
          version: updated.version,
        },
      };
    });
    return result;
  }
}
