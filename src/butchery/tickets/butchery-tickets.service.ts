import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InventoryService } from '../../inventory/inventory.service';
import { lockItem, cancelCharge } from '../../billing/financial-guard';
import { PrismaService } from '../../database/prisma.service';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { ButcheryAccessService } from '../access/butchery-access.service';
import { createButcherTicketForOrderItem } from '../butcher-ticket.util';

@Injectable()
export class ButcheryTicketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly inventory: InventoryService,
    private readonly access: ButcheryAccessService,
  ) {}

  async issueMeatTicket(userId: string, orderItemId: string) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    this.access.assertCanOperateButchery(ctx);

    const item = await this.prisma.orderItem.findFirst({
      where: {
        id: orderItemId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        cancelledAt: null,
      },
      include: {
        butcherTicket: {
          select: {
            ticketNumber: true,
            issuedAt: true,
            printedAt: true,
            source: true,
          },
        },
        tableSession: {
          include: {
            table: { select: { displayName: true, displayNumber: true } },
          },
        },
      },
    });
    if (!item) throw new NotFoundException('Meat job not found.');
    const hasTicket = Boolean(item.butcherTicket);
    // New tickets only while queued/waiting; reprint always allowed if ticket exists.
    if (
      !hasTicket &&
      item.state !== 'WAITING_BUTCHER' &&
      item.state !== 'QUEUED'
    ) {
      throw new ConflictException(
        `Cannot issue ticket while item is ${item.state}.`,
      );
    }

    const settings = await this.prisma.branchSettings.findUnique({
      where: { branchId: ctx.branchId! },
      select: { butcherTicketsEnabled: true },
    });
    const waiterTicketsOn = settings?.butcherTicketsEnabled ?? false;
    // Unassigned Inside/Kitchen meat is always CUSTOMER_WALKUP (waiter claims later).
    const source = !item.tableSessionId
      ? 'CUSTOMER_WALKUP'
      : waiterTicketsOn
        ? 'WAITER_TABLE'
        : 'CUSTOMER_WALKUP';

    // Customer walk-up / Inside-Kitchen print always allowed. Waiter-table auto path uses setting ON;
    // issuing/reprinting an existing waiter job is always allowed for butcher.
    const ticket = await this.prisma.$transaction(async (tx) => {
      return createButcherTicketForOrderItem(tx, {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        businessDate: item.businessDate,
        orderItemId: item.id,
        source: item.butcherTicket
          ? (item.butcherTicket.source as 'WAITER_TABLE' | 'CUSTOMER_WALKUP')
          : source,
        issuedByMembershipId: ctx.staffMembershipId,
      });
    });

    const tableDisplayName = item.tableSession?.table.displayNumber
      ? `Table ${item.tableSession.table.displayNumber}`
      : (item.tableSession?.table.displayName ?? null);

    return {
      data: {
        orderItemId: item.id,
        ticketNumber: ticket.ticketNumber,
        issuedAt: ticket.issuedAt,
        printedAt: ticket.printedAt,
        source: ticket.source,
        itemName: item.itemNameSnapshot,
        tableDisplayName,
      },
    };
  }

  async markMeatTicketPrinted(userId: string, orderItemId: string) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    this.access.assertCanOperateButchery(ctx);

    const ticket = await this.prisma.butcherTicket.findFirst({
      where: {
        orderItemId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
    });
    if (!ticket) throw new NotFoundException('Ticket not found.');

    const updated = await this.prisma.butcherTicket.update({
      where: { id: ticket.id },
      data: { printedAt: new Date() },
      select: {
        ticketNumber: true,
        issuedAt: true,
        printedAt: true,
        orderItemId: true,
      },
    });

    return { data: updated };
  }

  async markMeatReady(userId: string, orderItemId: string) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    this.access.assertCanOperateButchery(ctx);

    const item = await this.prisma.orderItem.findFirst({
      where: {
        id: orderItemId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
      include: {
        tableSession: {
          include: {
            table: { select: { displayName: true, displayNumber: true } },
          },
        },
      },
    });
    if (!item) throw new NotFoundException('Meat job not found.');
    if (item.state !== 'WAITING_BUTCHER') {
      throw new ConflictException(`Item is already ${item.state}.`);
    }

    const now = new Date();
    const updated = await this.prisma.orderItem.update({
      where: { id: item.id },
      data: {
        state: 'QUEUED',
        queuedAt: now,
        version: { increment: 1 },
      },
    });

    const tableLabel = item.tableSession?.table.displayNumber
      ? `Table ${item.tableSession.table.displayNumber}`
      : (item.tableSession?.table.displayName ?? 'Table');

    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_QUEUED,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'INFO',
      title: `Meat ready · ${tableLabel}`,
      body: `${item.itemNameSnapshot} released to kitchen by ${ctx.displayName || 'Butcher'}.`,
      relatedEntityType: 'OrderItem',
      relatedEntityId: item.id,
      payload: { orderItemId: item.id, state: 'QUEUED' },
    });

    return {
      data: {
        orderItemId: updated.id,
        state: updated.state,
        queuedAt: updated.queuedAt,
      },
    };
  }

  async markMeatCantFulfill(
    userId: string,
    orderItemId: string,
    reason?: string,
  ) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    this.access.assertCanOperateButchery(ctx);

    const item = await this.prisma.orderItem.findFirst({
      where: {
        id: orderItemId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
      include: {
        tableSession: {
          include: {
            table: { select: { displayName: true, displayNumber: true } },
          },
        },
      },
    });
    if (!item) throw new NotFoundException('Meat job not found.');
    if (item.state !== 'WAITING_BUTCHER') {
      throw new ConflictException(`Item is already ${item.state}.`);
    }

    const note = reason?.trim() || 'Butcher cannot fulfill';
    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      await lockItem(tx, item.id, item.version);
      await cancelCharge(tx, item.id, ctx.staffMembershipId!, note);
      await this.inventory.reverseForOrderItem(tx, item, ctx.staffMembershipId);
      return tx.orderItem.update({
        where: { id: item.id, version: item.version },
        data: {
          state: 'CANCELLED',
          cancelledAt: now,
          cancelledByMembershipId: ctx.staffMembershipId!,
          cancellationReason: note,
          version: { increment: 1 },
        },
      });
    });

    const tableLabel = item.tableSession?.table.displayNumber
      ? `Table ${item.tableSession.table.displayNumber}`
      : (item.tableSession?.table.displayName ?? 'Table');

    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_QUEUED,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'ATTENTION',
      title: `Meat unavailable · ${tableLabel}`,
      body: `${item.itemNameSnapshot}: ${note}`,
      relatedEntityType: 'OrderItem',
      relatedEntityId: item.id,
      payload: { orderItemId: item.id, state: 'CANCELLED' },
    });

    return {
      data: {
        orderItemId: updated.id,
        state: updated.state,
        cancellationReason: updated.cancellationReason,
      },
    };
  }

  async claimOrderToTable(
    userId: string,
    orderId: string,
    tableSessionId: string,
  ) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);

    const session = await this.prisma.tableSession.findFirst({
      where: {
        id: tableSessionId,
        branchId: ctx.branchId!,
        tenantId: ctx.tenantId!,
        closedAt: null,
      },
      include: { table: true },
    });
    if (!session) {
      throw new NotFoundException('Open table session not found.');
    }
    if (!['OPEN', 'ACTIVE_ORDER'].includes(session.status)) {
      throw new ConflictException(
        `Cannot claim meat order onto table with status ${session.status}.`,
      );
    }

    const claimed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.order.updateMany({
        where: {
          id: orderId,
          branchId: ctx.branchId!,
          tableSessionId: null,
          roomSessionId: null,
          outsideOrderId: null,
        },
        data: { tableSessionId: session.id },
      });
      if (updated.count === 0) {
        throw new ConflictException(
          'This meat order was already claimed by another table.',
        );
      }
      await tx.orderItem.updateMany({
        where: { orderId },
        data: { tableSessionId: session.id },
      });
      if (session.status === 'OPEN') {
        await tx.tableSession.update({
          where: { id: session.id },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      }
      return true;
    });

    const tableLabel =
      session.table?.displayNumber ?? session.table?.displayName ?? 'Table';
    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_QUEUED,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'INFO',
      title: `Meat Order Claimed -> ${tableLabel}`,
      body: `Unclaimed meat order linked to ${tableLabel}.`,
      relatedEntityType: 'TableSession',
      relatedEntityId: session.id,
      payload: { orderId, tableSessionId: session.id },
    });

    return {
      data: {
        claimed,
        orderId,
        tableSessionId: session.id,
        tableDisplayName: tableLabel,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Flow 3: Butchery Cash Drawer & Handover to Manager / Owner
  // ---------------------------------------------------------------------------
}
