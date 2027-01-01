import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { BillingAccessService } from '../access/billing-access.service';
import { BillingIdempotencyService } from '../shared/billing-idempotency.service';
import { BillingLinesService } from '../lines/billing-lines.service';
import { CaslService } from '../../casl/casl.service';
import { DailyCloseService } from '../../daily-close/daily-close.service';
import { InventoryService } from '../../inventory/inventory.service';
import { BillDto } from '../dto/billing-response.dto';
import {
  ExpectedOutsideOrderVersionDto,
  ExpectedSessionVersionDto,
  ExpectedTableSessionVersionDto,
} from '../dto/expected-table-session-version.dto';
import { CounterSaleDto } from '../dto/counter-sale.dto';
import { businessDateUtc } from '../../common/business-date';
import {
  checkGeneration,
  lockSeat,
} from '../financial-guard';
import {
  CHARGEABLE_ITEM,
  GENERATE_COMMAND,
  REQUESTABLE,
  WAITER_GENERATE_COMMAND,
  WAITER_GENERATE_OUTSIDE_COMMAND,
} from '../shared/billing-constants';
import {
  PACKAGING_STATION_NAME,
  menuItemAvailableOnBranch,
  menuItemMissingStation,
} from '../../menu/shared/menu-item-prep';
import {
  lineTotal,
  localYmd,
  toBillDto,
} from '../shared/billing-format';

@Injectable()
export class BillingGenerateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BillingAccessService,
    private readonly idempotency: BillingIdempotencyService,
    private readonly lines: BillingLinesService,
    private readonly casl: CaslService,
    private readonly dailyClose: DailyCloseService,
    private readonly inventory: InventoryService,
  ) {}

  async createCounterSale(
    userId: string,
    dto: CounterSaleDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    const context = await this.access.requireCashierOnShift(userId);
    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId! },
    });
    if (branch?.serviceMode !== 'BAKERY') {
      throw new ForbiddenException('Counter sale is only for bakery branches.');
    }
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(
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
        ...menuItemAvailableOnBranch(context.branchId!),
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
      if (!item || menuItemMissingStation(item)) {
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
                originalPreparationStationId: item.station?.id ?? null,
                currentPreparationStationId: item.station?.id ?? null,
                stationNameSnapshot:
                  item.station?.name ?? PACKAGING_STATION_NAME,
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
      await this.idempotency.storeIdempotent(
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
    const context = await this.access.requireBranch(userId);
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
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(context, GENERATE_COMMAND, key, {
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
        this.idempotency.staleVersion(tableSession.version);
      }
    } else if (roomSession) {
      if (roomSession.version !== dto.expectedRoomSessionVersion) {
        this.idempotency.staleVersion(roomSession.version);
      }
    } else if (outsideOrder) {
      if (outsideOrder.version !== dto.expectedOutsideOrderVersion) {
        this.idempotency.staleVersion(outsideOrder.version);
      }
    }

    const seatingOrders = (tableSession ?? roomSession ?? outsideOrder)!.orders;
    const businessDate = (tableSession ?? roomSession ?? outsideOrder)!.businessDate;

    await this.lines.assertNoPendingOrderApprovals(context, seatingOrders);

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

    const billNumber = await this.lines.nextBillNumber(
      context.branchId!,
      businessDate,
    );

    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      await checkGeneration(tx, items);
      const { subtotal, lineData } = this.lines.buildBillLineData(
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
      await this.idempotency.storeIdempotent(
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
    const context = await this.access.requireWaiterOnShift(userId);
    const branchSettings = await this.prisma.branchSettings.findUnique({
      where: { branchId: context.branchId! },
      select: { waiterCanGenerateBill: true },
    });
    if (!branchSettings?.waiterCanGenerateBill) {
      throw new ForbiddenException(
        'Waiter bill generation is not enabled for this branch.',
      );
    }

    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(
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

    this.access.assertPrimaryWaiter(context, session);
    if (session.version !== dto.expectedTableSessionVersion) {
      this.idempotency.staleVersion(session.version);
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

    await this.lines.assertNoPendingOrderApprovals(context, session.orders);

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

    const billNumber = await this.lines.nextBillNumber(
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
      const { subtotal, lineData } = this.lines.buildBillLineData(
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
      await this.idempotency.storeIdempotent(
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
    const context = await this.access.requireWaiterOnShift(userId, true);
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

    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(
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

    this.access.assertPrimaryWaiter(context, {
      primaryWaiterMembershipId: order.createdByMembershipId,
    });
    if (order.version !== dto.expectedOutsideOrderVersion) {
      this.idempotency.staleVersion(order.version);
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

    await this.lines.assertNoPendingOrderApprovals(context, order.orders);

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

    const billNumber = await this.lines.nextBillNumber(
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
      const { subtotal, lineData } = this.lines.buildBillLineData(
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
      await this.idempotency.storeIdempotent(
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

  async ensureDirectStationBill(
    userId: string,
    stationId: string,
    outsideOrderId: string,
  ): Promise<BillDto> {
    const context = await this.access.requireBranch(userId);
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
      const { subtotal, lineData } = this.lines.buildBillLineData(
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
}
