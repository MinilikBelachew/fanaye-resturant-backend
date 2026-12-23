import {
  checkGeneration,
  checkPayment,
  financialConflict,
  lockSeat,
} from './financial-guard';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { basename, join } from 'path';
import { Prisma } from '@prisma/client';
import { paymentPage, paymentBuckets, PaymentRange } from './payment-pages';
import { CaslService } from '../casl/casl.service';
import { DailyCloseService } from '../daily-close/daily-close.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import { businessDateUtc } from '../common/business-date';
import { resolveWaiterFloorAccess } from '../common/waiter-floor-access';
import { OpsEventType } from '../realtime/ops-events';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import { BankVerifyService } from '../bank-verify/bank-verify.service';
import { InventoryService } from '../inventory/inventory.service';
import { PaymentBanksService } from '../payment-banks/payment-banks.service';
import { normalizeBankKey } from '../payment-banks/payment-banks.constants';
import { VerifyEtBank } from '../verify-et/verify-et.types';
import {
  ExpectedOutsideOrderVersionDto,
  ExpectedRoomSessionVersionDto,
  ExpectedSessionVersionDto,
  ExpectedTableSessionVersionDto,
} from './dto/expected-table-session-version.dto';
import { CashPaymentDto, TransferPaymentDto } from './dto/payment.dto';
import { CounterSaleDto } from './dto/counter-sale.dto';
import {
  BillDto,
  BillRequestCreatedDto,
  CashierBillRequestDto,
  CashierBillRequestsResponseDto,
  CashierActiveBillsResponseDto,
  CashPaymentResponseDto,
  PaymentDto,
  PublicReceiptDto,
  SessionBillResponseDto,
  TransferPaymentResponseDto,
} from './dto/billing-response.dto';

const REQUEST_COMMAND = 'bill.request';
const GENERATE_COMMAND = 'bill.generate';
const WAITER_GENERATE_COMMAND = 'bill.waiter_generate_table';
const WAITER_GENERATE_OUTSIDE_COMMAND = 'bill.waiter_generate_outside';
const CASH_COMMAND = 'payment.cash';
const TRANSFER_COMMAND = 'payment.transfer';

const REQUESTABLE = ['OPEN', 'ACTIVE_ORDER', 'ATTENTION_REQUIRED'];
/** Waiter-like roles that own a table session (not a CASL subject — ownership). */
const SHIFT_OWNER_ROLES = ['WAITER', 'DISPATCHER'];
const CHARGEABLE_ITEM = (state: string, cancelledAt: Date | null) =>
  !cancelledAt && !['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(state);

@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly dailyClose: DailyCloseService,
    private readonly verifyEt: BankVerifyService,
    private readonly casl: CaslService,
    private readonly inventory: InventoryService,
    private readonly paymentBanks: PaymentBanksService,
  ) {}

  async requestBill(
    userId: string,
    tableSessionId: string,
    dto: ExpectedTableSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillRequestCreatedDto> {
    const context = await this.requireWaiterOnShift(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(context, REQUEST_COMMAND, key, {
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

    this.assertPrimaryWaiter(context, session);
    if (session.version !== dto.expectedTableSessionVersion) {
      this.staleVersion(session.version);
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
      await this.storeIdempotent(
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
    const context = await this.requireWaiterOnShift(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(context, REQUEST_COMMAND, key, {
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

    this.assertPrimaryWaiter(context, session);
    if (session.version !== dto.expectedRoomSessionVersion) {
      this.staleVersion(session.version);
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
      await this.storeIdempotent(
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
    const context = await this.requireWaiterOnShift(userId, true);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(context, REQUEST_COMMAND, key, {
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
      this.assertPrimaryWaiter(context, {
        primaryWaiterMembershipId: order.createdByMembershipId,
      });
    }
    if (order.version !== dto.expectedOutsideOrderVersion) {
      this.staleVersion(order.version);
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
      await this.storeIdempotent(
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
    const context = await this.requireWaiterOnShift(userId, true);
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
      this.assertPrimaryWaiter(context, seating);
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

  async listCashierBillRequests(
    userId: string,
  ): Promise<CashierBillRequestsResponseDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'BillQueue',
      'Bill request queue is for cashiers.',
    );

    const requests = await this.prisma.billRequest.findMany({
      where: {
        branchId: context.branchId!,
        status: 'PENDING',
      },
      include: {
        requestedBy: true,
        tableSession: {
          include: {
            table: true,
            orders: {
              include: {
                items: { include: { modifiers: true } },
              },
            },
          },
        },
        roomSession: {
          include: {
            hotelRoom: true,
            orders: {
              include: {
                items: { include: { modifiers: true } },
              },
            },
          },
        },
        outsideOrder: {
          include: {
            orders: {
              include: {
                items: { include: { modifiers: true } },
              },
            },
          },
        },
      },
      orderBy: { requestedAt: 'asc' },
      take: 100,
    });

    const now = Date.now();
    const data: CashierBillRequestDto[] = requests.map((request) => {
      const seating =
        request.tableSession ?? request.roomSession ?? request.outsideOrder;
      const orders = seating?.orders ?? [];
      const rawItems = orders.flatMap((order) => order.items);
      const items = rawItems.filter((item) =>
        CHARGEABLE_ITEM(item.state, item.cancelledAt),
      );
      const estimated = items.reduce(
        (sum, item) => sum.plus(lineTotal(item)),
        new Prisma.Decimal(0),
      );
      const warnings: string[] = [];
      if (
        items.some((item) =>
          ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION', 'READY'].includes(
            item.state,
          ),
        )
      ) {
        warnings.push('UNSERVED_ITEMS');
      }
      if (rawItems.some((item) => item.state === 'CANNOT_PREPARE')) {
        warnings.push('PRODUCTION_EXCEPTION');
      }
      if (items.some((item) => item.state === 'CANCELLATION_REQUESTED')) {
        warnings.push('PENDING_CANCELLATION');
      }
      if (items.some((item) => item.state === 'CHANGE_REQUESTED')) {
        warnings.push('PENDING_CHANGE');
      }
      const table = request.tableSession?.table;
      const room = request.roomSession?.hotelRoom;
      const outside = request.outsideOrder;
      return {
        billRequestId: request.id,
        tableSessionId: request.tableSessionId,
        roomSessionId: request.roomSessionId,
        outsideOrderId: request.outsideOrderId,
        tableDisplayName: table
          ? (table.displayNumber ?? table.displayName.replace(/^Table\s+/i, ''))
          : room
            ? `Room ${room.roomNumber}`
            : outside
              ? outside.destinationType === 'BAR_COUNTER'
                ? `Counter · ${outside.destinationName}`
                : `Outside · ${outside.destinationName}`
              : 'Seating',
        waiter: {
          membershipId: request.requestedByMembershipId,
          displayName: request.requestedBy.employeeDisplayName,
        },
        requestedAt: request.requestedAt,
        requestAgeSeconds: Math.max(
          0,
          Math.floor((now - request.requestedAt.getTime()) / 1000),
        ),
        estimatedAmount: money(estimated),
        currencyCode: 'ETB',
        expectedTableSessionVersion: request.tableSession?.version,
        expectedRoomSessionVersion: request.roomSession?.version,
        expectedOutsideOrderVersion: request.outsideOrder?.version,
        warnings,
      };
    });

    return { data };
  }

  async listCashierActiveBills(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
  ): Promise<CashierActiveBillsResponseDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'BillQueue',
      'Bill queue is for cashiers.',
    );

    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 25));
    const where: Prisma.BillWhereInput = {
      branchId: context.branchId!,
      status: { in: ['GENERATED', 'PAYMENT_PENDING'] },
    };

    const [total, bills] = await Promise.all([
      this.prisma.bill.count({ where }),
      this.prisma.bill.findMany({
        where,
        include: {
          tenant: {
            include: {
              entitlements: {
                where: { entitlementKey: 'TENANT_PROFILE' },
              },
            },
          },
          branch: true,
          generatedBy: { include: { user: true } },
          tableSession: {
            include: {
              table: true,
              primaryWaiter: { include: { user: true } },
            },
          },
          roomSession: {
            include: {
              hotelRoom: true,
              primaryWaiter: { include: { user: true } },
            },
          },
          outsideOrder: {
            include: {
              createdBy: { include: { user: true } },
            },
          },
          lines: {
            where: { chargeStatus: { not: 'CANCELLED_NO_CHARGE' } },
            orderBy: { sortOrder: 'asc' },
          },
        },
        orderBy: { generatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: bills.map((bill) => {
        const table = bill.tableSession?.table;
        const room = bill.roomSession?.hotelRoom;
        const outside = bill.outsideOrder;
        const waiter =
          bill.tableSession?.primaryWaiter?.employeeDisplayName ??
          bill.tableSession?.primaryWaiter?.user?.displayName ??
          bill.roomSession?.primaryWaiter?.employeeDisplayName ??
          bill.roomSession?.primaryWaiter?.user?.displayName ??
          outside?.createdBy?.employeeDisplayName ??
          outside?.createdBy?.user?.displayName ??
          'Server';

        const tableDisplayName = table
          ? (table.displayNumber ?? table.displayName.replace(/^Table\s+/i, ''))
          : room
            ? ('Room ' + room.roomNumber)
            : outside
              ? outside.destinationType === 'BAR_COUNTER'
                ? 'Counter · ' + outside.destinationName
                : 'Outside · ' + outside.destinationName
              : 'Counter';

        return {
          ...toBillDto(bill),
          tableDisplayName,
          waiterName: waiter,
          tableSessionVersion:
            bill.tableSession?.version ??
            bill.roomSession?.version ??
            outside?.version ??
            1,
        };
      }),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async listCashierLiveTables(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
    search?: string,
    filter?: string,
  ) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'BillQueue',
      'Live table cross-check is for cashiers and managers.',
    );

    const page = Number.isSafeInteger(pageRaw) && pageRaw! > 0 ? pageRaw! : 1;
    const limit = Number.isSafeInteger(limitRaw)
      ? Math.min(100, Math.max(1, limitRaw!))
      : 25;
    const term = search?.trim() || '';
    const { stats, sessions } = await this.prisma.$transaction(
      async (tx) => {
        // Match lineTotal: modifiers are per unit and cancelled lines never contribute.
        const [stats] = await tx.$queryRaw<
          Array<{
            ids: string[];
            total: number;
            open: number;
            value: string;
            mismatch: number;
            unbilled: number;
          }>
        >(Prisma.sql`
        WITH live AS (
          SELECT s.id,s.opened_at,amount,
            CASE WHEN b.id IS NULL THEN 'NO_BILL' WHEN amount=round(b.total_amount,2) THEN 'MATCHED' ELSE 'MISMATCH' END AS check_status,
            coalesce(t.display_number,t.display_name,s.customer_name,'Table') AS label,
            coalesce(l.name,'Main Floor') AS location,
            coalesce(w.employee_display_name,u.display_name,'Server') AS waiter,b.bill_number
          FROM table_sessions s
          LEFT JOIN dining_tables t ON t.id=s.table_id
          LEFT JOIN table_locations l ON l.id=t.location_id
          LEFT JOIN tenant_staff_memberships w ON w.id=s.primary_waiter_membership_id
          LEFT JOIN app_users u ON u.id=w.user_id
          LEFT JOIN bills b ON b.table_session_id=s.id
          CROSS JOIN LATERAL (
            SELECT round(coalesce(sum(i.quantity*(i.unit_price_snapshot + coalesce(
              (SELECT sum(m.price_delta_snapshot) FROM order_item_modifiers m WHERE m.order_item_id=i.id),0))),0),2) amount
            FROM orders o JOIN order_items i ON i.order_id=o.id
            WHERE o.table_session_id=s.id AND i.cancelled_at IS NULL AND i.state<>'CANCELLED'
          ) sums
          WHERE s.branch_id=${context.branchId}::uuid AND s.closed_at IS NULL AND s.status<>'CLOSED'
        ), matched AS (
          SELECT * FROM live WHERE true
            ${filter && filter !== 'ALL' ? Prisma.sql`AND check_status=${filter}` : Prisma.empty}
            ${
              term
                ? Prisma.sql`AND (strpos(lower(label),lower(${term}))>0 OR strpos(lower(location),lower(${term}))>0
              OR strpos(lower(waiter),lower(${term}))>0 OR strpos(lower(bill_number),lower(${term}))>0)`
                : Prisma.empty
            }
        )
        SELECT count(*)::int AS open,coalesce(sum(amount),0)::text AS value,
          (count(*) FILTER (WHERE check_status='MISMATCH'))::int mismatch,
          (count(*) FILTER (WHERE check_status='NO_BILL'))::int unbilled,
          (SELECT count(*)::int FROM matched) total,
          ARRAY(SELECT id FROM matched ORDER BY opened_at DESC,id LIMIT ${limit} OFFSET ${(page - 1) * limit}) ids
        FROM live`);
        const sessions = await tx.tableSession.findMany({
          where: { branchId: context.branchId!, id: { in: stats.ids } },
          select: {
            id: true,
            tableId: true,
            customerName: true,
            sessionKind: true,
            status: true,
            openedAt: true,
            table: {
              select: {
                displayName: true,
                displayNumber: true,
                location: { select: { name: true } },
              },
            },
            primaryWaiter: {
              select: {
                employeeDisplayName: true,
                user: { select: { displayName: true } },
              },
            },
            orders: {
              select: {
                items: {
                  select: {
                    id: true,
                    itemNameSnapshot: true,
                    quantity: true,
                    state: true,
                    cancelledAt: true,
                    unitPriceSnapshot: true,
                    modifiers: { select: { priceDeltaSnapshot: true } },
                    menuItem: {
                      select: { imageFile: { select: { path: true } } },
                    },
                  },
                  orderBy: { createdAt: 'asc' },
                },
              },
              orderBy: { createdAt: 'asc' },
            },
            bill: {
              select: {
                id: true,
                billNumber: true,
                status: true,
                subtotalAmount: true,
                cancelledAmount: true,
                totalAmount: true,
                amountPaid: true,
                generatedAt: true,
              },
            },
          },
          orderBy: [{ openedAt: 'desc' }, { id: 'asc' }],
        });
        return { stats, sessions };
      },
      { isolationLevel: 'RepeatableRead' },
    );

    const data = sessions.map((session) => {
      const allItems = session.orders.flatMap((o) => o.items);
      let orderTotalDec = new Prisma.Decimal(0);
      let activeItemCount = 0;
      let cancelledItemCount = 0;

      const items = allItems.map((item) => {
        const cancelled = Boolean(
          item.cancelledAt || item.state === 'CANCELLED',
        );
        const totalDec = lineTotal(item);
        if (cancelled) {
          cancelledItemCount += item.quantity;
        } else {
          activeItemCount += item.quantity;
          orderTotalDec = orderTotalDec.plus(totalDec);
        }
        return {
          id: item.id,
          name: item.itemNameSnapshot,
          quantity: item.quantity,
          unitPrice: Number(
            new Prisma.Decimal(item.unitPriceSnapshot).toFixed(2),
          ),
          lineTotal: Number(totalDec.toFixed(2)),
          state: item.state,
          cancelled,
          imageUrl: item.menuItem?.imageFile?.path ?? null,
        };
      });

      const orderTotal = Number(orderTotalDec.toFixed(2));
      const bill = session.bill
        ? {
            id: session.bill.id,
            billNumber: session.bill.billNumber,
            status: session.bill.status,
            subtotalAmount: Number(
              new Prisma.Decimal(session.bill.subtotalAmount).toFixed(2),
            ),
            cancelledAmount: Number(
              new Prisma.Decimal(session.bill.cancelledAmount).toFixed(2),
            ),
            totalAmount: Number(
              new Prisma.Decimal(session.bill.totalAmount).toFixed(2),
            ),
            amountPaid: Number(
              new Prisma.Decimal(session.bill.amountPaid).toFixed(2),
            ),
            generatedAt: session.bill.generatedAt.toISOString(),
          }
        : null;

      const difference = bill
        ? Number((orderTotal - bill.totalAmount).toFixed(2))
        : 0;
      const crossCheckStatus: 'NO_BILL' | 'MATCHED' | 'MISMATCH' = !bill
        ? 'NO_BILL'
        : Math.abs(difference) < 0.01
          ? 'MATCHED'
          : 'MISMATCH';

      return {
        tableSessionId: session.id,
        tableId: session.tableId,
        tableDisplayName:
          session.table?.displayNumber ??
          session.table?.displayName ??
          session.customerName ??
          'Table',
        locationName: session.table?.location?.name ?? 'Main Floor',
        sessionKind: session.sessionKind,
        status: session.status,
        openedAt: session.openedAt.toISOString(),
        waiterName:
          session.primaryWaiter?.employeeDisplayName ??
          session.primaryWaiter?.user?.displayName ??
          'Server',
        activeItemCount,
        cancelledItemCount,
        orderTotal,
        bill,
        difference,
        crossCheckStatus,
        items,
      };
    });

    const total = stats.total;
    return {
      summary: {
        openTablesCount: stats.open,
        totalOrdersValue: Number(stats.value),
        mismatchCount: stats.mismatch,
        unbilledCount: stats.unbilled,
      },
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async createCounterSale(
    userId: string,
    dto: CounterSaleDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    const context = await this.requireCashierOnShift(userId);
    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId! },
    });
    if (branch?.serviceMode !== 'BAKERY') {
      throw new ForbiddenException('Counter sale is only for bakery branches.');
    }
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(
      context,
      'bill.counter_sale',
      key,
      dto,
    );
    if (existing) return existing as unknown as BillDto;

    const table = await this.prisma.diningTable.findFirst({
      where: { branchId: context.branchId!, status: { not: 'RETIRED' } },
      orderBy: { sortOrder: 'asc' },
    });
    if (!table) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'COUNTER_TABLE_MISSING',
        errors: { table: 'COUNTER_TABLE_MISSING' },
      });
    }

    const menuItemIds = [...new Set(dto.items.map((line) => line.menuItemId))];
    const menuItems = await this.prisma.menuItem.findMany({
      where: {
        id: { in: menuItemIds },
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        menu: {
          tenantId: context.tenantId!,
          status: 'ACTIVE',
          branchId: context.branchId!,
        },
        station: { status: 'ACTIVE', branchId: context.branchId! },
      },
      include: { station: true },
    });
    if (menuItems.length !== menuItemIds.length) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { items: 'MENU_ITEM_NOT_FOUND' },
      });
    }
    const menuById = new Map(menuItems.map((item) => [item.id, item]));
    for (const line of dto.items) {
      const item = menuById.get(line.menuItemId);
      if (!item?.station || item.station.status !== 'ACTIVE') {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { items: 'MENU_ITEM_STATION_MISSING' },
        });
      }
    }
    const businessDate = businessDateUtc();
    const now = new Date();

    const created = await this.prisma.$transaction(async (tx) => {
      await lockSeat(tx, {
        branchId: context.branchId!,
        businessDate,
        tableSessionId: table.id,
      });
      // One open session per table is enforced in DB. Bakery reuses the same
      // Counter table for every sale, so close any leftover open session first.
      await tx.tableSession.updateMany({
        where: {
          tableId: table.id,
          closedAt: null,
          status: { not: 'CLOSED' },
        },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId,
          version: { increment: 1 },
        },
      });

      const session = await tx.tableSession.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          tableId: table.id,
          businessDate,
          primaryWaiterMembershipId: context.staffMembershipId!,
          primaryWaiterShiftSessionId: context.shiftSessionId!,
          sessionKind: 'COUNTER',
          status: 'OPEN',
          openedAt: now,
        },
      });

      const order = await tx.order.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate,
          tableSessionId: session.id,
          createdByWaiterMembershipId: context.staffMembershipId!,
          waiterShiftSessionId: context.shiftSessionId!,
          status: 'CONFIRMED',
          confirmedAt: now,
          items: {
            create: dto.items.map((line) => {
              const item = menuById.get(line.menuItemId)!;
              return {
                tenantId: context.tenantId!,
                branchId: context.branchId!,
                businessDate,
                tableSessionId: session.id,
                menuItemId: item.id,
                itemNameSnapshot: item.name,
                unitPriceSnapshot: item.currentPrice,
                currencyCode: item.currencyCode,
                quantity: line.quantity,
                originalPreparationStationId: item.station.id,
                currentPreparationStationId: item.station.id,
                stationNameSnapshot: item.station.name,
                expectedPrepMinutesSnapshot: item.expectedPrepMinutes,
                state: 'SERVED',
                confirmedAt: now,
                servedAt: now,
              };
            }),
          },
        },
        include: { items: { include: { modifiers: true } } },
      });

      for (const item of order.items) {
        await this.inventory.depleteForOrderItem(
          tx,
          {
            id: item.id,
            tenantId: item.tenantId,
            branchId: item.branchId,
            menuItemId: item.menuItemId,
            quantity: item.quantity,
          },
          context.staffMembershipId,
        );
      }

      const prefix = (branch.displayCode || branch.name || 'BILL')
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 8)
        .toUpperCase();
      const day = localYmd(businessDate);
      const sequence = await tx.bill.count({
        where: { branchId: context.branchId!, businessDate },
      });
      const billNumber = `${prefix}-${day}-${String(sequence + 1).padStart(4, '0')}`;

      let subtotal = new Prisma.Decimal(0);
      const lineData = order.items.map((item, sortOrder) => {
        const total = lineTotal(item);
        subtotal = subtotal.plus(total);
        return {
          tenantId: context.tenantId!,
          orderItemId: item.id,
          itemNameSnapshot: item.itemNameSnapshot,
          quantity: item.quantity,
          unitPriceSnapshot: item.unitPriceSnapshot,
          modifierTotalSnapshot: 0,
          lineTotal: total,
          currencyCode: item.currencyCode,
          chargeStatus: 'CHARGED',
          sortOrder,
        };
      });

      const bill = await tx.bill.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate,
          tableSessionId: session.id,
          billNumber,
          status: 'GENERATED',
          currencyCode: 'ETB',
          subtotalAmount: subtotal,
          cancelledAmount: 0,
          totalAmount: subtotal,
          amountPaid: 0,
          generatedByMembershipId: context.staffMembershipId!,
          generatedAt: now,
          lines: { create: lineData },
        },
        include: {
          lines: { orderBy: { sortOrder: 'asc' } },
          tenant: {
            include: {
              entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
            },
          },
          branch: true,
          generatedBy: { include: { user: true } },
        },
      });

      const payload = toBillDto(bill);
      await this.storeIdempotent(
        tx,
        context,
        'bill.counter_sale',
        key,
        dto,
        payload,
        bill.id,
      );
      return payload;
    });

    return created;
  }

  async generateBill(
    userId: string,
    billRequestId: string,
    dto: ExpectedSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'generate',
      'Bill',
      'Only cashier or manager can generate bills.',
    );
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(context, GENERATE_COMMAND, key, {
      billRequestId,
      ...dto,
    });
    if (existing) return existing as unknown as BillDto;

    const request = await this.prisma.billRequest.findFirst({
      where: { id: billRequestId, branchId: context.branchId! },
      include: {
        tableSession: {
          include: {
            bill: true,
            table: { include: { location: true } },
            orders: {
              include: {
                items: {
                  include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
                  orderBy: { confirmedAt: 'asc' },
                },
              },
              orderBy: { confirmedAt: 'asc' },
            },
          },
        },
        roomSession: {
          include: {
            bill: true,
            hotelRoom: true,
            orders: {
              include: {
                items: {
                  include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
                  orderBy: { confirmedAt: 'asc' },
                },
              },
              orderBy: { confirmedAt: 'asc' },
            },
          },
        },
        outsideOrder: {
          include: {
            bills: { take: 1 },
            orders: {
              include: {
                items: {
                  include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
                  orderBy: { confirmedAt: 'asc' },
                },
              },
              orderBy: { confirmedAt: 'asc' },
            },
          },
        },
      },
    });
    if (!request) throw new NotFoundException('Bill request not found.');
    const tableSession = request.tableSession;
    const roomSession = request.roomSession;
    const outsideOrder = request.outsideOrder;
    if (!tableSession && !roomSession && !outsideOrder) {
      throw new NotFoundException('Bill request seating missing.');
    }
    if (context.roleCode === 'DISPATCHER') {
      const branchSettings = await this.prisma.branchSettings.findUnique({
        where: { branchId: context.branchId! },
        select: { dispatcherCanGenerateBill: true },
      });
      if (!branchSettings?.dispatcherCanGenerateBill) {
        throw new ForbiddenException(
          'Dispatcher bill generation is not enabled for this branch.',
        );
      }
      const ownsOutside =
        outsideOrder &&
        outsideOrder.source === 'DISPATCHER' &&
        outsideOrder.createdByMembershipId === context.staffMembershipId;
      if (!ownsOutside) {
        throw new ForbiddenException(
          'Dispatchers can only generate bills for their call pickup orders.',
        );
      }
    }
    if (request.status !== 'PENDING') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_REQUEST_NOT_PENDING',
        errors: { status: request.status },
      });
    }
    if (
      tableSession?.bill ||
      roomSession?.bill ||
      (outsideOrder?.bills?.length ?? 0) > 0
    ) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_ALREADY_EXISTS',
        errors: { bill: 'BILL_ALREADY_EXISTS' },
      });
    }
    if (tableSession) {
      if (tableSession.version !== dto.expectedTableSessionVersion) {
        this.staleVersion(tableSession.version);
      }
    } else if (roomSession) {
      if (roomSession.version !== dto.expectedRoomSessionVersion) {
        this.staleVersion(roomSession.version);
      }
    } else if (outsideOrder) {
      if (outsideOrder.version !== dto.expectedOutsideOrderVersion) {
        this.staleVersion(outsideOrder.version);
      }
    }

    const seatingOrders = (tableSession ?? roomSession ?? outsideOrder)!.orders;
    const businessDate = (tableSession ?? roomSession ?? outsideOrder)!.businessDate;

    await this.assertNoPendingOrderApprovals(context, seatingOrders);

    const items = seatingOrders.flatMap((order) =>
      order.items.filter((item) =>
        CHARGEABLE_ITEM(item.state, item.cancelledAt),
      ),
    );
    if (items.length === 0) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_GENERATION_BLOCKED',
        errors: { items: 'BILL_GENERATION_BLOCKED' },
      });
    }

    const billNumber = await this.nextBillNumber(
      context.branchId!,
      businessDate,
    );

    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      await checkGeneration(tx, items);
      const { subtotal, lineData } = this.buildBillLineData(
        context.tenantId!,
        items,
      );

      const bill = await tx.bill.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate,
          tableSessionId: request.tableSessionId,
          roomSessionId: request.roomSessionId,
          outsideOrderId: request.outsideOrderId,
          billNumber,
          status: 'GENERATED',
          currencyCode: 'ETB',
          subtotalAmount: subtotal,
          cancelledAmount: 0,
          totalAmount: subtotal,
          amountPaid: 0,
          generatedByMembershipId: context.staffMembershipId!,
          generatedAt: now,
          lines: { create: lineData },
        },
        include: {
          lines: { orderBy: { sortOrder: 'asc' } },
          tenant: {
            include: {
              entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
            },
          },
          branch: true,
          generatedBy: { include: { user: true } },
        },
      });

      await tx.billRequest.update({
        where: { id: request.id },
        data: { status: 'FULFILLED', fulfilledAt: now },
      });
      if (request.tableSessionId) {
        await tx.tableSession.update({
          where: { id: request.tableSessionId },
          data: {
            status: 'BILL_READY',
            version: { increment: 1 },
          },
        });
      } else if (request.roomSessionId) {
        await tx.roomSession.update({
          where: { id: request.roomSessionId },
          data: {
            status: 'BILL_READY',
            version: { increment: 1 },
          },
        });
      } else if (request.outsideOrderId) {
        await tx.outsideOrder.update({
          where: { id: request.outsideOrderId },
          data: {
            status: 'BILL_READY',
            version: { increment: 1 },
          },
        });
      }

      const seating = tableSession?.table;
      const seatingVip = Boolean(seating?.isVip || seating?.location?.isVip);
      const payload = toBillDto(bill, seatingVip);
      await this.storeIdempotent(
        tx,
        context,
        GENERATE_COMMAND,
        key,
        { billRequestId, ...dto },
        payload,
        bill.id,
      );
      return payload;
    });

    return result;
  }

  /**
   * One-tap waiter bill generation for branches with `waiterCanGenerateBill` enabled.
   * Reuses or creates a BillRequest and produces the Bill in one transaction.
   */
  async generateTableBillForWaiter(
    userId: string,
    tableSessionId: string,
    dto: ExpectedTableSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    const context = await this.requireWaiterOnShift(userId);
    const branchSettings = await this.prisma.branchSettings.findUnique({
      where: { branchId: context.branchId! },
      select: { waiterCanGenerateBill: true },
    });
    if (!branchSettings?.waiterCanGenerateBill) {
      throw new ForbiddenException(
        'Waiter bill generation is not enabled for this branch.',
      );
    }

    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(
      context,
      WAITER_GENERATE_COMMAND,
      key,
      { tableSessionId, ...dto },
    );
    if (existing) return existing as unknown as BillDto;

    const session = await this.prisma.tableSession.findFirst({
      where: { id: tableSessionId, branchId: context.branchId! },
      include: {
        table: { include: { location: true } },
        bill: true,
        billRequests: {
          where: { status: 'PENDING' },
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
        orders: {
          include: {
            items: {
              include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
              orderBy: { confirmedAt: 'asc' },
            },
          },
          orderBy: { confirmedAt: 'asc' },
        },
      },
    });
    if (!session) throw new NotFoundException('Table session not found.');

    this.assertPrimaryWaiter(context, session);
    if (session.version !== dto.expectedTableSessionVersion) {
      this.staleVersion(session.version);
    }
    if (session.bill) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_ALREADY_EXISTS',
        errors: { bill: 'BILL_ALREADY_EXISTS' },
      });
    }
    if (
      !REQUESTABLE.includes(session.status) &&
      session.status !== 'BILL_REQUESTED'
    ) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SESSION_NOT_BILLABLE',
        errors: { status: session.status },
      });
    }

    await this.assertNoPendingOrderApprovals(context, session.orders);

    const items = session.orders.flatMap((order) =>
      order.items.filter((item) =>
        CHARGEABLE_ITEM(item.state, item.cancelledAt),
      ),
    );
    if (items.length === 0) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_GENERATION_BLOCKED',
        errors: { items: 'BILL_GENERATION_BLOCKED' },
      });
    }

    const billNumber = await this.nextBillNumber(
      context.branchId!,
      session.businessDate,
    );
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      let billRequestId = session.billRequests[0]?.id;
      if (!billRequestId) {
        const createdRequest = await tx.billRequest.create({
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
        billRequestId = createdRequest.id;
      }

      await checkGeneration(tx, items);
      const { subtotal, lineData } = this.buildBillLineData(
        context.tenantId!,
        items,
      );

      const bill = await tx.bill.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: session.businessDate,
          tableSessionId: session.id,
          billNumber,
          status: 'GENERATED',
          currencyCode: 'ETB',
          subtotalAmount: subtotal,
          cancelledAmount: 0,
          totalAmount: subtotal,
          amountPaid: 0,
          generatedByMembershipId: context.staffMembershipId!,
          generatedAt: now,
          lines: { create: lineData },
        },
        include: {
          lines: { orderBy: { sortOrder: 'asc' } },
          tenant: {
            include: {
              entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
            },
          },
          branch: true,
          generatedBy: { include: { user: true } },
        },
      });

      await tx.billRequest.update({
        where: { id: billRequestId },
        data: { status: 'FULFILLED', fulfilledAt: now },
      });

      await tx.tableSession.update({
        where: { id: session.id },
        data: {
          status: 'BILL_READY',
          billRequestedAt: session.billRequestedAt ?? now,
          version: { increment: 1 },
        },
      });

      const seatingVip = Boolean(
        session.table?.isVip || session.table?.location?.isVip,
      );
      const payload = toBillDto(bill, seatingVip);
      await this.storeIdempotent(
        tx,
        context,
        WAITER_GENERATE_COMMAND,
        key,
        { tableSessionId, ...dto },
        payload,
        bill.id,
      );
      return payload;
    });
  }

  /**
   * One-tap waiter bill generation for outside orders when
   * `waiterCanGenerateBill` is enabled (same branch setting as dine-in).
   */
  async generateOutsideOrderBillForWaiter(
    userId: string,
    outsideOrderId: string,
    dto: ExpectedOutsideOrderVersionDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    const context = await this.requireWaiterOnShift(userId, true);
    if (context.roleCode === 'DISPATCHER') {
      throw new ForbiddenException(
        'Dispatchers generate bills from the call pickup board.',
      );
    }
    const branchSettings = await this.prisma.branchSettings.findUnique({
      where: { branchId: context.branchId! },
      select: { waiterCanGenerateBill: true },
    });
    if (!branchSettings?.waiterCanGenerateBill) {
      throw new ForbiddenException(
        'Waiter bill generation is not enabled for this branch.',
      );
    }

    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(
      context,
      WAITER_GENERATE_OUTSIDE_COMMAND,
      key,
      { outsideOrderId, ...dto },
    );
    if (existing) return existing as unknown as BillDto;

    const order = await this.prisma.outsideOrder.findFirst({
      where: { id: outsideOrderId, branchId: context.branchId! },
      include: {
        bills: { take: 1 },
        billRequests: {
          where: { status: 'PENDING' },
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
        orders: {
          include: {
            items: {
              include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
              orderBy: { confirmedAt: 'asc' },
            },
          },
          orderBy: { confirmedAt: 'asc' },
        },
      },
    });
    if (!order) throw new NotFoundException('Outside order not found.');

    this.assertPrimaryWaiter(context, {
      primaryWaiterMembershipId: order.createdByMembershipId,
    });
    if (order.version !== dto.expectedOutsideOrderVersion) {
      this.staleVersion(order.version);
    }
    if (order.bills.length > 0) {
      throw new ConflictException({
        status: 409,
        code: 'BILL_ALREADY_EXISTS',
        errors: { bill: 'BILL_ALREADY_EXISTS' },
      });
    }
    if (
      !REQUESTABLE.includes(order.status) &&
      order.status !== 'BILL_REQUESTED'
    ) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SESSION_NOT_BILLABLE',
        errors: { status: order.status },
      });
    }

    await this.assertNoPendingOrderApprovals(context, order.orders);

    const items = order.orders.flatMap((o) =>
      o.items.filter((item) => CHARGEABLE_ITEM(item.state, item.cancelledAt)),
    );
    if (items.length === 0) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_GENERATION_BLOCKED',
        errors: { items: 'BILL_GENERATION_BLOCKED' },
      });
    }

    const billNumber = await this.nextBillNumber(
      context.branchId!,
      order.businessDate,
    );
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      let billRequestId = order.billRequests[0]?.id;
      if (!billRequestId) {
        const createdRequest = await tx.billRequest.create({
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
        billRequestId = createdRequest.id;
      }

      await checkGeneration(tx, items);
      const { subtotal, lineData } = this.buildBillLineData(
        context.tenantId!,
        items,
      );

      const bill = await tx.bill.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: order.businessDate,
          outsideOrderId: order.id,
          billNumber,
          status: 'GENERATED',
          currencyCode: 'ETB',
          subtotalAmount: subtotal,
          cancelledAmount: 0,
          totalAmount: subtotal,
          amountPaid: 0,
          generatedByMembershipId: context.staffMembershipId!,
          generatedAt: now,
          lines: { create: lineData },
        },
        include: {
          lines: { orderBy: { sortOrder: 'asc' } },
          tenant: {
            include: {
              entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
            },
          },
          branch: true,
          generatedBy: { include: { user: true } },
        },
      });

      await tx.billRequest.update({
        where: { id: billRequestId },
        data: { status: 'FULFILLED', fulfilledAt: now },
      });

      await tx.outsideOrder.update({
        where: { id: order.id },
        data: {
          status: 'BILL_READY',
          version: { increment: 1 },
        },
      });

      const payload = toBillDto(bill, false);
      await this.storeIdempotent(
        tx,
        context,
        WAITER_GENERATE_OUTSIDE_COMMAND,
        key,
        { outsideOrderId, ...dto },
        payload,
        bill.id,
      );
      return payload;
    });
  }

  private async assertNoPendingOrderApprovals(
    context: AuthContextDto,
    seatingOrders: Array<{
      items: Array<{
        quantity: number;
        itemNameSnapshot: string;
        state: string;
        cancelledAt: Date | null;
      }>;
    }>,
  ) {
    const pendingApprovalItems = seatingOrders.flatMap((order) =>
      order.items.filter(
        (item) =>
          !item.cancelledAt &&
          (item.state === 'CANCELLATION_REQUESTED' ||
            item.state === 'CHANGE_REQUESTED'),
      ),
    );
    if (pendingApprovalItems.length === 0) return;

    const isManagerOrOwner =
      context.roleCode === 'OWNER_ADMIN' || context.roleCode === 'MANAGER';
    let cashierSettingEnabled = false;
    if (!isManagerOrOwner && context.roleCode === 'CASHIER') {
      const entRow = await this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId: context.tenantId!,
          entitlementKey: 'CASHIER_DECIDE_BILL_CANCELLATIONS_BY_BRANCH',
        },
        orderBy: { createdAt: 'desc' },
      });
      const entMap =
        (entRow?.valueJson as Record<string, boolean> | null) ?? {};
      cashierSettingEnabled = Boolean(entMap[context.branchId!]);
    }
    const canDecide =
      isManagerOrOwner ||
      (context.roleCode === 'CASHIER' && cashierSettingEnabled);

    const itemNames = pendingApprovalItems
      .map((i) => `${i.quantity}× ${i.itemNameSnapshot}`)
      .join(', ');

    throw new ConflictException({
      status: 409,
      code: 'PENDING_ORDER_APPROVALS',
      message: canDecide
        ? `Pending cancellation/change request(s) for ${itemNames}. Approve or reject them in Approvals first.`
        : `Cannot generate bill while cancellation/change approval is pending for: ${itemNames}. Manager must Approve or Reject first.`,
      canDecide,
      itemNames,
      errors: {
        items: 'PENDING_ORDER_APPROVALS',
      },
    });
  }

  private async nextBillNumber(branchId: string, businessDate: Date) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
    });
    const prefix = (branch?.displayCode || branch?.name || 'BILL')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 8)
      .toUpperCase();
    const day = localYmd(businessDate);
    const sequence = await this.prisma.bill.count({
      where: {
        branchId,
        businessDate,
      },
    });
    return `${prefix}-${day}-${String(sequence + 1).padStart(4, '0')}`;
  }

  private buildBillLineData(
    tenantId: string,
    items: Array<{
      id: string;
      itemNameSnapshot: string;
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal;
      currencyCode: string;
      modifiers: Array<{ priceDeltaSnapshot: Prisma.Decimal }>;
    }>,
  ) {
    let subtotal = new Prisma.Decimal(0);
    const lineData = items.map((item, sortOrder) => {
      const total = lineTotal(item);
      subtotal = subtotal.plus(total);
      const modifierTotal = item.modifiers.reduce(
        (sum, entry) => sum.plus(entry.priceDeltaSnapshot),
        new Prisma.Decimal(0),
      );
      return {
        tenantId,
        orderItemId: item.id,
        itemNameSnapshot: item.itemNameSnapshot,
        quantity: item.quantity,
        unitPriceSnapshot: item.unitPriceSnapshot,
        modifierTotalSnapshot: modifierTotal,
        lineTotal: total,
        currencyCode: item.currencyCode,
        chargeStatus: 'CHARGED',
        sortOrder,
      };
    });
    return { subtotal, lineData };
  }

  /**
   * Ensure a payable Bill exists for a station direct counter OutsideOrder
   * (BAR_COUNTER) when direct station billing/collection is enabled.
   */
  async ensureDirectStationBill(
    userId: string,
    stationId: string,
    outsideOrderId: string,
  ): Promise<BillDto> {
    const context = await this.requireBranch(userId);
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        message: 'You must clock in to an active shift before collecting payment.',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }
    if (
      context.roleCode === 'STATION_OPERATOR' &&
      context.stationId !== stationId
    ) {
      throw new ForbiddenException('This is not your station.');
    }

    const order = await this.prisma.outsideOrder.findFirst({
      where: {
        id: outsideOrderId,
        branchId: context.branchId!,
        stationId,
      },
      include: {
        station: { select: { id: true, directOrderEnabled: true } },
        orders: {
          include: {
            items: {
              include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
              orderBy: { confirmedAt: 'asc' },
            },
          },
          orderBy: { confirmedAt: 'asc' },
        },
        bills: {
          take: 1,
          include: {
            lines: { orderBy: { sortOrder: 'asc' } },
            tenant: {
              include: {
                entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
              },
            },
            branch: true,
            generatedBy: { include: { user: true } },
          },
        },
        billRequests: {
          where: { status: 'PENDING' },
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!order || !order.station) {
      throw new NotFoundException('Station direct order not found.');
    }
    if (!order.station.directOrderEnabled) {
      throw new ForbiddenException({
        status: 403,
        code: 'STATION_DIRECT_ORDER_DISABLED',
        message: 'Direct counter ordering is not enabled for this station.',
      });
    }
    if (
      context.roleCode === 'STATION_OPERATOR' &&
      order.createdByMembershipId !== context.staffMembershipId
    ) {
      throw new ForbiddenException(
        'This order is assigned to a waiter. The waiter handles billing and payment.',
      );
    }

    if (order.bills[0]) {
      return toBillDto(order.bills[0], false);
    }
    if (order.status === 'CLOSED' || order.status === 'PAID') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SESSION_CLOSED',
        errors: { status: order.status },
      });
    }

    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      order.businessDate,
    );

    const items = order.orders.flatMap((o) =>
      o.items.filter((item) => CHARGEABLE_ITEM(item.state, item.cancelledAt)),
    );
    if (items.length === 0) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_GENERATION_BLOCKED',
        errors: { items: 'BILL_GENERATION_BLOCKED' },
      });
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId! },
    });
    const prefix = (branch?.displayCode || branch?.name || 'BILL')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 8)
      .toUpperCase();
    const day = localYmd(order.businessDate);
    const sequence = await this.prisma.bill.count({
      where: {
        branchId: context.branchId!,
        businessDate: order.businessDate,
      },
    });
    const billNumber = `${prefix}-${day}-${String(sequence + 1).padStart(4, '0')}`;
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      await checkGeneration(tx, items);
      const { subtotal, lineData } = this.buildBillLineData(
        context.tenantId!,
        items,
      );

      const bill = await tx.bill.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: order.businessDate,
          outsideOrderId: order.id,
          billNumber,
          status: 'GENERATED',
          currencyCode: 'ETB',
          subtotalAmount: subtotal,
          cancelledAmount: 0,
          totalAmount: subtotal,
          amountPaid: 0,
          generatedByMembershipId: context.staffMembershipId!,
          generatedAt: now,
          lines: { create: lineData },
        },
        include: {
          lines: { orderBy: { sortOrder: 'asc' } },
          tenant: {
            include: {
              entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
            },
          },
          branch: true,
          generatedBy: { include: { user: true } },
        },
      });

      if (order.billRequests[0]) {
        await tx.billRequest.update({
          where: { id: order.billRequests[0].id },
          data: { status: 'FULFILLED', fulfilledAt: now },
        });
      }

      await tx.outsideOrder.update({
        where: { id: order.id },
        data: {
          status: 'BILL_READY',
          version: { increment: 1 },
        },
      });

      return toBillDto(bill, false);
    });
  }

  async getSessionBill(
    userId: string,
    tableSessionId: string,
  ): Promise<SessionBillResponseDto> {
    const context = await this.requireBranch(userId);
    const session = await this.prisma.tableSession.findFirst({
      where: { id: tableSessionId, branchId: context.branchId! },
      include: {
        bill: {
          include: {
            lines: { orderBy: { sortOrder: 'asc' } },
            tenant: {
              include: {
                entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
              },
            },
            branch: true,
            generatedBy: { include: { user: true } },
          },
        },
        billRequests: {
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
        table: { include: { location: true } },
      },
    });
    if (!session) throw new NotFoundException('Table session not found.');

    const payments = session.bill
      ? await this.prisma.payment.findMany({
          where: { billId: session.bill.id },
          orderBy: { initiatedAt: 'asc' },
        })
      : [];

    const latestRequest = session.billRequests[0] ?? null;
    const seatingVip = Boolean(
      session.table.isVip || session.table.location?.isVip,
    );
    return {
      bill: session.bill ? toBillDto(session.bill, seatingVip) : null,
      billRequest: latestRequest
        ? {
            billRequestId: latestRequest.id,
            status: latestRequest.status,
            requestedAt: latestRequest.requestedAt,
          }
        : null,
      tableSession: {
        tableSessionId: session.id,
        status: session.status,
        version: session.version,
      },
      payments: payments.map(toPaymentDto),
    };
  }

  async getRoomSessionBill(
    userId: string,
    roomSessionId: string,
  ): Promise<SessionBillResponseDto> {
    const context = await this.requireBranch(userId);
    const session = await this.prisma.roomSession.findFirst({
      where: { id: roomSessionId, branchId: context.branchId! },
      include: {
        bill: { include: { lines: { orderBy: { sortOrder: 'asc' } } } },
        billRequests: {
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!session) throw new NotFoundException('Room session not found.');

    const payments = session.bill
      ? await this.prisma.payment.findMany({
          where: { billId: session.bill.id },
          orderBy: { initiatedAt: 'asc' },
        })
      : [];

    const latestRequest = session.billRequests[0] ?? null;
    return {
      bill: session.bill ? toBillDto(session.bill) : null,
      billRequest: latestRequest
        ? {
            billRequestId: latestRequest.id,
            status: latestRequest.status,
            requestedAt: latestRequest.requestedAt,
          }
        : null,
      roomSession: {
        roomSessionId: session.id,
        status: session.status,
        version: session.version,
      },
      payments: payments.map(toPaymentDto),
    };
  }

  async getOutsideOrderBill(
    userId: string,
    outsideOrderId: string,
  ): Promise<SessionBillResponseDto> {
    const context = await this.requireBranch(userId);
    const order = await this.prisma.outsideOrder.findFirst({
      where: { id: outsideOrderId, branchId: context.branchId! },
      include: {
        bills: {
          take: 1,
          include: { lines: { orderBy: { sortOrder: 'asc' } } },
        },
        billRequests: {
          orderBy: { requestedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!order) throw new NotFoundException('Outside order not found.');

    const bill = order.bills[0] ?? null;
    const payments = bill
      ? await this.prisma.payment.findMany({
          where: { billId: bill.id },
          orderBy: { initiatedAt: 'asc' },
        })
      : [];

    const latestRequest = order.billRequests[0] ?? null;
    return {
      bill: bill ? toBillDto(bill) : null,
      billRequest: latestRequest
        ? {
            billRequestId: latestRequest.id,
            status: latestRequest.status,
            requestedAt: latestRequest.requestedAt,
          }
        : null,
      outsideOrder: {
        outsideOrderId: order.id,
        status: order.status,
        version: order.version,
      },
      payments: payments.map(toPaymentDto),
    };
  }

  async getBill(userId: string, billId: string): Promise<BillDto> {
    const context = await this.requireBranch(userId);
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        lines: { orderBy: { sortOrder: 'asc' } },
        tenant: {
          include: {
            entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
          },
        },
        branch: true,
        generatedBy: { include: { user: true } },
        tableSession: {
          include: { table: { include: { location: true } } },
        },
        roomSession: { include: { hotelRoom: true } },
      },
    });
    if (!bill) throw new NotFoundException('Bill not found.');
    const seating = bill.tableSession?.table;
    const seatingVip = Boolean(seating?.isVip || seating?.location?.isVip);
    return toBillDto(bill, seatingVip);
  }

  /** Guest-facing receipt for QR scan — no auth, safe fields only. */
  async getPublicReceipt(billId: string): Promise<PublicReceiptDto> {
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId },
      include: {
        tenant: {
          include: {
            entitlements: {
              where: { entitlementKey: 'TENANT_PROFILE' },
            },
          },
        },
        branch: true,
        lines: {
          where: { chargeStatus: { not: 'CANCELLED_NO_CHARGE' } },
          orderBy: { sortOrder: 'asc' },
        },
        payments: {
          orderBy: { initiatedAt: 'asc' },
        },
        tableSession: {
          include: { table: { include: { location: true } } },
        },
        roomSession: { include: { hotelRoom: true } },
      },
    });
    if (!bill) throw new NotFoundException('Receipt not found.');

    const seating = bill.tableSession?.table;
    const room = bill.roomSession?.hotelRoom;
    return {
      billId: bill.id,
      billNumber: bill.billNumber,
      status: bill.status,
      currencyCode: bill.currencyCode,
      restaurantName: bill.tenant.displayName,
      address:
        ((bill.tenant as any).entitlements?.[0]?.valueJson as any)?.address ??
        null,
      phone:
        ((bill.tenant as any).entitlements?.[0]?.valueJson as any)
          ?.contactPhone ?? null,
      branchName: bill.branch.name,
      tableName:
        seating?.displayName ?? (room ? `Room ${room.roomNumber}` : null),
      isVip: Boolean(seating?.isVip || seating?.location?.isVip),
      subtotal: money(bill.subtotalAmount),
      total: money(bill.totalAmount),
      amountPaid: money(bill.amountPaid),
      generatedAt: bill.generatedAt,
      paidAt: bill.paidAt,
      lines: bill.lines.map((line) => ({
        itemName: line.itemNameSnapshot,
        quantity: line.quantity,
        unitPrice: money(line.unitPriceSnapshot),
        lineTotal: money(line.lineTotal),
      })),
      payments: bill.payments.map((payment) => ({
        method: payment.method,
        amount: money(payment.amount),
        channel: payment.transferChannel,
        status: payment.status,
      })),
    };
  }

  async sendBillToWaiter(
    userId: string,
    billId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.requireBranch(userId);

    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        tableSession: {
          include: {
            table: true,
            primaryWaiter: true,
          },
        },
        roomSession: {
          include: {
            hotelRoom: true,
            primaryWaiter: true,
          },
        },
        outsideOrder: {
          include: {
            createdBy: true,
          },
        },
      },
    });

    if (!bill) {
      throw new NotFoundException('Bill not found.');
    }

    const waiterId =
      bill.tableSession?.primaryWaiterMembershipId ??
      bill.roomSession?.primaryWaiterMembershipId ??
      bill.outsideOrder?.createdByMembershipId ??
      null;
    if (!waiterId) {
      throw new UnprocessableEntityException(
        'No waiter assigned to this seating.',
      );
    }

    const seatingLabel =
      bill.tableSession?.table.displayName ??
      (bill.roomSession
        ? `Room ${bill.roomSession.hotelRoom.roomNumber}`
        : bill.outsideOrder
          ? `Outside · ${bill.outsideOrder.destinationName}`
          : 'Seating');
    const created = await this.prisma.notification.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        recipientStaffMembershipId: waiterId,
        type: 'BILL_READY',
        severity: 'URGENT',
        title: `Bill Ready · ${seatingLabel}`,
        body: `Bill #${bill.billNumber} for ${money(bill.totalAmount)} ETB is ready at the cashier. Please deliver to guest.`,
        payloadJson: {
          billId: bill.id,
          billNumber: bill.billNumber,
          tableSessionId: bill.tableSessionId,
          roomSessionId: bill.roomSessionId,
          outsideOrderId: bill.outsideOrderId,
          total: money(bill.totalAmount),
        },
      },
    });

    await this.opsNotify.notify({
      type: OpsEventType.BILL_READY,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'URGENT',
      title: `Bill Ready · ${seatingLabel}`,
      body: `Bill #${bill.billNumber} for ${money(bill.totalAmount)} ETB is ready at the cashier.`,
      recipientMembershipId: waiterId,
      notificationId: created.id,
      relatedEntityType: 'Bill',
      relatedEntityId: bill.id,
      payload: {
        billId: bill.id,
        billNumber: bill.billNumber,
        tableSessionId: bill.tableSessionId,
        roomSessionId: bill.roomSessionId,
        outsideOrderId: bill.outsideOrderId,
        total: money(bill.totalAmount),
      },
    });

    const waiterName =
      bill.tableSession?.primaryWaiter?.employeeDisplayName ??
      bill.roomSession?.primaryWaiter?.employeeDisplayName ??
      bill.outsideOrder?.createdBy?.employeeDisplayName ??
      'waiter';
    return {
      success: true,
      message: `Bill notification sent to ${waiterName}.`,
    };
  }

  async closeRoomSession(userId: string, roomSessionId: string) {
    const context = await this.requireBranch(userId);
    const session = await this.prisma.roomSession.findFirst({
      where: { id: roomSessionId, branchId: context.branchId! },
      include: {
        hotelRoom: true,
        bill: true,
        orderItems: {
          where: { cancelledAt: null, state: { not: 'CANCELLED' } },
          select: { id: true, state: true },
        },
      },
    });
    if (!session) throw new NotFoundException('Room session not found.');

    const allowedRole = [
      'OWNER_ADMIN',
      'MANAGER',
      'CASHIER',
      'RECEPTIONIST',
    ].includes(context.roleCode ?? '');
    const isOwnerWaiter =
      session.primaryWaiterMembershipId === context.staffMembershipId;
    if (!allowedRole && !isOwnerWaiter) {
      throw new ForbiddenException(
        'Only the assigned waiter, cashier, reception, or manager can close this room session.',
      );
    }

    if (session.status === 'CLOSED' || session.closedAt) {
      return {
        data: {
          roomSessionId: session.id,
          status: session.status,
          version: session.version,
          roomNumber: session.hotelRoom.roomNumber,
        },
      };
    }

    const isPaid =
      session.status === 'PAID' ||
      session.bill?.status === 'PAID' ||
      session.bill?.status === 'CLOSED';
    const isEmptyOpen =
      session.status === 'OPEN' && session.orderItems.length === 0;

    if (!isPaid && !isEmptyOpen) {
      throw new UnprocessableEntityException(
        'Collect payment or post the bill to the room folio before closing this room session.',
      );
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const closed = await tx.roomSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId ?? null,
          closeReason: isEmptyOpen ? 'EMPTY_SESSION_CLOSED' : 'PAID_AND_CLOSED',
          version: { increment: 1 },
        },
      });
      if (session.bill && session.bill.status === 'PAID') {
        await tx.bill.update({
          where: { id: session.bill.id },
          data: {
            status: 'CLOSED',
            closedAt: now,
            closedByMembershipId: context.staffMembershipId ?? null,
            version: { increment: 1 },
          },
        });
      }
      return closed;
    });

    return {
      data: {
        roomSessionId: updated.id,
        status: updated.status,
        version: updated.version,
        roomNumber: session.hotelRoom.roomNumber,
      },
    };
  }

  async postBillToRoomFolio(userId: string, billId: string) {
    const context = await this.requireBranch(userId);
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        lines: { orderBy: { sortOrder: 'asc' } },
        roomFolioCharge: true,
        payments: {
          where: {
            method: 'TRANSFER',
            status: { in: ['VERIFICATION_PENDING', 'PENDING', 'SUBMITTED'] },
          },
          select: { id: true },
        },
        roomSession: {
          include: {
            hotelRoom: true,
            roomStay: true,
          },
        },
      },
    });
    if (!bill) throw new NotFoundException('Bill not found.');
    if (!bill.roomSessionId || !bill.roomSession) {
      throw new UnprocessableEntityException(
        'Only room service bills can be charged to a hotel room folio.',
      );
    }

    const allowedRole = [
      'OWNER_ADMIN',
      'MANAGER',
      'CASHIER',
      'RECEPTIONIST',
    ].includes(context.roleCode ?? '');
    const isOwnerWaiter =
      bill.roomSession.primaryWaiterMembershipId === context.staffMembershipId;
    if (!allowedRole && !isOwnerWaiter) {
      throw new ForbiddenException(
        'Not permitted to post this room bill to the guest folio.',
      );
    }

    if (bill.roomFolioCharge && !bill.roomFolioCharge.voidedAt) {
      throw new ConflictException(
        'This bill is already posted to the room folio.',
      );
    }
    if (bill.roomSession.roomStay.status !== 'IN_HOUSE') {
      throw new UnprocessableEntityException(
        'Guest stay is not currently in house.',
      );
    }
    if (bill.payments.length > 0) {
      throw new ConflictException(
        'Resolve pending bank transfer verification before posting to room folio.',
      );
    }

    const remaining = bill.totalAmount.minus(bill.amountPaid);
    if (remaining.lte(0)) {
      throw new UnprocessableEntityException(
        'This bill is already fully paid. Close the room session instead.',
      );
    }

    const summaryItems = bill.lines
      .slice(0, 3)
      .map((l) => `${l.quantity}× ${l.itemNameSnapshot}`)
      .join(', ');
    const more = bill.lines.length > 3 ? ` +${bill.lines.length - 3} more` : '';
    const description = `Room service · Bill ${bill.billNumber}${summaryItems ? ` (${summaryItems}${more})` : ''}`.slice(
      0,
      240,
    );
    const now = new Date();
    const autoServeStates = [
      'CONFIRMED',
      'QUEUED',
      'ACKNOWLEDGED',
      'IN_PREPARATION',
      'READY',
      'DELAYED',
    ];

    const result = await this.prisma.$transaction(async (tx) => {
      await checkPayment(tx, bill.id, bill.version);
      const charge = bill.roomFolioCharge
        ? await tx.roomFolioCharge.update({
            where: { id: bill.roomFolioCharge.id },
            data: {
              roomStayId: bill.roomSession!.roomStayId,
              description,
              quantity: 1,
              unitAmount: remaining,
              totalAmount: remaining,
              voidedAt: null,
              voidReason: null,
              createdByMembershipId: context.staffMembershipId ?? null,
            },
          })
        : await tx.roomFolioCharge.create({
            data: {
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              roomStayId: bill.roomSession!.roomStayId,
              chargeType: 'ROOM_SERVICE',
              description,
              quantity: 1,
              unitAmount: remaining,
              totalAmount: remaining,
              billId: bill.id,
              businessDate: bill.businessDate,
              createdByMembershipId: context.staffMembershipId ?? null,
            },
          });

      await tx.orderItem.updateMany({
        where: {
          roomSessionId: bill.roomSessionId!,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });

      await tx.billRequest.updateMany({
        where: { roomSessionId: bill.roomSessionId!, status: 'PENDING' },
        data: { status: 'FULFILLED', fulfilledAt: now },
      });

      await tx.bill.update({
        where: { id: bill.id },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId ?? null,
          version: { increment: 1 },
        },
      });

      const closedSession = await tx.roomSession.update({
        where: { id: bill.roomSessionId! },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId ?? null,
          closeReason: 'POSTED_TO_ROOM_FOLIO',
          version: { increment: 1 },
        },
      });

      return { charge, closedSession };
    });

    return {
      data: {
        chargeId: result.charge.id,
        billId: bill.id,
        billNumber: bill.billNumber,
        roomStayId: bill.roomSession.roomStayId,
        roomNumber: bill.roomSession.hotelRoom.roomNumber,
        amountPosted: money(remaining),
        roomSessionStatus: result.closedSession.status,
      },
    };
  }

  async postRoomSessionToFolio(userId: string, roomSessionId: string) {
    const context = await this.requireBranch(userId);
    const session = await this.prisma.roomSession.findFirst({
      where: { id: roomSessionId, branchId: context.branchId! },
      include: {
        hotelRoom: true,
        roomStay: true,
        bill: true,
        orders: {
          include: {
            items: { include: { modifiers: true } },
          },
        },
      },
    });
    if (!session) throw new NotFoundException('Room session not found.');

    if (session.bill) {
      return this.postBillToRoomFolio(userId, session.bill.id);
    }

    const allowedRole = [
      'OWNER_ADMIN',
      'MANAGER',
      'CASHIER',
      'RECEPTIONIST',
    ].includes(context.roleCode ?? '');
    const isOwnerWaiter =
      session.primaryWaiterMembershipId === context.staffMembershipId;
    if (!allowedRole && !isOwnerWaiter) {
      throw new ForbiddenException(
        'Not permitted to charge this room session to the guest folio.',
      );
    }
    if (session.status === 'CLOSED' || session.closedAt) {
      throw new UnprocessableEntityException('Room session is already closed.');
    }
    if (session.roomStay.status !== 'IN_HOUSE') {
      throw new UnprocessableEntityException(
        'Guest stay is not currently in house.',
      );
    }

    const allItems = session.orders.flatMap((o) => o.items);
    if (
      allItems.some((i) =>
        ['CANCELLATION_REQUESTED', 'CHANGE_REQUESTED'].includes(i.state),
      )
    ) {
      throw new ConflictException(
        'Resolve pending cancellation or change requests before posting to room folio.',
      );
    }

    const chargeable = allItems.filter((item) =>
      CHARGEABLE_ITEM(item.state, item.cancelledAt),
    );
    if (chargeable.length === 0) {
      throw new UnprocessableEntityException(
        'No chargeable items on this room session.',
      );
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId! },
    });
    const prefix = (branch?.displayCode || branch?.name || 'BILL')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 8)
      .toUpperCase();
    const day = localYmd(session.businessDate);
    const now = new Date();
    const autoServeStates = [
      'CONFIRMED',
      'QUEUED',
      'ACKNOWLEDGED',
      'IN_PREPARATION',
      'READY',
      'DELAYED',
    ];

    const created = await this.prisma.$transaction(async (tx) => {
      const sequence = await tx.bill.count({
        where: {
          branchId: context.branchId!,
          businessDate: session.businessDate,
        },
      });
      const billNumber = `${prefix}-${day}-${String(sequence + 1).padStart(4, '0')}`;
      await checkGeneration(tx, chargeable);
      const { subtotal, lineData } = this.buildBillLineData(
        context.tenantId!,
        chargeable,
      );

      const bill = await tx.bill.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: session.businessDate,
          roomSessionId: session.id,
          billNumber,
          status: 'CLOSED',
          currencyCode: 'ETB',
          subtotalAmount: subtotal,
          cancelledAmount: 0,
          totalAmount: subtotal,
          amountPaid: 0,
          generatedByMembershipId: context.staffMembershipId!,
          generatedAt: now,
          closedAt: now,
          closedByMembershipId: context.staffMembershipId!,
          lines: { create: lineData },
        },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });

      const summaryItems = bill.lines
        .slice(0, 3)
        .map((l) => `${l.quantity}× ${l.itemNameSnapshot}`)
        .join(', ');
      const more =
        bill.lines.length > 3 ? ` +${bill.lines.length - 3} more` : '';
      const description = `Room service · Bill ${bill.billNumber}${summaryItems ? ` (${summaryItems}${more})` : ''}`.slice(
        0,
        240,
      );

      const charge = await tx.roomFolioCharge.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          roomStayId: session.roomStayId,
          chargeType: 'ROOM_SERVICE',
          description,
          quantity: 1,
          unitAmount: subtotal,
          totalAmount: subtotal,
          billId: bill.id,
          businessDate: session.businessDate,
          createdByMembershipId: context.staffMembershipId ?? null,
        },
      });

      await tx.orderItem.updateMany({
        where: {
          roomSessionId: session.id,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });

      await tx.billRequest.updateMany({
        where: { roomSessionId: session.id, status: 'PENDING' },
        data: { status: 'FULFILLED', fulfilledAt: now },
      });

      const closedSession = await tx.roomSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId ?? null,
          closeReason: 'POSTED_TO_ROOM_FOLIO',
          version: { increment: 1 },
        },
      });

      return { bill, charge, closedSession };
    });

    return {
      data: {
        chargeId: created.charge.id,
        billId: created.bill.id,
        billNumber: created.bill.billNumber,
        roomStayId: session.roomStayId,
        roomNumber: session.hotelRoom.roomNumber,
        amountPosted: money(created.bill.totalAmount),
        roomSessionStatus: created.closedSession.status,
      },
    };
  }

  async payCash(
    userId: string,
    billId: string,
    dto: CashPaymentDto,
    idempotencyKey?: string,
  ): Promise<CashPaymentResponseDto> {
    const context = await this.requireCollectorOnShift(userId);
    // Cashiers receive waiter cash drops; they do not Collect Cash on bills.
    if (context.roleCode === 'CASHIER') {
      throw new ForbiddenException({
        status: 403,
        code: 'CASHIER_CASH_COLLECT_DISABLED',
        message:
          'Cashiers cannot collect cash on bills. Waiters collect cash and drop it to the cashier.',
        errors: { role: 'CASHIER_CASH_COLLECT_DISABLED' },
      });
    }
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(context, CASH_COMMAND, key, {
      billId,
      ...dto,
    });
    if (existing) return existing as unknown as CashPaymentResponseDto;

    const bill = await this.loadPayableBill(context, billId);
    this.assertCollectorForBill(context, bill);
    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      bill.businessDate,
    );
    const due = new Prisma.Decimal(bill.totalAmount).minus(bill.amountPaid);
    const amount = new Prisma.Decimal(dto.amount).toDecimalPlaces(2);
    const tendered = new Prisma.Decimal(dto.cashTendered).toDecimalPlaces(2);
    if (due.lte(0) || amount.lte(0) || amount.gt(due)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'PAYMENT_AMOUNT_INVALID',
        errors: { amount: money(due) },
      });
    }
    if (tendered.lt(amount)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CASH_TENDERED_INSUFFICIENT',
        errors: { cashTendered: 'CASH_TENDERED_INSUFFICIENT' },
      });
    }
    const change = tendered.minus(amount);
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const applied = await this.applyPartialBillPayment(
        tx,
        bill,
        dto.expectedBillVersion,
        amount,
        now,
      );

      const payment = await tx.payment.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: bill.businessDate,
          billId: bill.id,
          method: 'CASH',
          status: 'SETTLED',
          currencyCode: bill.currencyCode,
          amount,
          collectorMembershipId: context.staffMembershipId!,
          collectorShiftSessionId: context.shiftSessionId!,
          cashTenderedAmount: tendered,
          cashChangeAmount: change,
          collectedAt: now,
          settledAt: now,
        },
      });
      const updatedBill = applied.updatedBill;
      const seating = applied.fullyPaid
        ? await this.markSeatingPaid(tx, bill, context, now, {
            closeCounter: bill.tableSession?.sessionKind === 'COUNTER',
          })
        : await this.loadSeatingSnapshot(tx, bill);
      const payload: CashPaymentResponseDto = {
        payment: toPaymentDto(payment),
        change: money(change),
        remainingAmount: money(applied.remaining),
        bill: {
          billId: updatedBill.id,
          status: updatedBill.status,
          amountPaid: money(updatedBill.amountPaid),
          version: updatedBill.version,
        },
        ...(bill.roomSessionId
          ? {
              roomSession: {
                status: seating.status,
                version: seating.version,
              },
            }
          : bill.outsideOrderId
            ? {
                outsideOrder: {
                  status: seating.status,
                  version: seating.version,
                },
              }
            : {
                tableSession: {
                  status: seating.status,
                  version: seating.version,
                },
              }),
      };
      await this.storeIdempotent(
        tx,
        context,
        CASH_COMMAND,
        key,
        { billId, ...dto },
        payload,
        payment.id,
      );
      return payload;
    });

    await this.opsNotify.notifyCashiers({
      type: OpsEventType.PAYMENT_SETTLED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: 'Payment settled',
      body: `Cash payment of ETB ${result.payment.amount} settled.`,
      relatedEntityType: 'Payment',
      relatedEntityId: result.payment.paymentId,
    }).catch(() => {});

    return result;
  }

  async payTransfer(
    userId: string,
    billId: string,
    dto: TransferPaymentDto,
    idempotencyKey?: string,
  ): Promise<TransferPaymentResponseDto> {
    const context = await this.requireCollectorOnShift(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(context, TRANSFER_COMMAND, key, {
      billId,
      ...dto,
    });
    if (existing) return existing as unknown as TransferPaymentResponseDto;

    const bill = await this.loadPayableBill(context, billId);
    this.assertCollectorForBill(context, bill);
    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      bill.businessDate,
    );
    const file = await this.prisma.file.findUnique({
      where: { id: dto.fileId },
    });
    if (!file) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'RECEIPT_FILE_MISSING',
        errors: { fileId: 'RECEIPT_FILE_MISSING' },
      });
    }

    const due = new Prisma.Decimal(bill.totalAmount).minus(bill.amountPaid);
    const claimed = new Prisma.Decimal(dto.amount).toDecimalPlaces(2);
    if (due.lte(0) || claimed.lte(0) || claimed.gt(due)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'PAYMENT_AMOUNT_INVALID',
        errors: { amount: money(due) },
      });
    }

    // Waiter-entered portion is what we settle; Verify.ET must cover that portion.
    let settleAmount = claimed;
    let tipAmount: Prisma.Decimal | null = null;
    let verifiedAmountLabel: string | undefined;
    let verifiedAt: Date | null = null;
    let verifiedTimestamp: string | null = null;
    let verifiedBank: string | null = null;
    let resolvedRef = (dto.reference?.trim() || '').toUpperCase();

    const reference = dto.reference?.trim();
    if (this.verifyEt.isEnabled()) {
      const bank = resolveVerifyBank(dto);
      if (!reference && bank === 'cbebirr' && !dto.phoneNumber?.trim()) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'VERIFY_PHONE_REQUIRED',
          errors: { phoneNumber: 'VERIFY_PHONE_REQUIRED' },
        });
      }
      if (!reference && bank === 'boa' && !dto.accountSuffix?.trim()) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'VERIFY_SUFFIX_REQUIRED',
          errors: { accountSuffix: 'VERIFY_SUFFIX_REQUIRED' },
        });
      }

      let verified: Awaited<
        ReturnType<BankVerifyService['verifyPayment']>
      > | null = null;
      if (
        (dto.allowUnverifiedFallback || dto.bankProvider === 'other') &&
        dto.fileId
      ) {
        verified = null;
      } else
        try {
          verified = await this.verifyEt.verifyPayment({
            bank,
            hintChannel: dto.transferChannel,
            reference,
            accountSuffix: dto.accountSuffix,
            phoneNumber: dto.phoneNumber,
            idempotencyKey: `transfer:${bill.id}:${key}`,
            image: await loadReceiptImage(file.path),
          });
        } catch (err: any) {
          const isUnreachable =
            err instanceof ServiceUnavailableException ||
            err?.getStatus?.() === 503 ||
            err?.response?.code === 'VERIFIER_UNREACHABLE';
          if (isUnreachable && dto.allowUnverifiedFallback && dto.fileId) {
            verified = null;
          } else {
            throw err;
          }
        }

      if (verified && !verified.verified) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'TRANSFER_NOT_VERIFIED',
          message: verified.message || 'Bank could not verify this transfer.',
          errors: { reference: 'TRANSFER_NOT_VERIFIED' },
          verifyRequestId: verified.requestId,
          verifyStatus: verified.status,
        });
      }

      if (verified) {
        // 1. Guard against Replayed / Previously Confirmed Receipts
        if (
          verified.confirmationHistory?.confirmedBefore === true ||
          verified.confirmationHistory?.isFirstConfirmation === false
        ) {
          throw new ConflictException({
            status: 409,
            code: 'TRANSFER_ALREADY_USED',
            message:
              'This bank transaction has already been confirmed and processed previously. Reusing receipts or past transfers is not permitted.',
            errors: { reference: 'TRANSFER_ALREADY_USED' },
            verifyRequestId: verified.requestId,
          });
        }

        // Past Payment / Age Recency Guard (max 2 hours / 120 minutes)
        if (verified.timestamp) {
          const transferTime = new Date(verified.timestamp).getTime();
          if (!Number.isNaN(transferTime)) {
            const nowMs = Date.now();
            const ageMs = nowMs - transferTime;
            const MAX_AGE_MS = 2 * 60 * 60 * 1000;
            const CLOCK_DRIFT_MS = 10 * 60 * 1000;

            if (transferTime > nowMs + CLOCK_DRIFT_MS) {
              throw new UnprocessableEntityException({
                status: 422,
                code: 'TRANSFER_INVALID_TIMESTAMP',
                message:
                  'Bank transfer timestamp is in the future. Please check bank receipt details.',
                errors: { reference: 'TRANSFER_INVALID_TIMESTAMP' },
              });
            }

            if (ageMs > MAX_AGE_MS) {
              const minutesAgo = Math.floor(ageMs / 60000);
              const hoursAgo = (ageMs / 3600000).toFixed(1);
              throw new UnprocessableEntityException({
                status: 422,
                code: 'TRANSFER_TOO_OLD',
                message: `This bank transfer was completed ${minutesAgo > 120 ? `${hoursAgo} hours` : `${minutesAgo} minutes`} ago (${new Date(transferTime).toLocaleString()}). Only fresh transfers made for this dining visit can be accepted.`,
                errors: { reference: 'TRANSFER_TOO_OLD' },
                transferTimestamp: verified.timestamp,
                ageMinutes: minutesAgo,
              });
            }

            // Check against seating openedAt if available:
            const openedAt =
              bill.tableSession?.openedAt ??
              bill.roomSession?.openedAt ??
              bill.outsideOrder?.openedAt ??
              null;
            if (openedAt) {
              const sessionOpenedMs = new Date(openedAt).getTime();
              if (transferTime < sessionOpenedMs - 30 * 60 * 1000) {
                throw new UnprocessableEntityException({
                  status: 422,
                  code: 'TRANSFER_PREDATES_SESSION',
                  message: `This transfer occurred at ${new Date(transferTime).toLocaleTimeString()}, before this visit began at ${new Date(sessionOpenedMs).toLocaleTimeString()}. Past receipts cannot be applied to this bill.`,
                  errors: { reference: 'TRANSFER_PREDATES_SESSION' },
                  transferTimestamp: verified.timestamp,
                  sessionOpenedAt: openedAt.toISOString(),
                });
              }
            }
          }
        }

        if (verified.amount == null || !Number.isFinite(verified.amount)) {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'TRANSFER_AMOUNT_UNKNOWN',
            message:
              'Bank verified the transfer but did not return an amount. Type a clearer reference or try again.',
            errors: { amount: 'TRANSFER_AMOUNT_UNKNOWN' },
            verifyRequestId: verified.requestId,
          });
        }

        const verifiedAmount = new Prisma.Decimal(
          verified.amount,
        ).toDecimalPlaces(2);
        verifiedAmountLabel = money(verifiedAmount);
        verifiedAt = new Date();
        verifiedTimestamp = verified.timestamp ?? null;
        verifiedBank = verified.bank ?? null;
        if (verified.reference) {
          resolvedRef = verified.reference.trim().toUpperCase();
        }

        if (verifiedAmount.lt(claimed)) {
          const shortfall = claimed.minus(verifiedAmount);
          throw new UnprocessableEntityException({
            status: 422,
            code: 'TRANSFER_UNDER_DUE',
            message: `Verified ${money(verifiedAmount)} ETB for this scan, but waiter entered ${money(claimed)} ETB. Short by ${money(shortfall)} ETB. Bill still has ${money(due)} ETB remaining.`,
            errors: { amount: 'TRANSFER_UNDER_DUE' },
            verifiedAmount: money(verifiedAmount),
            claimedAmount: money(claimed),
            dueAmount: money(due),
            remainingAmount: money(shortfall),
            billRemainingAmount: money(due),
            verifyRequestId: verified.requestId,
          });
        }

        settleAmount = claimed;
        if (verifiedAmount.gt(claimed)) {
          tipAmount = verifiedAmount.minus(claimed);
        }
      }
    }

    const resolvedBankKey =
      normalizeBankKey(verifiedBank) ??
      normalizeBankKey(dto.bankProvider) ??
      (dto.transferChannel === 'TELEBIRR' ? 'telebirr' : 'other');
    await this.paymentBanks.assertBankEnabledForBranch(
      context.tenantId!,
      context.branchId!,
      resolvedBankKey,
    );

    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      // Idempotent retries returned above. A new command must not spend the
      // same proof twice, even on two partial payments by different cashiers.
      const proofKey = context.tenantId + ':receipt:' + dto.fileId;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${proofKey}, 3))`;
      if (
        await tx.transferReceipt.findFirst({
          where: {
            tenantId: context.tenantId!,
            fileId: dto.fileId,
            payment: { status: { in: ['SETTLED', 'VERIFIED'] } },
          },
        })
      )
        financialConflict('TRANSFER_ALREADY_USED');
      if (resolvedRef && resolvedRef !== 'PHOTO_ONLY') {
        const referenceKey = context.tenantId + ':reference:' + resolvedRef;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${referenceKey}, 3))`;
        if (
          await tx.idempotencyCommand.findFirst({
            where: {
              tenantId: context.tenantId!,
              commandType: 'bank_transfer_reference',
              idempotencyKey: resolvedRef,
            },
          })
        )
          financialConflict('TRANSFER_ALREADY_USED');
      }
      const applied = await this.applyPartialBillPayment(
        tx,
        bill,
        dto.expectedBillVersion,
        settleAmount,
        now,
      );

      const payment = await tx.payment.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: bill.businessDate,
          billId: bill.id,
          method: 'TRANSFER',
          transferChannel: dto.transferChannel,
          bankProvider: resolvedBankKey,
          status: 'SETTLED',
          currencyCode: bill.currencyCode,
          amount: settleAmount,
          collectorMembershipId: context.staffMembershipId!,
          collectorShiftSessionId: context.shiftSessionId!,
          collectedAt: now,
          verifiedAt,
          settledAt: now,
          receipt: {
            create: {
              tenantId: context.tenantId!,
              fileId: dto.fileId,
              capturedByMembershipId: context.staffMembershipId!,
              capturedAt: now,
            },
          },
        },
      });
      const updatedBill = applied.updatedBill;
      const seating = applied.fullyPaid
        ? await this.markSeatingPaid(tx, bill, context, now)
        : await this.loadSeatingSnapshot(tx, bill);
      const payload: TransferPaymentResponseDto = {
        payment: toPaymentDto(payment),
        tipAmount: tipAmount ? money(tipAmount) : undefined,
        verifiedAmount: verifiedAmountLabel,
        remainingAmount: money(applied.remaining),
        bill: {
          billId: updatedBill.id,
          status: updatedBill.status,
          amountPaid: money(updatedBill.amountPaid),
          version: updatedBill.version,
        },
        ...(bill.roomSessionId
          ? {
              roomSession: {
                status: seating.status,
                version: seating.version,
              },
            }
          : bill.outsideOrderId
            ? {
                outsideOrder: {
                  status: seating.status,
                  version: seating.version,
                },
              }
            : {
                tableSession: {
                  status: seating.status,
                  version: seating.version,
                },
              }),
      };
      await this.storeIdempotent(
        tx,
        context,
        TRANSFER_COMMAND,
        key,
        { billId, ...dto },
        payload,
        payment.id,
      );

      if (resolvedRef && resolvedRef !== 'PHOTO_ONLY') {
        await tx.idempotencyCommand.upsert({
          where: {
            tenantId_actorUserId_commandType_idempotencyKey: {
              tenantId: context.tenantId!,
              actorUserId: context.userId,
              commandType: 'bank_transfer_reference',
              idempotencyKey: resolvedRef,
            },
          },
          create: {
            tenantId: context.tenantId!,
            actorUserId: context.userId,
            actorStaffMembershipId: context.staffMembershipId,
            commandType: 'bank_transfer_reference',
            idempotencyKey: resolvedRef,
            requestHash: this.requestHash({
              reference: resolvedRef,
              billId: bill.id,
            }),
            status: 'SUCCEEDED',
            resourceType: 'Payment',
            resourceId: bill.id,
            responseStatusCode: 200,
            responseBodyJson: {
              billId: bill.id,
              paymentId: payment.id,
              reference: resolvedRef,
              amount: settleAmount.toString(),
              bank: verifiedBank ?? dto.bankProvider ?? null,
              timestamp: verifiedTimestamp,
            },
            completedAt: now,
          },
          update: {
            completedAt: now,
          },
        });
      }

      await tx.auditEvent.create({
        data: {
          tenantId: context.tenantId,
          branchId: context.branchId,
          actorUserId: String(context.userId),
          actorStaffMembershipId: context.staffMembershipId,
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityType: 'PAYMENT',
          entityId: payment.id,
          metadataJson: {
            reference: resolvedRef,
            bank: verifiedBank ?? dto.bankProvider ?? null,
            amount: settleAmount.toString(),
            verifiedAmount:
              resolvedRef === 'PHOTO_ONLY'
                ? null
                : (verifiedAmountLabel ?? settleAmount.toString()),
            tipAmount: tipAmount ? money(tipAmount) : '0.00',
            billId: bill.id,
            timestamp: verifiedTimestamp,
            verifiedAt: verifiedAt?.toISOString() ?? null,
          },
        },
      });

      return payload;
    });

    await this.opsNotify.notifyCashiers({
      type: OpsEventType.PAYMENT_SETTLED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: 'Payment settled',
      body: `Transfer payment of ETB ${result.payment.amount} settled.`,
      relatedEntityType: 'Payment',
      relatedEntityId: result.payment.paymentId,
    }).catch(() => {});

    return result;
  }

  async paymentStats(userId: string, from: string, to: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'Payment',
      'Payment statistics are for cashiers.',
    );
    const valid = /^\d{4}-\d{2}-\d{2}$/;
    if (
      !valid.test(from) ||
      !valid.test(to) ||
      !Number.isFinite(Date.parse(from) + Date.parse(to)) ||
      from > to ||
      Date.parse(to) - Date.parse(from) > 31 * 86400000
    )
      throw new BadRequestException('Invalid payment statistics range');
    return this.prisma.$queryRaw(paymentBuckets(context.branchId!, from, to));
  }

  async listPayments(
    userId: string,
    range?: PaymentRange,
    options?: { scope?: 'branch' | 'mine' },
  ): Promise<{
    data: Array<
      PaymentDto & {
        businessDate: string;
        billId: string;
        billNumber: string;
        tableSessionId: string | null;
        tableDisplayName: string;
        seatingKind: 'table' | 'room' | 'outside' | 'unknown';
        waiterName: string;
        sessionStatus: string;
        tableClosed: boolean;
        hasTransferReceipt: boolean;
        receiptImagePath: string | null;
        bankProvider: string | null;
        verifiedAmount: string | null;
        extraGap: string;
      }
    >;
    totalCollected: string;
    totalCash: string;
    totalTransfer: string;
    totalExtraGap: string;
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    };
  }> {
    const context = await this.requireBranch(userId);
    const scope = options?.scope === 'mine' ? 'mine' : 'branch';
    if (scope === 'mine') {
      const canCollect = this.casl.can(context, 'collect', 'Payment');
      const canOperateStation = this.casl.can(context, 'operate', 'Station');
      if (!canCollect && !canOperateStation) {
        throw new ForbiddenException(
          'Only collectors can view their own payments.',
        );
      }
      if (!context.staffMembershipId) {
        throw new ForbiddenException('Active staff membership required.');
      }
    } else {
      this.casl.assertCan(
        context,
        'read',
        'Payment',
        'Payment log is for cashiers.',
      );
    }
    const limit = Math.min(
      200,
      Math.max(1, Math.floor(Number(range?.limit) || 25)),
    );
    const requested = Math.max(1, Math.floor(Number(range?.page) || 1));
    const { stats, payments } = await this.prisma.$transaction(
      async (tx) => {
        const [stats] = await tx.$queryRaw<
          Array<{
            ids: string[];
            total: number;
            collected: string;
            cash: string;
            transfer: string;
            gap: string;
          }>
        >(
          paymentPage(
            context.branchId!,
            range || {},
            limit,
            requested,
            scope === 'mine' ? context.staffMembershipId! : undefined,
          ),
        );
        const rows = await tx.payment.findMany({
          where: { branchId: context.branchId!, id: { in: stats.ids } },
          select: {
            id: true,
            businessDate: true,
            method: true,
            status: true,
            amount: true,
            currencyCode: true,
            transferChannel: true,
            bankProvider: true,
            collectorMembershipId: true,
            collectedAt: true,
            verifiedAt: true,
            settledAt: true,
            billId: true,
            collector: { select: { employeeDisplayName: true } },
            receipt: { select: { file: { select: { path: true } } } },
            bill: {
              select: {
                billNumber: true,
                tableSessionId: true,
                tableSession: {
                  select: {
                    status: true,
                    closedAt: true,
                    table: {
                      select: { displayNumber: true, displayName: true },
                    },
                  },
                },
                roomSession: {
                  select: {
                    status: true,
                    closedAt: true,
                    hotelRoom: { select: { roomNumber: true } },
                  },
                },
                outsideOrder: {
                  select: {
                    status: true,
                    closedAt: true,
                    destinationName: true,
                    customerName: true,
                  },
                },
              },
            },
          },
        });
        const byId = new Map(rows.map((row) => [row.id, row]));
        return { stats, payments: stats.ids.map((id) => byId.get(id)!) };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const total = stats.total;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requested, totalPages);
    const allTransferIds = payments
      .filter((p) => p.method !== 'CASH')
      .map((p) => p.id);
    const gapByPaymentId = new Map<
      string,
      { bank: string | null; verifiedAmount: string | null; extraGap: string }
    >();

    if (allTransferIds.length > 0) {
      const events = await this.prisma.auditEvent.findMany({
        where: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          entityType: 'PAYMENT',
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityId: { in: allTransferIds },
        },
        select: { entityId: true, metadataJson: true },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      });
      for (const ev of events) {
        if (!ev.entityId) continue;
        const meta = ev.metadataJson as Record<string, unknown> | null;
        const bank =
          typeof meta?.bank === 'string' && meta.bank.trim()
            ? meta.bank.trim().toLowerCase()
            : null;
        const verifiedAmount =
          typeof meta?.verifiedAmount === 'string'
            ? meta.verifiedAmount
            : typeof meta?.verifiedAmount === 'number'
              ? meta.verifiedAmount.toFixed(2)
              : null;
        const tipNum = Number(meta?.tipAmount ?? 0);
        const validGap = Number.isFinite(tipNum) && tipNum > 0 ? tipNum : 0;

        gapByPaymentId.set(ev.entityId, {
          bank,
          verifiedAmount,
          extraGap: validGap.toFixed(2),
        });
      }
    }

    return {
      data: payments.map((payment) => {
        const seating = this.paymentSeatingLabel(payment.bill);
        const receiptPath = payment.receipt?.file?.path ?? null;
        const gapInfo = gapByPaymentId.get(payment.id);
        return {
          ...toPaymentDto(payment),
          businessDate: payment.businessDate.toISOString().slice(0, 10),
          billId: payment.billId,
          billNumber: payment.bill.billNumber,
          tableSessionId: payment.bill.tableSessionId,
          tableDisplayName: seating.displayName,
          seatingKind: seating.kind,
          waiterName: payment.collector.employeeDisplayName,
          sessionStatus: seating.sessionStatus,
          tableClosed: seating.closed,
          hasTransferReceipt: Boolean(receiptPath),
          receiptImagePath: receiptPath,
          bankProvider: gapInfo?.bank ?? payment.bankProvider,
          verifiedAmount: gapInfo?.verifiedAmount ?? null,
          extraGap: gapInfo?.extraGap ?? '0.00',
        };
      }),
      totalCollected: Number(stats.collected).toFixed(2),
      totalCash: Number(stats.cash).toFixed(2),
      totalTransfer: Number(stats.transfer).toFixed(2),
      totalExtraGap: Number(stats.gap).toFixed(2),
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async listMyPayments(
    userId: string,
    range?: { from?: string; to?: string; page?: number; limit?: number },
  ) {
    return this.listPayments(userId, range, { scope: 'mine' });
  }

  async setPaymentVerifiedAmount(
    userId: string,
    paymentId: string,
    verifiedAmountRaw: number,
  ) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'Payment',
      'Only cashiers or managers can record verified receipt amounts.',
    );

    if (!Number.isFinite(verifiedAmountRaw) || verifiedAmountRaw <= 0) {
      throw new UnprocessableEntityException({
        status: 422,
        message: 'Enter a valid receipt amount.',
        errors: { verifiedAmount: 'INVALID_AMOUNT' },
      });
    }

    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId, branchId: context.branchId! },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found.');
    }
    if (payment.method === 'CASH') {
      throw new UnprocessableEntityException({
        status: 422,
        message: 'Receipt amount only applies to transfer payments.',
      });
    }

    const billPortion = Number(payment.amount);
    if (verifiedAmountRaw + 0.001 < billPortion) {
      throw new UnprocessableEntityException({
        status: 422,
        message: `Receipt amount cannot be less than the bill amount (ETB ${billPortion.toFixed(2)}).`,
      });
    }

    const verifiedAmount = new Prisma.Decimal(verifiedAmountRaw.toFixed(2));
    const tipAmount = verifiedAmount.minus(new Prisma.Decimal(billPortion.toFixed(2)));

    const existingAudit = await this.prisma.auditEvent.findFirst({
      where: {
        branchId: context.branchId!,
        entityType: 'PAYMENT',
        action: 'TRANSFER_PAYMENT_VERIFIED',
        entityId: payment.id,
      },
    });

    if (existingAudit) {
      const prevMeta =
        (existingAudit.metadataJson as Record<string, unknown> | null) ?? {};
      await this.prisma.auditEvent.update({
        where: { id: existingAudit.id },
        data: {
          metadataJson: {
            ...prevMeta,
            verifiedAmount: verifiedAmount.toFixed(2),
            tipAmount: tipAmount.toFixed(2),
            manuallyEnteredBy: String(context.userId),
          },
        },
      });
    } else {
      await this.prisma.auditEvent.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          actorUserId: String(context.userId),
          actorStaffMembershipId: context.staffMembershipId,
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityType: 'PAYMENT',
          entityId: payment.id,
          metadataJson: {
            reference: 'PHOTO_ONLY',
            amount: billPortion.toFixed(2),
            verifiedAmount: verifiedAmount.toFixed(2),
            tipAmount: tipAmount.toFixed(2),
            billId: payment.billId,
            manuallyEnteredBy: String(context.userId),
          },
        },
      });
    }

    return {
      data: {
        paymentId: payment.id,
        verifiedAmount: verifiedAmount.toFixed(2),
        extraGap: tipAmount.toFixed(2),
      },
    };
  }

  async getPaymentDetail(userId: string, paymentId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'Payment',
      'Payment detail is for cashiers.',
    );

    const payment = await this.prisma.payment.findFirst({
      where: {
        id: paymentId,
        branchId: context.branchId!,
        status: 'SETTLED',
      },
      include: {
        collector: true,
        receipt: { include: { file: true } },
        bill: {
          include: {
            lines: { orderBy: { sortOrder: 'asc' } },
            tableSession: { include: { table: true } },
            roomSession: { include: { hotelRoom: true } },
            outsideOrder: true,
          },
        },
      },
    });
    if (!payment) throw new NotFoundException('Payment not found.');

    const seating = this.paymentSeatingLabel(payment.bill);
    const receiptPath = payment.receipt?.file?.path ?? null;
    const transferAudit =
      payment.method !== 'CASH'
        ? await this.prisma.auditEvent.findFirst({
            where: {
              branchId: context.branchId!,
              entityType: 'PAYMENT',
              action: 'TRANSFER_PAYMENT_VERIFIED',
              entityId: payment.id,
            },
            select: { metadataJson: true },
          })
        : null;
    const auditBankRaw = (
      transferAudit?.metadataJson as Record<string, unknown> | null
    )?.bank;
    const bankProvider =
      typeof auditBankRaw === 'string' && auditBankRaw.trim()
        ? auditBankRaw.trim().toLowerCase()
        : null;

    return {
      payment: {
        ...toPaymentDto(payment),
        billId: payment.billId,
        billNumber: payment.bill.billNumber,
        tableSessionId: payment.bill.tableSessionId,
        tableDisplayName: seating.displayName,
        seatingKind: seating.kind,
        waiterName: payment.collector.employeeDisplayName,
        sessionStatus: seating.sessionStatus,
        tableClosed: seating.closed,
        hasTransferReceipt: Boolean(receiptPath),
        receiptImagePath: receiptPath,
        receiptCapturedAt: payment.receipt?.capturedAt ?? null,
        bankProvider,
      },
      bill: toBillDto(payment.bill),
    };
  }

  private paymentSeatingLabel(bill: {
    tableSession?: {
      status: string;
      closedAt: Date | null;
      table?: {
        displayNumber: string | null;
        displayName: string;
      } | null;
    } | null;
    roomSession?: {
      status: string;
      closedAt: Date | null;
      hotelRoom?: { roomNumber: string } | null;
    } | null;
    outsideOrder?: {
      status: string;
      closedAt: Date | null;
      destinationName: string;
      customerName: string | null;
    } | null;
  }): {
    kind: 'table' | 'room' | 'outside' | 'unknown';
    displayName: string;
    sessionStatus: string;
    closed: boolean;
  } {
    const table = bill.tableSession?.table;
    if (table && bill.tableSession) {
      return {
        kind: 'table',
        displayName:
          table.displayNumber ??
          table.displayName.replace(/^Table\s+/i, ''),
        sessionStatus: bill.tableSession.status,
        closed:
          bill.tableSession.status === 'CLOSED' ||
          Boolean(bill.tableSession.closedAt),
      };
    }
    const room = bill.roomSession?.hotelRoom;
    if (room && bill.roomSession) {
      return {
        kind: 'room',
        displayName: `Room ${room.roomNumber}`,
        sessionStatus: bill.roomSession.status,
        closed:
          bill.roomSession.status === 'CLOSED' ||
          Boolean(bill.roomSession.closedAt),
      };
    }
    const outside = bill.outsideOrder;
    if (outside) {
      return {
        kind: 'outside',
        displayName:
          outside.customerName?.trim() ||
          outside.destinationName ||
          'Outside',
        sessionStatus: outside.status,
        closed:
          outside.status === 'CLOSED' || Boolean(outside.closedAt),
      };
    }
    return {
      kind: 'unknown',
      displayName: 'Seating',
      sessionStatus: 'UNKNOWN',
      closed: false,
    };
  }

  private async loadPayableBill(context: AuthContextDto, billId: string) {
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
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
    if (!bill) throw new NotFoundException('Bill not found.');
    if (!['GENERATED', 'PAYMENT_PENDING'].includes(bill.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_NOT_PAYABLE',
        errors: { status: bill.status },
      });
    }
    return bill;
  }

  private async applyPartialBillPayment(
    tx: Prisma.TransactionClient,
    bill: {
      id: string;
      totalAmount: Prisma.Decimal;
      amountPaid: Prisma.Decimal;
      version: number;
    },
    expectedVersion: number,
    settleAmount: Prisma.Decimal,
    now: Date,
  ): Promise<{
    updatedBill: {
      id: string;
      status: string;
      amountPaid: Prisma.Decimal;
      version: number;
    };
    fullyPaid: boolean;
    remaining: Prisma.Decimal;
  }> {
    const fresh = await checkPayment(tx, bill.id, expectedVersion);
    if (
      bill.version !== fresh.version ||
      settleAmount.lte(0) ||
      settleAmount.gt(fresh.totalAmount.minus(fresh.amountPaid))
    )
      financialConflict('BILL_CHANGED_RELOAD');
    const nextPaid = new Prisma.Decimal(fresh.amountPaid)
      .plus(settleAmount)
      .toDecimalPlaces(2);
    const fullyPaid = nextPaid.gte(bill.totalAmount);
    const remaining = fullyPaid
      ? new Prisma.Decimal(0)
      : new Prisma.Decimal(bill.totalAmount).minus(nextPaid).toDecimalPlaces(2);

    const updated = await tx.bill.updateMany({
      where: {
        id: bill.id,
        version: expectedVersion,
        status: { in: ['GENERATED', 'PAYMENT_PENDING'] },
      },
      data: fullyPaid
        ? {
            status: 'PAID',
            amountPaid: bill.totalAmount,
            paidAt: now,
            version: { increment: 1 },
          }
        : {
            status: 'PAYMENT_PENDING',
            amountPaid: nextPaid,
            version: { increment: 1 },
          },
    });
    if (updated.count !== 1) {
      const latest = await tx.bill.findUnique({ where: { id: bill.id } });
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: latest?.version ?? bill.version,
      });
    }

    const updatedBill = await tx.bill.findUniqueOrThrow({
      where: { id: bill.id },
    });
    return { updatedBill, fullyPaid, remaining };
  }

  private async loadSeatingSnapshot(
    tx: Prisma.TransactionClient,
    bill: {
      tableSessionId: string | null;
      roomSessionId: string | null;
      outsideOrderId?: string | null;
    },
  ): Promise<{ status: string; version: number }> {
    if (bill.tableSessionId) {
      const session = await tx.tableSession.findUniqueOrThrow({
        where: { id: bill.tableSessionId },
        select: { status: true, version: true },
      });
      return session;
    }
    if (bill.roomSessionId) {
      const session = await tx.roomSession.findUniqueOrThrow({
        where: { id: bill.roomSessionId },
        select: { status: true, version: true },
      });
      return session;
    }
    if (bill.outsideOrderId) {
      const order = await tx.outsideOrder.findUniqueOrThrow({
        where: { id: bill.outsideOrderId },
        select: { status: true, version: true },
      });
      return order;
    }
    throw new UnprocessableEntityException({
      status: 422,
      code: 'BILL_SESSION_MISSING',
      errors: { session: 'BILL_SESSION_MISSING' },
    });
  }

  private async markSeatingPaid(
    tx: Prisma.TransactionClient,
    bill: {
      tableSessionId: string | null;
      roomSessionId: string | null;
      outsideOrderId?: string | null;
      tableSession?: { sessionKind: string } | null;
    },
    context: AuthContextDto,
    now: Date,
    opts?: { closeCounter?: boolean },
  ) {
    const autoServeStates = [
      'CONFIRMED',
      'QUEUED',
      'ACKNOWLEDGED',
      'IN_PREPARATION',
      'READY',
      'DELAYED',
    ];
    if (bill.tableSessionId) {
      await tx.orderItem.updateMany({
        where: {
          tableSessionId: bill.tableSessionId,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });
      return tx.tableSession.update({
        where: { id: bill.tableSessionId },
        data: opts?.closeCounter
          ? {
              status: 'CLOSED',
              closedAt: now,
              closedByMembershipId: context.staffMembershipId,
              version: { increment: 1 },
            }
          : {
              status: 'PAID',
              version: { increment: 1 },
            },
      });
    }
    if (bill.roomSessionId) {
      await tx.orderItem.updateMany({
        where: {
          roomSessionId: bill.roomSessionId,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });
      return tx.roomSession.update({
        where: { id: bill.roomSessionId },
        data: {
          status: 'PAID',
          version: { increment: 1 },
        },
      });
    }
    if (bill.outsideOrderId) {
      await tx.orderItem.updateMany({
        where: {
          outsideOrderId: bill.outsideOrderId,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });
      const existingOutside = await tx.outsideOrder.findUnique({
        where: { id: bill.outsideOrderId },
        select: { destinationType: true, requiresMaterialReturn: true },
      });
      const autoCloseBar =
        existingOutside?.destinationType === 'BAR_COUNTER' &&
        !existingOutside.requiresMaterialReturn;
      return tx.outsideOrder.update({
        where: { id: bill.outsideOrderId },
        data: autoCloseBar
          ? {
              status: 'CLOSED',
              closedAt: now,
              closedByMembershipId: context.staffMembershipId,
              version: { increment: 1 },
            }
          : {
              status: 'PAID',
              version: { increment: 1 },
            },
      });
    }
    throw new UnprocessableEntityException({
      status: 422,
      code: 'BILL_SESSION_MISSING',
      errors: { session: 'BILL_SESSION_MISSING' },
    });
  }

  private assertCollectorForBill(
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

  private assertPrimaryWaiter(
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

  private async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  private async requireWaiterOnShift(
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

  private async requireCashierOnShift(userId: string): Promise<AuthContextDto> {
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

  private async requireCollectorOnShift(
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

  private requireIdempotencyKey(key?: string): string {
    if (!key?.trim()) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { idempotencyKey: 'required' },
      });
    }
    return key.trim();
  }

  private requestHash(body: unknown): string {
    return createHash('sha256').update(JSON.stringify(body)).digest('hex');
  }

  private staleVersion(expectedVersion: number): never {
    throw new ConflictException({
      status: 409,
      errors: { version: 'stale' },
      expectedVersion,
    });
  }

  private async findIdempotent(
    context: AuthContextDto,
    commandType: string,
    key: string,
    body: unknown,
  ) {
    const row = await this.prisma.idempotencyCommand.findUnique({
      where: {
        tenantId_actorUserId_commandType_idempotencyKey: {
          tenantId: context.tenantId!,
          actorUserId: context.userId,
          commandType,
          idempotencyKey: key,
        },
      },
    });
    if (!row) return null;
    if (row.requestHash !== this.requestHash(body)) {
      throw new ConflictException({
        status: 409,
        errors: { idempotencyKey: 'reuseMismatch' },
      });
    }
    return row.responseBodyJson;
  }

  private async storeIdempotent(
    db: Prisma.TransactionClient,
    context: AuthContextDto,
    commandType: string,
    key: string,
    body: unknown,
    response: unknown,
    resourceId: string,
  ) {
    await db.idempotencyCommand.upsert({
      where: {
        tenantId_actorUserId_commandType_idempotencyKey: {
          tenantId: context.tenantId!,
          actorUserId: context.userId,
          commandType,
          idempotencyKey: key,
        },
      },
      create: {
        tenantId: context.tenantId!,
        actorUserId: context.userId,
        actorStaffMembershipId: context.staffMembershipId,
        commandType,
        idempotencyKey: key,
        requestHash: this.requestHash(body),
        status: 'SUCCEEDED',
        resourceType: commandType.split('.')[0],
        resourceId,
        responseStatusCode: 200,
        responseBodyJson: JSON.parse(
          JSON.stringify(response),
        ) as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
      update: {
        status: 'SUCCEEDED',
        responseBodyJson: JSON.parse(
          JSON.stringify(response),
        ) as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
    });
  }
}

function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

function resolveVerifyBank(dto: TransferPaymentDto): VerifyEtBank {
  if (dto.bankProvider && dto.bankProvider !== 'other') {
    return dto.bankProvider as VerifyEtBank;
  }
  if (dto.transferChannel === 'TELEBIRR') return 'telebirr';
  return 'cbe';
}

async function loadReceiptImage(
  storedPath: string,
): Promise<{ buffer: Buffer; mimeType: string; filename: string } | undefined> {
  if (/^https?:\/\//i.test(storedPath)) {
    const response = await fetch(storedPath);
    if (!response.ok) return undefined;
    const bytes = Buffer.from(await response.arrayBuffer());
    const mimeType =
      response.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
    return {
      buffer: bytes,
      mimeType,
      filename: basename(new URL(storedPath).pathname) || 'receipt.jpg',
    };
  }

  const filename = basename(storedPath);
  const candidates = [
    join(process.cwd(), 'files', filename),
    join(process.cwd(), storedPath.replace(/^[/\\]+/, '')),
  ];
  const diskPath = candidates.find((candidate) => existsSync(candidate));
  if (!diskPath) return undefined;

  const buffer = await readFile(diskPath);
  const ext = filename.split('.').pop()?.toLowerCase();
  const mimeType =
    ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  return { buffer, mimeType, filename };
}

function lineTotal(item: {
  quantity: number;
  unitPriceSnapshot: Prisma.Decimal;
  modifiers: Array<{ priceDeltaSnapshot: Prisma.Decimal }>;
}): Prisma.Decimal {
  const modifiers = item.modifiers.reduce(
    (sum, entry) => sum.plus(entry.priceDeltaSnapshot),
    new Prisma.Decimal(0),
  );
  return new Prisma.Decimal(item.unitPriceSnapshot)
    .plus(modifiers)
    .mul(item.quantity);
}

function localYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function toBillDto(
  bill: {
    id: string;
    tableSessionId: string | null;
    roomSessionId?: string | null;
    outsideOrderId?: string | null;
    billNumber: string;
    status: string;
    currencyCode: string;
    subtotalAmount: Prisma.Decimal;
    totalAmount: Prisma.Decimal;
    amountPaid: Prisma.Decimal;
    generatedAt: Date;
    paidAt: Date | null;
    version: number;
    tenant?: {
      displayName: string;
      entitlements?: Array<{ entitlementKey: string; valueJson: unknown }>;
    } | null;
    branch?: { name: string } | null;
    generatedBy?: {
      employeeDisplayName?: string;
      user?: { displayName?: string };
    } | null;
    lines: Array<{
      id: string;
      orderItemId: string | null;
      itemNameSnapshot: string;
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal;
      lineTotal: Prisma.Decimal;
      chargeStatus: string;
    }>;
  },
  isVip = false,
): BillDto {
  const profileRow = bill.tenant?.entitlements?.find(
    (e) => e.entitlementKey === 'TENANT_PROFILE',
  );
  const profile = (profileRow?.valueJson as any) || {};

  return {
    billId: bill.id,
    tableSessionId: bill.tableSessionId,
    roomSessionId: bill.roomSessionId ?? null,
    outsideOrderId: bill.outsideOrderId ?? null,
    billNumber: bill.billNumber,
    isVip,
    status: bill.status,
    currencyCode: bill.currencyCode,
    restaurantName: bill.tenant?.displayName,
    branchName: bill.branch?.name,
    address: profile.address ?? null,
    phone: profile.contactPhone ?? null,
    cashierName: bill.generatedBy?.employeeDisplayName || bill.generatedBy?.user?.displayName || null,
    subtotal: money(bill.subtotalAmount),
    total: money(bill.totalAmount),
    amountPaid: money(bill.amountPaid),
    generatedAt: bill.generatedAt,
    paidAt: bill.paidAt,
    version: bill.version,
    lines: bill.lines.map((line) => ({
      billLineId: line.id,
      orderItemId: line.orderItemId,
      itemName: line.itemNameSnapshot,
      quantity: line.quantity,
      unitPrice: money(line.unitPriceSnapshot),
      lineTotal: money(line.lineTotal),
      chargeStatus: line.chargeStatus,
    })),
  };
}

function toPaymentDto(payment: {
  id: string;
  method: string;
  status: string;
  amount: Prisma.Decimal;
  currencyCode: string;
  transferChannel: string | null;
  collectorMembershipId: string;
  collectedAt: Date | null;
  verifiedAt: Date | null;
  settledAt: Date | null;
}): PaymentDto {
  return {
    paymentId: payment.id,
    method: payment.method,
    status: payment.status,
    amount: money(payment.amount),
    currencyCode: payment.currencyCode,
    transferChannel: payment.transferChannel,
    collectorMembershipId: payment.collectorMembershipId,
    collectedAt: payment.collectedAt,
    verifiedAt: payment.verifiedAt,
    settledAt: payment.settledAt,
  };
}
