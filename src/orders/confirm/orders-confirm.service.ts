import { lockSeat, financialConflict } from '../../billing/financial-guard';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { DailyCloseService } from '../../daily-close/daily-close.service';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { InventoryService } from '../../inventory/inventory.service';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { managerRoom, stationRoom, branchRoom } from '../../realtime/ops-rooms';
import { OrderSlaQueueService } from '../queues/order-sla.queue';
import { ConfirmOrderDto } from '../dto/confirm-order.dto';
import { ConfirmOrderResponseDto } from '../dto/order-response.dto';
import { isEffectiveVip, resolveVipUnitPrice } from '../vip-pricing.util';
import {
  loadBranchPriceRules,
  loadBranchTimezone,
} from '../timed-pricing.loader';
import { resolveUnitPrice } from '../timed-pricing.util';
import {
  createButcherTicketForOrderItem,
  isButcherTicketsEnabledForBranch,
} from '../../butchery/butcher-ticket.util';
import { OrdersAccessService } from '../access/orders-access.service';
import { CONFIRM_COMMAND, ORDERABLE } from '../shared/orders.constants';
import { itemError, toItemDto } from '../shared/orders.helpers';
import {
  PACKAGING_STATION_NAME,
  menuItemAvailableOnBranch,
  menuItemMissingStation,
  packagingOrderFields,
} from '../../menu/shared/menu-item-prep';

@Injectable()
export class OrdersConfirmService {
  private readonly logger = new Logger('OrdersService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly dailyClose: DailyCloseService,
    private readonly inventory: InventoryService,
    private readonly orderSlaQueue: OrderSlaQueueService,
    private readonly access: OrdersAccessService,
  ) {}

  async confirmOrder(
    userId: string,
    dto: ConfirmOrderDto,
    idempotencyKey?: string,
  ): Promise<ConfirmOrderResponseDto> {
    const context = await this.access.requireWaiterOnShift(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existing = await this.findIdempotent(
      context,
      CONFIRM_COMMAND,
      key,
      dto,
    );
    if (existing) {
      return existing as unknown as ConfirmOrderResponseDto;
    }

    const hasTable = Boolean(dto.tableSessionId);
    const hasRoom = Boolean(dto.roomSessionId);
    const hasOutside = Boolean(dto.outsideOrderId);
    const activeCount = Number(hasTable) + Number(hasRoom) + Number(hasOutside);
    if (activeCount !== 1) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SESSION_XOR_REQUIRED',
        errors: {
          session:
            'Provide exactly one of tableSessionId, roomSessionId, or outsideOrderId.',
        },
      });
    }

    type ConfirmSession = {
      kind: 'table' | 'room' | 'outside';
      id: string;
      businessDate: Date;
      version: number;
      seatingVip: boolean;
      label: string;
    };

    let confirmSession: ConfirmSession;

    if (hasOutside) {
      const outside = await this.prisma.outsideOrder.findFirst({
        where: {
          id: dto.outsideOrderId!,
          branchId: context.branchId!,
        },
      });
      if (!outside) {
        throw new NotFoundException('Outside order not found.');
      }
      if (outside.createdByMembershipId !== context.staffMembershipId) {
        throw new ForbiddenException(
          'This outside order belongs to another waiter.',
        );
      }
      if (outside.closedAt || outside.status === 'CLOSED') {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'ORDER_CLOSED',
          errors: { order: 'This outside order is already closed.' },
        });
      }
      await this.dailyClose.assertBusinessDayNotLocked(
        context.branchId!,
        outside.businessDate,
      );
      if (
        dto.expectedOutsideOrderVersion != null &&
        outside.version !== dto.expectedOutsideOrderVersion
      ) {
        throw new ConflictException({
          status: 409,
          errors: { version: 'stale' },
          expectedVersion: outside.version,
        });
      }
      confirmSession = {
        kind: 'outside',
        id: outside.id,
        businessDate: outside.businessDate,
        version: outside.version,
        seatingVip: false,
        label: `Outside · ${outside.destinationName}`,
      };
    } else if (hasTable) {
      const session = await this.prisma.tableSession.findFirst({
        where: {
          id: dto.tableSessionId!,
          branchId: context.branchId!,
        },
        include: {
          table: { include: { location: true } },
        },
      });
      if (!session) {
        throw new NotFoundException('Table session not found.');
      }
      if (session.primaryWaiterMembershipId !== context.staffMembershipId) {
        throw new ForbiddenException('This table belongs to another waiter.');
      }
      if (session.closedAt || session.status === 'CLOSED') {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'SESSION_CLOSED',
          errors: { session: 'SESSION_CLOSED' },
        });
      }
      await this.dailyClose.assertBusinessDayNotLocked(
        context.branchId!,
        session.businessDate,
      );
      if (!ORDERABLE.includes(session.status)) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'SESSION_NOT_ORDERABLE',
          errors: { session: 'SESSION_NOT_ORDERABLE' },
        });
      }
      if (session.version !== dto.expectedTableSessionVersion) {
        throw new ConflictException({
          status: 409,
          errors: { version: 'stale' },
          expectedVersion: session.version,
        });
      }
      confirmSession = {
        kind: 'table',
        id: session.id,
        businessDate: session.businessDate,
        version: session.version,
        seatingVip: isEffectiveVip(session.table),
        label:
          session.table.displayNumber ?? session.table.displayName ?? 'Table',
      };
    } else {
      const session = await this.prisma.roomSession.findFirst({
        where: {
          id: dto.roomSessionId!,
          branchId: context.branchId!,
        },
        include: {
          hotelRoom: true,
          roomStay: true,
        },
      });
      if (!session) {
        throw new NotFoundException('Room session not found.');
      }
      if (session.primaryWaiterMembershipId !== context.staffMembershipId) {
        throw new ForbiddenException('This room belongs to another waiter.');
      }
      if (session.closedAt || session.status === 'CLOSED') {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'SESSION_CLOSED',
          errors: { session: 'SESSION_CLOSED' },
        });
      }
      if (session.roomStay.status !== 'IN_HOUSE') {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'STAY_NOT_IN_HOUSE',
          errors: { stay: 'STAY_NOT_IN_HOUSE' },
        });
      }
      await this.dailyClose.assertBusinessDayNotLocked(
        context.branchId!,
        session.businessDate,
      );
      if (!ORDERABLE.includes(session.status)) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'SESSION_NOT_ORDERABLE',
          errors: { session: 'SESSION_NOT_ORDERABLE' },
        });
      }
      if (session.version !== dto.expectedRoomSessionVersion) {
        throw new ConflictException({
          status: 409,
          errors: { version: 'stale' },
          expectedVersion: session.version,
        });
      }
      confirmSession = {
        kind: 'room',
        id: session.id,
        businessDate: session.businessDate,
        version: session.version,
        seatingVip: false,
        label: `Room ${session.hotelRoom.roomNumber}`,
      };
    }

    const seatingVip = confirmSession.seatingVip;
    const tenantSettings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: context.tenantId! },
      select: { defaultVipPercent: true },
    });
    const defaultVipPercent = tenantSettings?.defaultVipPercent ?? 0;
    const [priceRules, timeZone] = await Promise.all([
      loadBranchPriceRules(
        this.prisma,
        context.tenantId!,
        context.branchId!,
      ),
      loadBranchTimezone(this.prisma, context.branchId!),
    ]);

    const menuItemIds = [...new Set(dto.items.map((item) => item.menuItemId))];
    const menuItems = await this.prisma.menuItem.findMany({
      where: {
        id: { in: menuItemIds },
        tenantId: context.tenantId!,
        menu: {
          tenantId: context.tenantId!,
          status: 'ACTIVE',
          branchId: context.branchId!,
        },
        ...menuItemAvailableOnBranch(context.branchId!),
      },
      include: {
        station: true,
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
    const menuById = new Map(menuItems.map((item) => [item.id, item]));

    // Aggregate requested qty per menu item for limit checks.
    const requestedByItem = new Map<string, number>();
    for (const line of dto.items) {
      requestedByItem.set(
        line.menuItemId,
        (requestedByItem.get(line.menuItemId) ?? 0) + line.quantity,
      );
    }

    const prepared = dto.items.map((line, index) => {
      const item = menuById.get(line.menuItemId);
      if (!item || item.status !== 'ACTIVE') {
        throw itemError(index, 'MENU_ITEM_NOT_FOUND');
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
        throw itemError(index, 'MENU_ITEM_SOLD_OUT');
      }
      if (
        remainingQty != null &&
        (requestedByItem.get(item.id) ?? 0) > remainingQty
      ) {
        throw itemError(index, 'MENU_ITEM_LIMIT_EXCEEDED');
      }
      if (menuItemMissingStation(item)) {
        throw itemError(index, 'MENU_ITEM_STATION_MISSING');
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
          entry.group.options.some((option) => option.id === optionId),
        );
        const option = assignment?.group.options.find(
          (entry) => entry.id === optionId,
        );
        if (!assignment || !option || option.status !== 'ACTIVE') {
          throw itemError(index, 'MODIFIER_OPTION_INVALID');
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
          (entry) => entry.groupId === assignment.group.id,
        ).length;
        if (count > max || count < min || (required && count === 0)) {
          throw itemError(index, 'REQUIRED_MODIFIER_MISSING');
        }
      }

      return { line, item, selected };
    });

    const branchSettings = await this.prisma.branchSettings.findUnique({
      where: { branchId: context.branchId! },
    });
    const rushBuffer =
      branchSettings?.rushModeEnabled &&
      branchSettings.rushModeBufferMinutes > 0
        ? branchSettings.rushModeBufferMinutes
        : 0;

    const now = new Date();
    const isRoom = confirmSession.kind === 'room';
    const isOutside = confirmSession.kind === 'outside';
    const isTable = confirmSession.kind === 'table';
    const butcheryCategoryId = await this.access.getButcheryCategoryId(
      context.tenantId!,
      context.branchId!,
    );
    const created = await this.prisma.$transaction(async (tx) => {
      const seating = {
        tableSessionId: isTable ? confirmSession.id : null,
        roomSessionId: isRoom ? confirmSession.id : null,
        outsideOrderId: isOutside ? confirmSession.id : null,
      };
      await lockSeat(tx, {
        ...seating,
        branchId: context.branchId!,
        businessDate: confirmSession.businessDate,
      });
      if (
        await tx.bill.findFirst({
          where: { ...seating, branchId: context.branchId! },
        })
      )
        financialConflict('BILL_ALREADY_EXISTS');
      const order = await tx.order.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: confirmSession.businessDate,
          tableSessionId: isTable ? confirmSession.id : null,
          roomSessionId: isRoom ? confirmSession.id : null,
          outsideOrderId: isOutside ? confirmSession.id : null,
          createdByWaiterMembershipId: context.staffMembershipId!,
          waiterShiftSessionId: context.shiftSessionId!,
          status: 'CONFIRMED',
          confirmedAt: now,
          items: {
            create: prepared.map(({ line, item, selected }) => {
              const resolved = resolveUnitPrice({
                currentPrice: item.currentPrice,
                isVip: seatingVip,
                itemVipPercent: item.vipPercent,
                defaultVipPercent,
                rules: priceRules,
                menuItemId: item.id,
                menuCategoryId: item.menuCategoryId,
                now,
                timeZone,
                resolveVip: resolveVipUnitPrice,
              });
              const needsButcher =
                item.requiresPreparation &&
                Boolean(butcheryCategoryId) &&
                item.menuCategoryId === butcheryCategoryId;
              const packaging = !item.requiresPreparation;
              return {
                tenantId: context.tenantId!,
                branchId: context.branchId!,
                businessDate: confirmSession.businessDate,
                tableSessionId: isTable ? confirmSession.id : null,
                roomSessionId: isRoom ? confirmSession.id : null,
                outsideOrderId: isOutside ? confirmSession.id : null,
                menuItemId: item.id,
                itemNameSnapshot: item.name,
                unitPriceSnapshot: resolved.unitPrice,
                priceRuleId: resolved.priceRuleId,
                priceRuleNameSnapshot: resolved.priceRuleName,
                currencyCode: item.currencyCode,
                quantity: line.quantity,
                ...(packaging
                  ? packagingOrderFields(now)
                  : {
                      originalPreparationStationId: item.station!.id,
                      currentPreparationStationId: item.station!.id,
                      stationNameSnapshot: item.station!.name,
                      expectedPrepMinutesSnapshot:
                        (item.expectedPrepMinutes ?? 15) + rushBuffer,
                      state: needsButcher ? 'WAITING_BUTCHER' : 'QUEUED',
                      queuedAt: needsButcher ? null : now,
                    }),
                specialInstruction: line.specialInstruction?.trim() || null,
                confirmedAt: now,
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
              };
            }),
          },
        },
        include: {
          items: {
            include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
            orderBy: { confirmedAt: 'asc' },
          },
        },
      });

      if (isTable) {
        const ticketsOn = await isButcherTicketsEnabledForBranch(
          tx,
          context.branchId!,
        );
        if (ticketsOn) {
          for (const item of order.items) {
            if (item.state !== 'WAITING_BUTCHER' || !item.tableSessionId) {
              continue;
            }
            await createButcherTicketForOrderItem(tx, {
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              businessDate: confirmSession.businessDate,
              orderItemId: item.id,
              source: 'WAITER_TABLE',
              issuedByMembershipId: context.staffMembershipId,
              issuedAt: now,
            });
          }
        }
      }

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

      // Decrement LIMITED remaining qty once per menu item.
      const soldOutByLimit: Array<{
        menuItemId: string;
        name: string;
        stationId: string;
        stationName: string;
      }> = [];
      for (const [menuItemId, qty] of requestedByItem) {
        const menuItem = menuById.get(menuItemId);
        const override = menuItem?.overrides[0];
        if (
          !override ||
          override.state !== 'LIMITED' ||
          override.remainingQty == null
        ) {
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
            errors: { menuItemId: 'MENU_ITEM_LIMIT_EXCEEDED' },
          });
        }
        const updatedOverride = await tx.itemAvailabilityOverride.findUnique({
          where: { id: override.id },
        });
        const next = updatedOverride?.remainingQty ?? 0;
        if (next === 0) {
          await tx.menuItem.update({
            where: { id: menuItemId },
            data: { soldOut: true, version: { increment: 1 } },
          });
          soldOutByLimit.push({
            menuItemId,
            name: menuItem.name,
            stationId: menuItem.station?.id ?? '',
            stationName: menuItem.station?.name ?? PACKAGING_STATION_NAME,
          });
        }
      }

      let sessionStatus = 'ACTIVE_ORDER';
      let sessionVersion = confirmSession.version + 1;

      if (isOutside) {
        // Outside orders don't have table/room sessions
        const updatedOutside = await tx.outsideOrder.update({
          where: { id: confirmSession.id, version: confirmSession.version },
          data: {
            version: { increment: 1 },
          },
        });
        sessionVersion = updatedOutside.version;
      } else if (isRoom) {
        const updatedRoom = await tx.roomSession.update({
          where: { id: confirmSession.id, version: confirmSession.version },
          data: {
            status: 'ACTIVE_ORDER',
            version: { increment: 1 },
          },
        });
        sessionStatus = updatedRoom.status;
        sessionVersion = updatedRoom.version;
      } else {
        const updatedTable = await tx.tableSession.update({
          where: { id: confirmSession.id, version: confirmSession.version },
          data: {
            status: 'ACTIVE_ORDER',
            version: { increment: 1 },
          },
        });
        sessionStatus = updatedTable.status;
        sessionVersion = updatedTable.version;
      }

      const payload: ConfirmOrderResponseDto = {
        orderId: order.id,
        tableSessionId: order.tableSessionId,
        roomSessionId: order.roomSessionId,
        status: order.status,
        confirmedAt: order.confirmedAt,
        businessDate: order.businessDate.toISOString().slice(0, 10),
        createdByWaiterMembershipId: order.createdByWaiterMembershipId,
        items: order.items.map(toItemDto),
        ...(isRoom
          ? {
              roomSession: {
                status: sessionStatus,
                version: sessionVersion,
              },
            }
          : {
              tableSession: {
                status: sessionStatus,
                version: sessionVersion,
              },
            }),
      };

      await this.storeIdempotent(
        tx,
        context,
        CONFIRM_COMMAND,
        key,
        dto,
        payload,
        order.id,
      );
      return { payload, soldOutByLimit, orderItems: order.items };
    });

    for (const row of created.soldOutByLimit) {
      await this.opsNotify.notifyWaiters({
        type: OpsEventType.MENU_ITEM_AVAILABILITY,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `Sold out · ${row.name}`,
        body: `${row.stationName}: remaining limit reached — do not order ${row.name}`,
        relatedEntityType: 'MenuItem',
        relatedEntityId: row.menuItemId,
        payload: {
          menuItemId: row.menuItemId,
          menuItemName: row.name,
          stationId: row.stationId,
          stationName: row.stationName,
          soldOut: true,
          remainingQty: 0,
          state: 'SOLD_OUT',
        },
      });
    }

    // Waiter confirm already queues items — notify stations immediately
    // (sendToKitchen only handles legacy CONFIRMED items).
    const byStation = new Map<string, number>();
    for (const item of created.payload.items) {
      if (!item.stationId) continue;
      byStation.set(item.stationId, (byStation.get(item.stationId) ?? 0) + 1);
    }

    const seatingLabel = confirmSession.label;

    for (const [stationId, count] of byStation) {
      this.opsNotify.broadcast({
        type: OpsEventType.TICKET_QUEUED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `New tickets · ${seatingLabel}`,
        body: `${count} item(s) queued for your station.`,
        rooms: [
          stationRoom(stationId),
          branchRoom(context.branchId!),
          managerRoom(context.branchId!),
        ],
        relatedEntityType: isOutside
          ? 'OutsideOrder'
          : isRoom
            ? 'RoomSession'
            : 'TableSession',
        relatedEntityId: confirmSession.id,
        payload: {
          ...(isOutside
            ? { outsideOrderId: confirmSession.id }
            : isRoom
              ? { roomSessionId: confirmSession.id }
              : { tableSessionId: confirmSession.id }),
          stationId,
          orderId: created.payload.orderId,
          count,
        },
      });
    }

    const unackMinutes = branchSettings?.unacknowledgedAlertMinutes ?? 3;
    for (const item of created.orderItems) {
      if (!item.currentPreparationStationId || item.state === 'SERVED') continue;
      void this.orderSlaQueue
        .scheduleItemTimers({
          orderItemId: item.id,
          tenantId: item.tenantId,
          branchId: item.branchId,
          tableSessionId: item.tableSessionId ?? undefined,
          stationId: item.currentPreparationStationId,
          expectedPrepMinutes: item.expectedPrepMinutesSnapshot ?? 15,
          unacknowledgedMinutes: unackMinutes,
        })
        .catch((err) => {
          this.logger.error(
            `Failed to schedule SLA timers for OrderItem ${item.id}:`,
            err,
          );
        });
    }

    return created.payload;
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

  private requestHash(body: unknown) {
    return createHash('sha256').update(JSON.stringify(body)).digest('hex');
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
    response: ConfirmOrderResponseDto,
    orderId: string,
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
        resourceType: 'order',
        resourceId: orderId,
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
