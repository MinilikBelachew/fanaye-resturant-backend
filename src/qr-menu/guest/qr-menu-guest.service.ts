import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { branchRoom, managerRoom, stationRoom } from '../../realtime/ops-rooms';
import { GuestOrderDto, GuestOrderResponseDto } from '../dto/guest-order.dto';
import {
  ServiceRequestDto,
  ServiceRequestResponseDto,
} from '../dto/service-request.dto';
import { InventoryService } from '../../inventory/inventory.service';
import {
  menuItemAvailableOnBranch,
  menuItemMissingStation,
  packagingOrderFields,
} from '../../menu/shared/menu-item-prep';

@Injectable()
export class QrMenuGuestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly inventory: InventoryService,
  ) {}

  async submitGuestOrder(
    slug: string,
    tableId: string,
    dto: GuestOrderDto,
  ): Promise<GuestOrderResponseDto> {
    const site = await this.prisma.tenantSite.findUnique({
      where: { slug },
      include: {
        tenant: true,
      },
    });

    if (!site) throw new NotFoundException('Restaurant site not found.');
    const tenant = site.tenant;

    const siteBranchFilter = site.branchId
      ? { branchId: site.branchId }
      : {};

    let table = await this.prisma.diningTable.findFirst({
      where: { id: tableId, tenantId: tenant.id, ...siteBranchFilter },
      include: { branch: true },
    });
    if (!table) {
      table = await this.prisma.diningTable.findFirst({
        where: {
          displayNumber: tableId,
          tenantId: tenant.id,
          ...siteBranchFilter,
        },
        include: { branch: true },
      });
    }
    if (!table) throw new NotFoundException('Table not found.');

    const branch = table.branch;

    const config = (site.qrMenuConfigJson as Record<string, unknown>) || {};
    const autoSendToKitchen = config.autoSendToKitchen !== false;
    if (config.allowGuestOrders === false) {
      throw new BadRequestException(
        'Guest ordering is currently disabled for this location. Please call a waiter to order.',
      );
    }

    // Resolve waiter to attribute order/session to
    let waiterMembershipId = table.assignedWaiterMembershipId;
    let waiterShiftSessionId: string | null = null;

    if (waiterMembershipId) {
      const activeShift = await this.prisma.shiftSession.findFirst({
        where: {
          staffMembershipId: waiterMembershipId,
          state: 'OPEN',
        },
        orderBy: { clockInAt: 'desc' },
      });
      waiterShiftSessionId = activeShift?.id ?? null;
    }

    // If table has no assigned waiter or shift, fallback to any active waiter on shift
    if (!waiterShiftSessionId) {
      const activeShift = await this.prisma.shiftSession.findFirst({
        where: {
          branchId: branch.id,
          state: 'OPEN',
          membership: {
            status: 'ACTIVE',
            roleAssignments: {
              some: { role: { code: 'WAITER' } },
            },
          },
        },
        include: { membership: true },
        orderBy: { clockInAt: 'desc' },
      });

      if (activeShift) {
        waiterMembershipId = activeShift.staffMembershipId;
        waiterShiftSessionId = activeShift.id;
      }
    }

    if (!waiterMembershipId || !waiterShiftSessionId) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'NO_WAITER_ON_SHIFT',
        message:
          'No waiter is currently on shift. Please call staff to place your order.',
      });
    }

    // Fetch or create table session
    let session = await this.prisma.tableSession.findFirst({
      where: {
        tableId: table.id,
        status: { in: ['OPEN', 'ACTIVE_ORDER', 'BILL_REQUESTED'] },
        closedAt: null,
      },
    });

    const now = new Date();
    if (!session) {
      session = await this.prisma.tableSession.create({
        data: {
          tenantId: tenant.id,
          branchId: branch.id,
          tableId: table.id,
          businessDate: now,
          primaryWaiterMembershipId: waiterMembershipId,
          primaryWaiterShiftSessionId: waiterShiftSessionId,
          guestCount: dto.customerCount ?? 2,
          status: 'ACTIVE_ORDER',
          openedAt: now,
        },
      });

      await this.prisma.diningTable.update({
        where: { id: table.id },
        data: { status: 'OCCUPIED' },
      });
    }

    // Validate and prepare items — this branch's menu + stations only
    const itemIds = [...new Set(dto.items.map((i) => i.menuItemId))];
    const items = await this.prisma.menuItem.findMany({
      where: {
        id: { in: itemIds },
        tenantId: tenant.id,
        menu: { branchId: branch.id, status: 'ACTIVE' },
        ...menuItemAvailableOnBranch(branch.id),
      },
      include: {
        station: true,
        modifiers: {
          include: {
            group: {
              include: { options: true },
            },
          },
        },
      },
    });

    const itemsMap = new Map(items.map((i) => [i.id, i]));
    let maxPrepMin = 12;

    const preparedOrderLines = dto.items.map((entry, idx) => {
      const item = itemsMap.get(entry.menuItemId);
      if (!item || item.status !== 'ACTIVE') {
        throw new BadRequestException(`Item #${idx + 1} is not available.`);
      }
      if (item.soldOut) {
        throw new BadRequestException(`"${item.name}" is currently sold out.`);
      }
      if (menuItemMissingStation(item)) {
        throw new BadRequestException(
          `"${item.name}" is unavailable — its prep station is offline.`,
        );
      }
      if (item.expectedPrepMinutes && item.expectedPrepMinutes > maxPrepMin) {
        maxPrepMin = item.expectedPrepMinutes;
      }

      // Modifier options
      const optIds = (entry.modifiers ?? []).map((m) => m.modifierOptionId);
      const selected: Array<{
        groupId: string;
        groupName: string;
        optionId: string;
        optionName: string;
        priceDelta: Prisma.Decimal;
        currencyCode: string;
      }> = [];

      for (const optId of optIds) {
        for (const modAssign of item.modifiers) {
          const opt = modAssign.group.options.find((o) => o.id === optId);
          if (opt && opt.status === 'ACTIVE') {
            selected.push({
              groupId: modAssign.group.id,
              groupName: modAssign.group.name,
              optionId: opt.id,
              optionName: opt.name,
              priceDelta: opt.priceDelta,
              currencyCode: opt.currencyCode,
            });
          }
        }
      }

      return {
        line: entry,
        item,
        selected,
      };
    });

    // Execute order creation in transaction
    const createdOrder = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          tenantId: tenant.id,
          branchId: branch.id,
          businessDate: session.businessDate,
          tableSessionId: session.id,
          createdByWaiterMembershipId: waiterMembershipId!,
          waiterShiftSessionId: waiterShiftSessionId!,
          status: 'CONFIRMED',
          confirmedAt: now,
          items: {
            create: preparedOrderLines.map(({ line, item, selected }) => ({
              tenantId: tenant.id,
              branchId: branch.id,
              businessDate: session.businessDate,
              tableSessionId: session.id,
              menuItemId: item.id,
              itemNameSnapshot: item.name,
              unitPriceSnapshot: item.currentPrice,
              currencyCode: item.currencyCode,
              quantity: line.quantity,
              ...(!item.requiresPreparation
                ? packagingOrderFields(now)
                : {
                    originalPreparationStationId: item.station!.id,
                    currentPreparationStationId: item.station!.id,
                    stationNameSnapshot: item.station!.name,
                    expectedPrepMinutesSnapshot: item.expectedPrepMinutes,
                    state: autoSendToKitchen ? 'QUEUED' : 'CONFIRMED',
                    queuedAt: autoSendToKitchen ? now : null,
                  }),
              specialInstruction:
                line.comment?.trim() || dto.notes?.trim() || null,
              confirmedAt: now,
              modifiers: {
                create: selected.map((entry, sortOrder) => ({
                  tenantId: tenant.id,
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
        include: { items: true },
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
          waiterMembershipId ?? null,
        );
      }

      await tx.tableSession.update({
        where: { id: session.id },
        data: {
          status: 'ACTIVE_ORDER',
          version: { increment: 1 },
        },
      });

      // Emit waiter notification
      if (waiterMembershipId) {
        const notifTitle = autoSendToKitchen
          ? `QR Order at ${table.displayName}`
          : `📱 Guest QR Order · ${table.displayName}`;
        const notifBody = autoSendToKitchen
          ? `Guest ordered ${dto.items.length} item(s) from table QR code (Sent to kitchen).`
          : `Guest ordered ${dto.items.length} item(s) from table QR code. Please review and send to kitchen.`;

        const notif = await tx.notification.create({
          data: {
            tenantId: tenant.id,
            branchId: branch.id,
            recipientStaffMembershipId: waiterMembershipId,
            type: 'GUEST_ORDER_PLACED',
            severity: autoSendToKitchen ? 'INFO' : 'ATTENTION',
            title: notifTitle,
            body: notifBody,
            payloadJson: {
              tableId: table.id,
              orderId: order.id,
              sessionId: session.id,
              autoSendToKitchen,
            },
          },
        });
        return { order, notificationId: notif.id };
      }

      return { order, notificationId: null as string | null };
    });

    if (waiterMembershipId && createdOrder.notificationId) {
      await this.opsNotify.notify({
        type: OpsEventType.GUEST_ORDER_PLACED,
        tenantId: tenant.id,
        branchId: branch.id,
        severity: autoSendToKitchen ? 'INFO' : 'ATTENTION',
        title: autoSendToKitchen
          ? `QR Order at ${table.displayName}`
          : `Guest QR Order · ${table.displayName}`,
        body: autoSendToKitchen
          ? `Guest ordered ${dto.items.length} item(s) from table QR code (Sent to kitchen).`
          : `Guest ordered ${dto.items.length} item(s) from table QR code. Please review and send to kitchen.`,
        recipientMembershipId: waiterMembershipId,
        relatedEntityType: 'Order',
        relatedEntityId: createdOrder.order.id,
        notificationId: createdOrder.notificationId,
        payload: {
          tableId: table.id,
          orderId: createdOrder.order.id,
          sessionId: session.id,
          autoSendToKitchen,
        },
      });
    }

    if (autoSendToKitchen) {
      const queued = await this.prisma.orderItem.findMany({
        where: { orderId: createdOrder.order.id, state: 'QUEUED' },
        select: { currentPreparationStationId: true },
      });
      const stations = new Set(
        queued
          .map((item) => item.currentPreparationStationId)
          .filter((id): id is string => Boolean(id)),
      );
      for (const stationId of stations) {
        this.opsNotify.broadcast({
          type: OpsEventType.TICKET_QUEUED,
          tenantId: tenant.id,
          branchId: branch.id,
          severity: 'ATTENTION',
          title: `QR tickets · ${table.displayName}`,
          body: 'New guest order items queued.',
          rooms: [
            stationRoom(stationId),
            branchRoom(branch.id),
            managerRoom(branch.id),
          ],
          relatedEntityType: 'Order',
          relatedEntityId: createdOrder.order.id,
          payload: {
            tableSessionId: session.id,
            stationId,
            orderId: createdOrder.order.id,
          },
        });
      }
    }

    return {
      orderId: createdOrder.order.id,
      tableSessionId: session.id,
      status: createdOrder.order.status,
      itemCount: dto.items.reduce((s, i) => s + i.quantity, 0),
      estimatedWaitMinutes: maxPrepMin,
      message: autoSendToKitchen
        ? 'Your order has been sent to the kitchen!'
        : 'Your order has been received! Your server is reviewing it now.',
    };
  }

  async submitServiceRequest(
    slug: string,
    tableId: string,
    dto: ServiceRequestDto,
  ): Promise<ServiceRequestResponseDto> {
    const site = await this.prisma.tenantSite.findUnique({
      where: { slug },
      include: {
        tenant: true,
      },
    });

    if (!site) throw new NotFoundException('Restaurant site not found.');
    const tenant = site.tenant;

    const siteBranchFilter = site.branchId
      ? { branchId: site.branchId }
      : {};

    let table = await this.prisma.diningTable.findFirst({
      where: { id: tableId, tenantId: tenant.id, ...siteBranchFilter },
      include: { branch: true },
    });
    if (!table) {
      table = await this.prisma.diningTable.findFirst({
        where: {
          displayNumber: tableId,
          tenantId: tenant.id,
          ...siteBranchFilter,
        },
        include: { branch: true },
      });
    }
    if (!table) throw new NotFoundException('Table not found.');

    const branch = table.branch;

    let waiterId = table.assignedWaiterMembershipId;
    if (!waiterId) {
      const session = await this.prisma.tableSession.findFirst({
        where: { tableId: table.id, closedAt: null },
      });
      waiterId = session?.primaryWaiterMembershipId ?? null;
    }

    if (!waiterId) {
      const activeWaiter = await this.prisma.tenantStaffMembership.findFirst({
        where: {
          tenantId: tenant.id,
          status: 'ACTIVE',
          roleAssignments: { some: { role: { code: 'WAITER' } } },
        },
      });
      waiterId = activeWaiter?.id ?? null;
    }

    if (waiterId) {
      const titleMap: Record<string, string> = {
        CALL_WAITER: `🔔 Call Waiter · ${table.displayName}`,
        REQUEST_WATER: `💧 Water / Napkins · ${table.displayName}`,
        REQUEST_BILL: `🧾 Bill Request · ${table.displayName}`,
        EXTRA_NAPKINS: `🧻 Extra Napkins · ${table.displayName}`,
        ASSISTANCE: `🙋 Service Needed · ${table.displayName}`,
      };

      const body = dto.comment
        ? `${dto.comment}${dto.paymentMethod ? ' (Payment: ' + dto.paymentMethod + ')' : ''}`
        : dto.paymentMethod
          ? `Requested payment via ${dto.paymentMethod}`
          : `Guest requested assistance at ${table.displayName}`;

      const notif = await this.prisma.notification.create({
        data: {
          tenantId: tenant.id,
          branchId: branch.id,
          recipientStaffMembershipId: waiterId,
          type: dto.type,
          severity: dto.type === 'REQUEST_BILL' ? 'URGENT' : 'ATTENTION',
          title: titleMap[dto.type] ?? `Service Alert · ${table.displayName}`,
          body,
          payloadJson: {
            tableId: table.id,
            requestType: dto.type,
            paymentMethod: dto.paymentMethod,
          },
        },
      });

      await this.opsNotify.notify({
        type: OpsEventType.GUEST_SERVICE_REQUEST,
        tenantId: tenant.id,
        branchId: branch.id,
        severity: dto.type === 'REQUEST_BILL' ? 'URGENT' : 'ATTENTION',
        title: titleMap[dto.type] ?? `Service Alert · ${table.displayName}`,
        body,
        recipientMembershipId: waiterId,
        notificationId: notif.id,
        relatedEntityType: 'DiningTable',
        relatedEntityId: table.id,
        payload: {
          tableId: table.id,
          requestType: dto.type,
          paymentMethod: dto.paymentMethod,
        },
      });
    }

    return {
      success: true,
      message:
        dto.type === 'REQUEST_BILL'
          ? 'Your waiter has been notified to bring the bill.'
          : 'Your waiter has been notified and will be with you shortly.',
      requestedAt: new Date().toISOString(),
    };
  }
}
