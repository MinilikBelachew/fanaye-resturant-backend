import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { businessDateUtc } from '../../common/business-date';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { ButcheryAccessService } from '../access/butchery-access.service';
import { createButcherTicketForOrderItem } from '../butcher-ticket.util';
import { requirePortions } from '../shared/butchery-shared';

@Injectable()
export class ButcherySalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly access: ButcheryAccessService,
  ) {}

  async orderLines(
    ctx: AuthContextDto,
    dto: {
      menuItemId?: string;
      quantity?: number;
      note?: string;
      items?: Array<{ menuItemId: string; quantity: number; note?: string }>;
    },
  ) {
    const raw =
      dto.items ??
      (dto.menuItemId
        ? [
            {
              menuItemId: dto.menuItemId,
              quantity: dto.quantity,
              note: dto.note,
            },
          ]
        : []);
    if (!Array.isArray(raw) || !raw.length)
      throw new BadRequestException('Add at least one meat item.');
    const lines = raw.map((line) => {
      if (
        !line ||
        typeof line.menuItemId !== 'string' ||
        !line.menuItemId ||
        (line.note != null && typeof line.note !== 'string')
      )
        throw new BadRequestException('Invalid order line.');
      return {
        menuItemId: line.menuItemId,
        quantity: requirePortions(line.quantity),
        note: line.note?.trim() || null,
      };
    });
    const menuItems = await this.prisma.menuItem.findMany({
      where: {
        id: { in: lines.map((line) => line.menuItemId) },
        tenantId: ctx.tenantId!,
        menu: { branchId: ctx.branchId! },
        status: 'ACTIVE',
        soldOut: false,
      },
      include: { station: true },
    });
    const menuMap = new Map(menuItems.map((item) => [item.id, item]));
    return lines.map((line) => {
      const menuItem = menuMap.get(line.menuItemId);
      if (!menuItem) throw new NotFoundException('Menu item unavailable.');
      if (menuItem.currencyCode !== menuItems[0].currencyCode)
        throw new BadRequestException('Mixed currencies are not supported.');
      return {
        ...line,
        menuItem,
        unitPrice: new Prisma.Decimal(menuItem.currentPrice),
      };
    });
  }

  async createTakeawaySale(
    userId: string,
    dto: {
      menuItemId?: string;
      quantity?: number;
      items?: Array<{ menuItemId: string; quantity: number; note?: string }>;
      paymentMethod: 'CASH' | 'TRANSFER';
      transferChannel?: string;
      transferReference?: string;
      receiptImageUrl?: string;
      note?: string;
    },
  ) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    await this.access.assertCanSellButchery(ctx);

    const lines = await this.orderLines(ctx, dto);
    if (!['CASH', 'TRANSFER'].includes(dto.paymentMethod)) {
      throw new BadRequestException('Payment method must be CASH or TRANSFER.');
    }

    const single = lines.length === 1 ? lines[0] : null;
    const quantity = requirePortions(
      lines.reduce((sum, line) => sum + line.quantity, 0),
    );
    const itemsSnapshot = lines.map(
      ({ menuItem, unitPrice, quantity, note }) => ({
        menuItemId: menuItem.id,
        itemName: menuItem.name,
        unitPrice: unitPrice.toFixed(2),
        quantity,
        note,
      }),
    );
    const summary = lines
      .map((line) => line.quantity + ' x ' + line.menuItem.name)
      .join(', ');

    const tz = await this.access.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);
    const countToday = await this.prisma.butcherySale.count({
      where: { branchId: ctx.branchId!, businessDate: today },
    });
    const saleNumber = `BCH-${String(countToday + 1).padStart(3, '0')}`;

    const total = lines.reduce(
      (sum, line) => sum.plus(line.unitPrice.mul(line.quantity)),
      new Prisma.Decimal(0),
    );

    const sellerName = ctx.displayName || 'Butcher';
    const created = await this.prisma.butcherySale.create({
      data: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        businessDate: today,
        saleNumber,
        menuItemId: single?.menuItem.id ?? null,
        itemNameSnapshot: single?.menuItem.name ?? summary.slice(0, 180),
        itemsSnapshot,
        quantity,
        unitPrice: single?.unitPrice ?? null,
        totalAmount: total,
        currencyCode: lines[0].menuItem.currencyCode,
        paymentMethod: dto.paymentMethod,
        transferChannel:
          dto.paymentMethod === 'TRANSFER'
            ? dto.transferChannel?.trim().toLowerCase() || null
            : null,
        transferReference:
          dto.paymentMethod === 'TRANSFER'
            ? dto.transferReference?.trim() || null
            : null,
        receiptImageUrl:
          dto.paymentMethod === 'TRANSFER'
            ? dto.receiptImageUrl?.trim() || null
            : null,
        note: dto.note?.trim() || null,
        status: 'PENDING_APPROVAL',
        createdByMembershipId: ctx.staffMembershipId!,
        createdByNameSnapshot: sellerName,
      },
    });

    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_QUEUED,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'INFO',
      title: `Butchery Takeaway · ${saleNumber}`,
      body: `${sellerName} recorded ${summary} (${total.toFixed(2)} ETB) — awaiting 2nd approval.`,
      relatedEntityType: 'ButcherySale',
      relatedEntityId: created.id,
      payload: { butcherySaleId: created.id, status: created.status },
    });

    return {
      data: {
        id: created.id,
        saleNumber: created.saleNumber,
        status: created.status,
        totalAmount: Number(created.totalAmount),
      },
    };
  }

  async approveTakeawaySale(userId: string, saleId: string) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    this.access.assertCanOperateButchery(ctx);

    const sale = await this.prisma.butcherySale.findFirst({
      where: {
        id: saleId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
    });
    if (!sale) throw new NotFoundException('Takeaway meat sale not found.');
    if (sale.status !== 'PENDING_APPROVAL') {
      throw new ConflictException(`Sale is already ${sale.status}.`);
    }
    if (sale.createdByMembershipId === ctx.staffMembershipId) {
      throw new ForbiddenException(
        'Maker-checker rule: a second butcher or manager must approve this sale.',
      );
    }

    const updated = await this.prisma.butcherySale.update({
      where: { id: sale.id },
      data: {
        status: 'APPROVED',
        approvedByMembershipId: ctx.staffMembershipId!,
        approvedByNameSnapshot: ctx.displayName || 'Approver',
        approvedAt: new Date(),
      },
    });

    return { data: { id: updated.id, status: updated.status } };
  }

  async rejectTakeawaySale(userId: string, saleId: string, reason?: string) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    this.access.assertCanOperateButchery(ctx);

    const sale = await this.prisma.butcherySale.findFirst({
      where: {
        id: saleId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
    });
    if (!sale) throw new NotFoundException('Takeaway meat sale not found.');
    if (sale.status !== 'PENDING_APPROVAL') {
      throw new ConflictException(`Sale is already ${sale.status}.`);
    }
    if (sale.createdByMembershipId === ctx.staffMembershipId) {
      throw new ForbiddenException(
        'A second butcher or manager must reject this sale.',
      );
    }

    const updated = await this.prisma.butcherySale.update({
      where: { id: sale.id },
      data: {
        status: 'REJECTED',
        approvedByMembershipId: ctx.staffMembershipId!,
        approvedByNameSnapshot: ctx.displayName || 'Approver',
        approvedAt: new Date(),
        rejectionReason: reason?.trim() || 'Rejected by approver',
      },
    });

    return { data: { id: updated.id, status: updated.status } };
  }

  // ---------------------------------------------------------------------------
  // Flow 2: Dine-In Meat -> Kitchen (Unassigned Order) -> Waiter Claims to Table
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Flow 2: Dine-In Meat -> Kitchen (Unassigned Order) -> Waiter Claims to Table
  // ---------------------------------------------------------------------------

  async createKitchenOrder(
    userId: string,
    dto: {
      menuItemId?: string;
      quantity?: number;
      note?: string;
      items?: Array<{
        menuItemId: string;
        quantity: number;
        note?: string;
      }>;
    },
  ) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    await this.access.assertCanSellButchery(ctx);

    const lines = await this.orderLines(ctx, dto);
    const fallbackStation = await this.prisma.preparationStation.findFirst({
      where: { branchId: ctx.branchId!, status: 'ACTIVE' },
      orderBy: { sortOrder: 'asc' },
    });

    let shiftSessionId = ctx.shiftSessionId;
    if (!shiftSessionId) {
      const openShift = await this.prisma.shiftSession.findFirst({
        where: {
          branchId: ctx.branchId!,
          staffMembershipId: ctx.staffMembershipId!,
          state: 'OPEN',
        },
        orderBy: { clockInAt: 'desc' },
      });
      shiftSessionId = openShift?.id ?? null;
    }
    if (!shiftSessionId) {
      const anyBranchShift = await this.prisma.shiftSession.findFirst({
        where: { branchId: ctx.branchId!, state: 'OPEN' },
        orderBy: { clockInAt: 'desc' },
      });
      shiftSessionId = anyBranchShift?.id ?? null;
    }
    if (!shiftSessionId) {
      throw new ForbiddenException(
        'Please clock in to start a shift before sending meat to the kitchen.',
      );
    }

    const tz = await this.access.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);
    const now = new Date();

    let totalAmount = new Prisma.Decimal(0);
    const itemCreates: Prisma.OrderItemCreateWithoutOrderInput[] = [];

    for (const line of lines) {
      const { menuItem, unitPrice } = line;
      const station = menuItem.station ?? fallbackStation;
      if (!station) {
        throw new BadRequestException('No active kitchen station found.');
      }

      totalAmount = totalAmount.plus(unitPrice.mul(line.quantity));

      itemCreates.push({
        tenant: { connect: { id: ctx.tenantId! } },
        branch: { connect: { id: ctx.branchId! } },
        businessDate: today,
        menuItem: { connect: { id: menuItem.id } },
        itemNameSnapshot: menuItem.name,
        unitPriceSnapshot: unitPrice,
        currencyCode: menuItem.currencyCode,
        quantity: line.quantity,
        originalStation: { connect: { id: station.id } },
        currentStation: { connect: { id: station.id } },
        stationNameSnapshot: station.name,
        expectedPrepMinutesSnapshot: menuItem.expectedPrepMinutes,
        specialInstruction: line.note?.trim() || null,
        state: 'QUEUED',
        confirmedAt: now,
        queuedAt: now,
      });
    }

    const { order, tickets } = await this.prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          tenantId: ctx.tenantId!,
          branchId: ctx.branchId!,
          businessDate: today,
          tableSessionId: null,
          roomSessionId: null,
          outsideOrderId: null,
          createdByWaiterMembershipId: ctx.staffMembershipId!,
          waiterShiftSessionId: shiftSessionId,
          status: 'CONFIRMED',
          confirmedAt: now,
          items: {
            create: itemCreates,
          },
        },
        include: { items: true },
      });

      // Inside / Kitchen walk-up: always issue a numbered ticket so waiter can claim to a table.
      const issued: Array<{
        orderItemId: string;
        ticketNumber: number;
        issuedAt: Date;
      }> = [];
      // One customer slip for the entire order, linked to its first line.
      const item = created.items[0];
      if (item) {
        const ticket = await createButcherTicketForOrderItem(tx, {
          tenantId: ctx.tenantId!,
          branchId: ctx.branchId!,
          businessDate: today,
          orderItemId: item.id,
          source: 'CUSTOMER_WALKUP',
          issuedByMembershipId: ctx.staffMembershipId,
          issuedAt: now,
        });
        issued.push({
          orderItemId: item.id,
          ticketNumber: ticket.ticketNumber,
          issuedAt: ticket.issuedAt,
        });
      }

      return { order: created, tickets: issued };
    });

    const summaryLabel = order.items
      .map((i) => i.quantity + ' x ' + i.itemNameSnapshot)
      .join(', ');
    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_QUEUED,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'INFO',
      title: `Butchery -> Kitchen`,
      body: `${ctx.displayName || 'Butcher'} sent ${summaryLabel} to kitchen.`,
      relatedEntityType: 'Order',
      relatedEntityId: order.id,
      payload: {
        orderId: order.id,
        unclaimed: true,
        ticketNumbers: tickets.map((t) => t.ticketNumber),
      },
    });

    return {
      data: {
        orderId: order.id,
        itemName: summaryLabel,
        totalAmount: Number(totalAmount),
        stationName: order.items[0]?.stationNameSnapshot ?? 'Kitchen',
        tickets,
      },
    };
  }
}
