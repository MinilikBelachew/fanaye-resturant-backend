import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BillingService } from '../../billing/billing.service';
import { DailyCloseService } from '../../daily-close/daily-close.service';
import { PrismaService } from '../../database/prisma.service';
import { InventoryService } from '../../inventory/inventory.service';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { branchRoom, staffRoom, stationRoom } from '../../realtime/ops-rooms';
import { OrderSlaQueueService } from '../../orders/queues/order-sla.queue';
import { resolveStationDirectOrderShift } from '../../common/waiter-floor-access';
import { businessDateUtc } from '../../common/business-date';
import { StationsAccessService } from '../access/stations-access.service';
import { CreateStationDirectOrderDto } from '../dto/station-direct-order.dto';
import {
  money,
  normalizeWorkflowMode,
} from '../shared/stations-format';

@Injectable()
export class StationsDirectService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StationsAccessService,
    private readonly opsNotify: OpsNotifyService,
    private readonly orderSlaQueue: OrderSlaQueueService,
    private readonly dailyClose: DailyCloseService,
    private readonly inventory: InventoryService,
    private readonly billing: BillingService,
  ) {}

  async getDirectOrderContext(userId: string, stationId: string) {
    const required = await this.access.requireStation(userId, stationId);
    const station = required.station;
    const context = await resolveStationDirectOrderShift(
      this.prisma,
      required.context,
      {
        directOrderEnabled: Boolean(station.directOrderEnabled),
        require: false,
      },
    );
    const today = businessDateUtc();

    const waiterWhere = this.activeWaiterShiftWhere(
      context.tenantId!,
      context.branchId!,
    );
    const [menuItems, waiterShifts, outsideOrders] = await Promise.all([
      this.prisma.menuItem.findMany({
        where: {
          tenantId: context.tenantId!,
          preparationStationId: station.id,
          status: 'ACTIVE',
        },
        include: {
          category: { select: { id: true, name: true } },
          imageFile: { select: { path: true } },
          modifiers: {
            include: {
              group: {
                include: {
                  options: {
                    where: { status: 'ACTIVE' },
                    orderBy: { sortOrder: 'asc' },
                  },
                },
              },
            },
            orderBy: { sortOrder: 'asc' },
          },
          overrides: {
            where: {
              branchId: context.branchId!,
              OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
            },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.shiftSession.findMany({
        where: waiterWhere,
        include: {
          membership: {
            select: { id: true, employeeDisplayName: true },
          },
          role: { select: { code: true } },
        },
        orderBy: { clockInAt: 'desc' },
      }),
      this.prisma.outsideOrder.findMany({
        where: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          stationId: station.id,
          destinationType: 'BAR_COUNTER',
          OR: [{ closedAt: null }, { businessDate: today }],
        },
        include: {
          createdBy: { select: { id: true, employeeDisplayName: true } },
          orders: {
            include: {
              items: {
                include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
                orderBy: { confirmedAt: 'asc' },
              },
            },
            orderBy: { confirmedAt: 'asc' },
          },
          billRequests: {
            orderBy: { requestedAt: 'desc' },
            take: 1,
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
              branch: { select: { name: true } },
              generatedBy: { include: { user: { select: { displayName: true } } } },
              payments: {
                include: { receipt: { select: { fileId: true } } },
                orderBy: { initiatedAt: 'asc' },
              },
            },
          },
        },
        orderBy: { openedAt: 'desc' },
        take: 200,
      }),
    ]);

    const waitersByMembership = new Map<
      string,
      { membershipId: string; shiftSessionId: string; displayName: string; roleCode: string }
    >();
    for (const s of waiterShifts) {
      if (!waitersByMembership.has(s.staffMembershipId)) {
        waitersByMembership.set(s.staffMembershipId, {
          membershipId: s.staffMembershipId,
          shiftSessionId: s.id,
          displayName: s.membership.employeeDisplayName,
          roleCode: s.role?.code ?? 'WAITER',
        });
      }
    }

    return {
      station: {
        id: station.id,
        name: station.name,
        code: station.code,
        workflowMode: normalizeWorkflowMode(station.workflowMode),
        directOrderEnabled: Boolean(station.directOrderEnabled),
      },
      callerMembershipId: context.staffMembershipId ?? null,
      callerShiftSessionId: context.shiftSessionId ?? null,
      items: menuItems.map((item) => {
        const override = item.overrides[0] ?? null;
        const remainingQty =
          override?.state === 'LIMITED' && override.remainingQty != null
            ? override.remainingQty
            : null;
        return {
          id: item.id,
          name: item.name,
          description: item.description,
          price: money(item.currentPrice),
          currencyCode: item.currencyCode,
          soldOut: item.soldOut || override?.state === 'SOLD_OUT' || remainingQty === 0,
          remainingQty,
          categoryName: item.category?.name ?? null,
          imageUrl: item.imageFile?.path ? item.imageFile.path.replace(/\\/g, '/') : null,
          modifierGroups: item.modifiers
            .filter((a) => a.group.status === 'ACTIVE')
            .map((a) => ({
              id: a.group.id,
              name: a.group.name,
              required: a.requiredOverride ?? a.group.requiredDefault,
              minSelections: a.minSelectionsOverride ?? a.group.minSelections,
              maxSelections: a.maxSelectionsOverride ?? a.group.maxSelections,
              options: a.group.options.map((opt) => ({
                id: opt.id,
                name: opt.name,
                priceDelta: money(opt.priceDelta),
                currencyCode: opt.currencyCode,
              })),
            })),
        };
      }),
      waiters: Array.from(waitersByMembership.values()),
      orders: outsideOrders.map((row) => {
        const bill = row.bills[0] ?? null;
        const latestReq = row.billRequests[0] ?? null;
        const items = row.orders.flatMap((ord) =>
          ord.items.map((it) => {
            const modSum = it.modifiers.reduce(
              (acc, m) => acc + Number(m.priceDeltaSnapshot),
              0,
            );
            return {
              id: it.id,
              itemName: it.itemNameSnapshot,
              quantity: it.quantity,
              unitPrice: money(it.unitPriceSnapshot),
              lineTotal: money(
                (Number(it.unitPriceSnapshot) + modSum) * it.quantity,
              ),
              state: it.state,
              specialInstruction: it.specialInstruction,
              modifiers: it.modifiers.map((m) => m.optionNameSnapshot),
            };
          }),
        );
        const estimatedTotal = items.reduce(
          (sum, it) => sum + (it.state !== 'CANCELLED' ? Number(it.lineTotal) : 0),
          0,
        );
        const profileRow = bill?.tenant?.entitlements?.find(
          (e) => e.entitlementKey === 'TENANT_PROFILE',
        );
        const profile = (profileRow?.valueJson as Record<string, any>) || {};
        return {
          id: row.id,
          destinationName: row.destinationName,
          customerName: row.customerName,
          status: row.status,
          openedAt: row.openedAt,
          closedAt: row.closedAt,
          version: row.version,
          isSelfOwned: row.createdByMembershipId === context.staffMembershipId,
          assignedOwner: {
            membershipId: row.createdBy.id,
            displayName: row.createdBy.employeeDisplayName,
          },
          estimatedTotal: money(estimatedTotal),
          items,
          billRequest: latestReq
            ? {
                billRequestId: latestReq.id,
                status: latestReq.status,
                requestedAt: latestReq.requestedAt,
              }
            : null,
          bill: bill
            ? {
                billId: bill.id,
                tableSessionId: null,
                roomSessionId: null,
                outsideOrderId: row.id,
                billNumber: bill.billNumber,
                isVip: false,
                status: bill.status,
                currencyCode: bill.currencyCode,
                restaurantName: bill.tenant?.displayName,
                branchName: bill.branch?.name,
                address: profile.address ?? null,
                phone: profile.contactPhone ?? null,
                cashierName:
                  bill.generatedBy?.employeeDisplayName ||
                  bill.generatedBy?.user?.displayName ||
                  null,
                subtotal: money(bill.subtotalAmount),
                total: money(bill.totalAmount),
                amountPaid: money(bill.amountPaid),
                generatedAt: bill.generatedAt,
                paidAt: bill.paidAt,
                version: bill.version,
                lines: bill.lines.map((l) => ({
                  billLineId: l.id,
                  orderItemId: l.orderItemId,
                  itemName: l.itemNameSnapshot,
                  quantity: l.quantity,
                  unitPrice: money(l.unitPriceSnapshot),
                  lineTotal: money(l.lineTotal),
                  chargeStatus: l.chargeStatus,
                })),
                payments: bill.payments.map((p) => ({
                  paymentId: p.id,
                  method: p.method,
                  status: p.status,
                  amount: money(p.amount),
                  hasReceipt: Boolean(p.receipt?.fileId),
                  collectedAt: p.collectedAt,
                })),
              }
            : null,
        };
      }),
    };
  }

  async createDirectOrder(
    userId: string,
    stationId: string,
    dto: CreateStationDirectOrderDto,
  ) {
    const required = await this.access.requireStation(userId, stationId);
    const station = required.station;
    if (!station.directOrderEnabled) {
      throw new ForbiddenException({
        status: 403,
        code: 'STATION_DIRECT_ORDER_DISABLED',
        message: 'Direct counter ordering is not enabled for this station.',
      });
    }
    const context = await resolveStationDirectOrderShift(
      this.prisma,
      required.context,
      { directOrderEnabled: true, require: true },
    );
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        message: 'You must clock in to an active shift before taking direct orders.',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }

    const callerShift = await this.prisma.shiftSession.findUnique({
      where: { id: context.shiftSessionId },
    });
    if (!callerShift) {
      throw new NotFoundException('Shift session not found.');
    }
    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      callerShift.businessDate,
    );

    let ownerMembershipId = context.staffMembershipId;
    let ownerShiftSessionId = context.shiftSessionId;

    if (dto.assignedWaiterMembershipId) {
      const waiterShift = await this.prisma.shiftSession.findFirst({
        where: {
          ...this.activeWaiterShiftWhere(context.tenantId!, context.branchId!),
          staffMembershipId: dto.assignedWaiterMembershipId,
        },
        orderBy: { clockInAt: 'desc' },
      });
      if (!waiterShift) {
        throw new BadRequestException(
          'Selected waiter is not currently clocked in on an active shift.',
        );
      }
      ownerMembershipId = waiterShift.staffMembershipId;
      ownerShiftSessionId = waiterShift.id;
    }

    const menuItemIds = [...new Set(dto.items.map((l) => l.menuItemId))];
    const menuItems = await this.prisma.menuItem.findMany({
      where: {
        id: { in: menuItemIds },
        tenantId: context.tenantId!,
        preparationStationId: station.id,
      },
      include: {
        modifiers: { include: { group: { include: { options: true } } } },
        overrides: {
          where: {
            branchId: context.branchId!,
            OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });
    const menuById = new Map(menuItems.map((m) => [m.id, m]));

    const requestedByItem = new Map<string, number>();
    for (const line of dto.items) {
      requestedByItem.set(
        line.menuItemId,
        (requestedByItem.get(line.menuItemId) ?? 0) + line.quantity,
      );
    }

    const prepared = dto.items.map((line, idx) => {
      const item = menuById.get(line.menuItemId);
      if (!item || item.status !== 'ACTIVE') {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'MENU_ITEM_NOT_IN_STATION',
          message: `Item #${idx + 1} is not active on ${station.name}.`,
        });
      }
      const override = item.overrides[0] ?? null;
      const remainingQty =
        override?.state === 'LIMITED' && override.remainingQty != null
          ? override.remainingQty
          : null;
      if (
        item.soldOut ||
        override?.state === 'SOLD_OUT' ||
        remainingQty === 0
      ) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'MENU_ITEM_SOLD_OUT',
          message: `${item.name} is sold out.`,
        });
      }
      if (
        remainingQty != null &&
        (requestedByItem.get(item.id) ?? 0) > remainingQty
      ) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'MENU_ITEM_LIMIT_EXCEEDED',
          message: `Only ${remainingQty} left for ${item.name}.`,
        });
      }

      const optionIds = [...new Set(line.modifierOptionIds ?? [])];
      const selected: Array<{
        groupId: string;
        groupName: string;
        optionId: string;
        optionName: string;
        priceDelta: Prisma.Decimal;
        currencyCode: string;
      }> = [];
      for (const optionId of optionIds) {
        const assignment = item.modifiers.find((entry) =>
          entry.group.options.some((o) => o.id === optionId),
        );
        const option = assignment?.group.options.find((o) => o.id === optionId);
        if (!assignment || !option || option.status !== 'ACTIVE') {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'MODIFIER_OPTION_INVALID',
          });
        }
        selected.push({
          groupId: assignment.group.id,
          groupName: assignment.group.name,
          optionId: option.id,
          optionName: option.name,
          priceDelta: option.priceDelta,
          currencyCode: option.currencyCode,
        });
      }
      for (const assignment of item.modifiers) {
        if (assignment.group.status !== 'ACTIVE') continue;
        const min =
          assignment.minSelectionsOverride ?? assignment.group.minSelections;
        const max =
          assignment.maxSelectionsOverride ?? assignment.group.maxSelections;
        const required =
          assignment.requiredOverride ?? assignment.group.requiredDefault;
        const count = selected.filter(
          (e) => e.groupId === assignment.group.id,
        ).length;
        if (count > max || count < min || (required && count === 0)) {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'REQUIRED_MODIFIER_MISSING',
            message: `Please select required modifier for ${item.name}.`,
          });
        }
      }
      return { line, item, selected };
    });

    const sendToPrepQueue = dto.sendToPrepQueue === true;
    const branchSettings = sendToPrepQueue
      ? await this.prisma.branchSettings.findUnique({
          where: { branchId: context.branchId! },
        })
      : null;
    const rushBuffer =
      branchSettings?.rushModeEnabled && branchSettings.rushModeBufferMinutes > 0
        ? branchSettings.rushModeBufferMinutes
        : 0;

    const now = new Date();
    const label =
      dto.customerLabel?.trim() ||
      dto.customerName?.trim() ||
      `${station.name} Counter`;

    const created = await this.prisma.$transaction(async (tx) => {
      let outsideOrder;
      if (dto.outsideOrderId) {
        const existing = await tx.outsideOrder.findFirst({
          where: {
            id: dto.outsideOrderId,
            branchId: context.branchId!,
            stationId: station.id,
          },
          include: { bills: { take: 1 } },
        });
        if (!existing) {
          throw new NotFoundException('Counter order not found.');
        }
        if (existing.closedAt || existing.status === 'CLOSED') {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'ORDER_CLOSED',
            message: 'This counter order is already closed.',
          });
        }
        if (existing.bills.length > 0) {
          throw new ConflictException({
            status: 409,
            code: 'BILL_ALREADY_EXISTS',
            message: 'A bill has already been generated for this order.',
          });
        }
        outsideOrder = await tx.outsideOrder.update({
          where: { id: existing.id },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      } else {
        outsideOrder = await tx.outsideOrder.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            stationId: station.id,
            businessDate: callerShift.businessDate,
            destinationType: 'BAR_COUNTER',
            destinationName: label,
            customerName: dto.customerName?.trim() || null,
            createdByMembershipId: ownerMembershipId,
            waiterShiftSessionId: ownerShiftSessionId,
            requiresMaterialReturn: false,
            status: 'ACTIVE_ORDER',
          },
        });
      }

      const order = await tx.order.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: outsideOrder.businessDate,
          outsideOrderId: outsideOrder.id,
          createdByWaiterMembershipId: context.staffMembershipId!,
          waiterShiftSessionId: context.shiftSessionId!,
          status: 'CONFIRMED',
          confirmedAt: now,
          items: {
            create: prepared.map(({ line, item, selected }) => ({
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              businessDate: outsideOrder.businessDate,
              outsideOrderId: outsideOrder.id,
              menuItemId: item.id,
              itemNameSnapshot: item.name,
              unitPriceSnapshot: item.currentPrice,
              currencyCode: item.currencyCode,
              quantity: line.quantity,
              originalPreparationStationId: station.id,
              currentPreparationStationId: station.id,
              stationNameSnapshot: station.name,
              expectedPrepMinutesSnapshot:
                (item.expectedPrepMinutes ?? 10) + rushBuffer,
              specialInstruction: line.specialInstruction?.trim() || null,
              state: sendToPrepQueue ? 'QUEUED' : 'SERVED',
              confirmedAt: now,
              queuedAt: now,
              ...(sendToPrepQueue
                ? {}
                : {
                    acknowledgedAt: now,
                    preparationStartedAt: now,
                    readyAt: now,
                    servedAt: now,
                  }),
              modifiers: {
                create: selected.map((entry, sortOrder) => ({
                  tenantId: context.tenantId!,
                  modifierGroupId: entry.groupId,
                  modifierOptionId: entry.optionId,
                  groupNameSnapshot: entry.groupName,
                  optionNameSnapshot: entry.optionName,
                  priceDeltaSnapshot: entry.priceDelta,
                  currencyCode: entry.currencyCode,
                  sortOrder,
                })),
              },
            })),
          },
        },
        include: {
          items: {
            include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
          },
        },
      });

      for (const orderItem of order.items) {
        await this.inventory.depleteForOrderItem(
          tx,
          {
            id: orderItem.id,
            tenantId: orderItem.tenantId,
            branchId: orderItem.branchId,
            menuItemId: orderItem.menuItemId,
            quantity: orderItem.quantity,
          },
          context.staffMembershipId,
        );
      }

      for (const [menuItemId, qty] of requestedByItem) {
        const menuItem = menuById.get(menuItemId);
        const override = menuItem?.overrides[0];
        if (!override || override.state !== 'LIMITED' || override.remainingQty == null) {
          continue;
        }
        const decremented = await tx.itemAvailabilityOverride.updateMany({
          where: {
            id: override.id,
            state: 'LIMITED',
            remainingQty: { gte: qty },
          },
          data: { remainingQty: { decrement: qty } },
        });
        if (decremented.count !== 1) {
          throw new ConflictException({
            status: 409,
            code: 'MENU_ITEM_LIMIT_EXCEEDED',
          });
        }
        const updatedOverride = await tx.itemAvailabilityOverride.findUnique({
          where: { id: override.id },
        });
        if ((updatedOverride?.remainingQty ?? 0) === 0) {
          await tx.menuItem.update({
            where: { id: menuItemId },
            data: { soldOut: true, version: { increment: 1 } },
          });
        }
      }

      return { outsideOrder, order };
    });

    if (sendToPrepQueue) {
      for (const item of created.order.items) {
        this.orderSlaQueue
          .scheduleItemTimers({
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            orderItemId: item.id,
            stationId: station.id,
            expectedPrepMinutes: item.expectedPrepMinutesSnapshot ?? 10,
            unacknowledgedMinutes: 3,
          })
          .catch(() => {});
      }
      this.opsNotify.broadcast({
        type: OpsEventType.TICKET_QUEUED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'INFO',
        title: `New counter ticket · ${created.outsideOrder.destinationName}`,
        body: created.order.items
          .map((i) => `${i.quantity}× ${i.itemNameSnapshot}`)
          .join(', '),
        rooms: [stationRoom(station.id)],
        relatedEntityType: 'OutsideOrder',
        relatedEntityId: created.outsideOrder.id,
      });
    }

    if (ownerMembershipId !== context.staffMembershipId) {
      await this.notifyWaiterAssignedOrder({
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        stationId: station.id,
        stationName: station.name,
        outsideOrderId: created.outsideOrder.id,
        destinationName: created.outsideOrder.destinationName,
        waiterMembershipId: ownerMembershipId,
        itemsSummary: created.order.items
          .map((i) => `${i.quantity}× ${i.itemNameSnapshot}`)
          .join(', '),
      });
    }

    return {
      outsideOrderId: created.outsideOrder.id,
      orderId: created.order.id,
      status: created.outsideOrder.status,
      version: created.outsideOrder.version,
      destinationName: created.outsideOrder.destinationName,
      assignedToWaiter: ownerMembershipId !== context.staffMembershipId,
    };
  }

  async assignDirectOrderToWaiter(
    userId: string,
    stationId: string,
    outsideOrderId: string,
    waiterMembershipId: string,
  ) {
    const { context, station } = await this.access.requireStation(userId, stationId);
    if (!station.directOrderEnabled) {
      throw new ForbiddenException({
        status: 403,
        code: 'STATION_DIRECT_ORDER_DISABLED',
        message: 'Direct counter ordering is not enabled for this station.',
      });
    }

    const [order, waiterShift] = await Promise.all([
      this.prisma.outsideOrder.findFirst({
        where: {
          id: outsideOrderId,
          branchId: context.branchId!,
          stationId: station.id,
        },
        include: {
          orders: {
            include: { items: true },
          },
          bills: true,
          billRequests: { where: { status: 'PENDING' } },
        },
      }),
      this.prisma.shiftSession.findFirst({
        where: {
          ...this.activeWaiterShiftWhere(context.tenantId!, context.branchId!),
          staffMembershipId: waiterMembershipId,
        },
        include: {
          membership: { select: { employeeDisplayName: true } },
        },
        orderBy: { clockInAt: 'desc' },
      }),
    ]);

    if (!order) {
      throw new NotFoundException('Counter order not found.');
    }
    if (!waiterShift) {
      throw new BadRequestException(
        'Selected waiter is not currently clocked in on an active shift.',
      );
    }
    if (order.status === 'CLOSED' || order.status === 'PAID' || order.closedAt) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_CLOSED',
        message: 'Paid or closed orders cannot be reassigned.',
      });
    }
    if (
      order.bills.some(
        (b) => b.status === 'PAID' || Number(b.amountPaid) > 0,
      )
    ) {
      throw new ConflictException({
        status: 409,
        code: 'PAYMENT_ALREADY_STARTED',
        message: 'Orders with recorded payments cannot be reassigned.',
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.outsideOrder.update({
        where: { id: order.id },
        data: {
          createdByMembershipId: waiterShift.staffMembershipId,
          waiterShiftSessionId: waiterShift.id,
          version: { increment: 1 },
        },
      });
      if (order.billRequests.length > 0) {
        await tx.billRequest.updateMany({
          where: {
            id: { in: order.billRequests.map((r) => r.id) },
            status: 'PENDING',
          },
          data: { requestedByMembershipId: waiterShift.staffMembershipId },
        });
      }
      return next;
    });

    const summary = order.orders
      .flatMap((o) => o.items)
      .filter((i) => !i.cancelledAt && i.state !== 'CANCELLED')
      .map((i) => `${i.quantity}× ${i.itemNameSnapshot}`)
      .join(', ');

    await this.notifyWaiterAssignedOrder({
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      stationId: station.id,
      stationName: station.name,
      outsideOrderId: order.id,
      destinationName: order.destinationName,
      waiterMembershipId: waiterShift.staffMembershipId,
      itemsSummary: summary || order.destinationName,
    });

    return {
      outsideOrderId: updated.id,
      version: updated.version,
      assignedWaiter: {
        membershipId: waiterShift.staffMembershipId,
        displayName: waiterShift.membership.employeeDisplayName,
      },
    };
  }

  private async notifyWaiterAssignedOrder(input: {
    tenantId: string;
    branchId: string;
    stationId: string;
    stationName: string;
    outsideOrderId: string;
    destinationName: string;
    waiterMembershipId: string;
    itemsSummary: string;
  }) {
    const notif = await this.prisma.notification.create({
      data: {
        tenantId: input.tenantId,
        branchId: input.branchId,
        recipientStaffMembershipId: input.waiterMembershipId,
        type: OpsEventType.OUTSIDE_ORDER_OPENED,
        severity: 'URGENT',
        title: `${input.stationName} order assigned · ${input.destinationName}`,
        body: `${input.itemsSummary}. Request bill & collect when ready.`,
        payloadJson: {
          outsideOrderId: input.outsideOrderId,
          stationId: input.stationId,
          stationName: input.stationName,
        },
      },
    });
    await this.opsNotify
      .notify({
        type: OpsEventType.OUTSIDE_ORDER_OPENED,
        tenantId: input.tenantId,
        branchId: input.branchId,
        severity: 'URGENT',
        title: `${input.stationName} order assigned · ${input.destinationName}`,
        body: `${input.itemsSummary}.`,
        recipientMembershipId: input.waiterMembershipId,
        notificationId: notif.id,
        rooms: [staffRoom(input.waiterMembershipId), branchRoom(input.branchId)],
        relatedEntityType: 'OutsideOrder',
        relatedEntityId: input.outsideOrderId,
        payload: {
          outsideOrderId: input.outsideOrderId,
          stationId: input.stationId,
        },
      })
      .catch(() => {});
  }

  ensureDirectOrderBill(
    userId: string,
    stationId: string,
    outsideOrderId: string,
  ) {
    return this.billing.ensureDirectStationBill(
      userId,
      stationId,
      outsideOrderId,
    );
  }

  private activeWaiterShiftWhere(
    tenantId: string,
    branchId: string,
  ): Prisma.ShiftSessionWhereInput {
    const waiterRoles = ['WAITER', 'DISPATCHER'];
    return {
      tenantId,
      branchId,
      clockOutAt: null,
      state: 'OPEN',
      membership: { status: 'ACTIVE' },
      OR: [
        { role: { code: { in: waiterRoles } } },
        {
          membership: {
            roleAssignments: {
              some: {
                status: 'ACTIVE',
                revokedAt: null,
                role: { code: { in: waiterRoles } },
              },
            },
          },
        },
      ],
    };
  }
}
