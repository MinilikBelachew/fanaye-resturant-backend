import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../../casl/casl.service';
import { DailyCloseService } from '../../daily-close/daily-close.service';
import { PrismaService } from '../../database/prisma.service';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { managerRoom, stationRoom, branchRoom } from '../../realtime/ops-rooms';
import { resolveWaiterFloorAccess } from '../../common/waiter-floor-access';
import {
  createButcherTicketForOrderItem,
  isButcherTicketsEnabledForBranch,
} from '../../butchery/butcher-ticket.util';
import { ServedOrderItemDto } from '../dto/order-response.dto';
import { OrdersAccessService } from '../access/orders-access.service';
import { ORDER_ROLES, READY_STATE } from '../shared/orders.constants';

@Injectable()
export class OrdersItemsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly dailyClose: DailyCloseService,
    private readonly casl: CaslService,
    private readonly access: OrdersAccessService,
  ) {}

  async markServed(
    userId: string,
    orderItemId: string,
    expectedVersion: number,
  ): Promise<ServedOrderItemDto> {
    const context = await this.access.requireBranch(userId);
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }
    this.casl.assertCan(
      context,
      'serve',
      'Order',
      'Only the waiter can mark this served.',
    );
    let acting = context;
    if (ORDER_ROLES.includes(context.roleCode)) {
      acting = (await resolveWaiterFloorAccess(this.prisma, context)).context;
    }

    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: acting.branchId! },
      include: {
        tableSession: true,
        roomSession: true,
        outsideOrder: true,
      },
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    const ownerMembershipId =
      item.tableSession?.primaryWaiterMembershipId ??
      item.roomSession?.primaryWaiterMembershipId ??
      item.outsideOrder?.createdByMembershipId ??
      null;
    if (
      ORDER_ROLES.includes(context.roleCode) &&
      ownerMembershipId !== context.staffMembershipId
    ) {
      throw new ForbiddenException('This is not your seating.');
    }
    if (item.state !== READY_STATE) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_ITEM_STATE',
        errors: { state: item.state },
      });
    }
    if (item.version !== expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: item.version,
      });
    }

    const updated = await this.prisma.orderItem.update({
      where: { id: item.id },
      data: {
        state: 'SERVED',
        servedAt: new Date(),
        version: { increment: 1 },
      },
    });

    return {
      orderItemId: updated.id,
      state: updated.state,
      servedAt: updated.servedAt!,
      version: updated.version,
    };
  }

  async sendToKitchen(
    userId: string,
    tableSessionId: string,
    orderId?: string,
  ): Promise<{ success: boolean; count: number; message: string }> {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'send_kitchen',
      'Order',
      'Only staff can send orders to kitchen.',
    );

    const session = await this.prisma.tableSession.findFirst({
      where: {
        id: tableSessionId,
        branchId: context.branchId!,
      },
    });

    if (!session) {
      throw new NotFoundException('Table session not found.');
    }

    if (session.closedAt || session.status === 'CLOSED') {
      throw new UnprocessableEntityException('Table session is closed.');
    }

    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      session.businessDate,
    );

    const filter: Prisma.OrderItemWhereInput = {
      tableSessionId,
      branchId: context.branchId!,
      cancelledAt: null,
      state: 'CONFIRMED',
      ...(orderId ? { orderId } : {}),
    };

    const confirmedItems = await this.prisma.orderItem.findMany({
      where: filter,
    });

    if (confirmedItems.length === 0) {
      return {
        success: true,
        count: 0,
        message: 'All items are already in kitchen queue or served.',
      };
    }

    const now = new Date();
    const butcheryCategoryId = await this.access.getButcheryCategoryId(
      context.tenantId!,
      context.branchId!,
    );
    const menuIds = [
      ...new Set(
        confirmedItems
          .map((i) => i.menuItemId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const menuCats =
      menuIds.length > 0
        ? await this.prisma.menuItem.findMany({
            where: { id: { in: menuIds } },
            select: {
              id: true,
              menuCategoryId: true,
              requiresPreparation: true,
            },
          })
        : [];
    const catByMenu = new Map(menuCats.map((m) => [m.id, m.menuCategoryId]));
    const prepByMenu = new Map(
      menuCats.map((m) => [m.id, m.requiresPreparation]),
    );

    await this.prisma.$transaction(async (tx) => {
      const ticketsOn = await isButcherTicketsEnabledForBranch(
        tx,
        context.branchId!,
      );
      for (const item of confirmedItems) {
        const packaging =
          item.menuItemId != null && prepByMenu.get(item.menuItemId) === false;
        const needsButcher =
          !packaging &&
          Boolean(butcheryCategoryId) &&
          item.menuItemId != null &&
          catByMenu.get(item.menuItemId) === butcheryCategoryId;
        await tx.orderItem.update({
          where: { id: item.id },
          data: packaging
            ? {
                state: 'SERVED',
                servedAt: now,
                queuedAt: null,
                version: { increment: 1 },
              }
            : {
                state: needsButcher ? 'WAITING_BUTCHER' : 'QUEUED',
                queuedAt: needsButcher ? null : now,
                version: { increment: 1 },
              },
        });
        if (needsButcher && ticketsOn && item.tableSessionId) {
          await createButcherTicketForOrderItem(tx, {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            businessDate: item.businessDate,
            orderItemId: item.id,
            source: 'WAITER_TABLE',
            issuedByMembershipId: context.staffMembershipId,
            issuedAt: now,
          });
        }
      }

      await tx.tableSession.update({
        where: { id: session.id },
        data: {
          status: 'ACTIVE_ORDER',
          version: { increment: 1 },
        },
      });
    });

    const byStation = new Map<string, number>();
    for (const item of confirmedItems) {
      const key = item.currentPreparationStationId;
      if (!key) continue;
      byStation.set(key, (byStation.get(key) ?? 0) + 1);
    }

    const table = await this.prisma.diningTable.findUnique({
      where: { id: session.tableId },
      select: { displayName: true, displayNumber: true },
    });
    const tableLabel = table?.displayNumber ?? table?.displayName ?? 'Table';

    for (const [stationId, count] of byStation) {
      this.opsNotify.broadcast({
        type: OpsEventType.TICKET_QUEUED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `New tickets · ${tableLabel}`,
        body: `${count} item(s) queued for your station.`,
        rooms: [
          stationRoom(stationId),
          branchRoom(context.branchId!),
          managerRoom(context.branchId!),
        ],
        relatedEntityType: 'TableSession',
        relatedEntityId: session.id,
        payload: {
          tableSessionId: session.id,
          stationId,
          count,
        },
      });
    }

    return {
      success: true,
      count: confirmedItems.length,
      message: `Sent ${confirmedItems.length} item(s) to kitchen stations!`,
    };
  }
}
