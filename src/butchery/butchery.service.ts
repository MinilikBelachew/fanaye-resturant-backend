import { InventoryService } from '../inventory/inventory.service';
import { lockItem, cancelCharge } from '../billing/financial-guard';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { businessDateUtc } from '../common/business-date';
import { PrismaService } from '../database/prisma.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import { IdentityContextService } from '../identity/identity-context.service';
import { OpsEventType } from '../realtime/ops-events';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import { createButcherTicketForOrderItem } from './butcher-ticket.util';

function requirePortions(quantity: number | undefined): number {
  if (
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 2147483647
  ) {
    throw new BadRequestException('Quantity must be a positive whole number.');
  }
  return quantity;
}

@Injectable()
export class ButcheryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly inventory: InventoryService,
  ) {}

  private async requireContext(userId: string): Promise<AuthContextDto> {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId || !ctx.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return ctx;
  }

  private async getBranchTimezone(branchId: string): Promise<string> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true },
    });
    return branch?.timezone || 'Africa/Addis_Ababa';
  }

  private async assertButcheryEnabled(branchId: string) {
    const settings = await this.prisma.branchSettings.findUnique({
      where: { branchId },
      select: { butcheryEnabled: true },
    });
    if (!settings?.butcheryEnabled) {
      throw new ForbiddenException(
        'Butchery feature is disabled for this branch. Enable it in Owner Settings.',
      );
    }
  }

  private assertCanOperateButchery(ctx: AuthContextDto) {
    if (!['BUTCHER', 'MANAGER', 'OWNER_ADMIN'].includes(ctx.roleCode)) {
      throw new ForbiddenException(
        'Only Butcher, Manager, or Owner can perform this action.',
      );
    }
    if (!ctx.staffMembershipId) {
      throw new ForbiddenException('Staff membership required.');
    }
  }

  private async getButcheryCategoryId(
    tenantId: string,
    branchId: string,
  ): Promise<string | null> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: { tenantId, entitlementKey: 'BUTCHERY_CATEGORY_BY_BRANCH' },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, string | null> | null) ?? {};
    return map[branchId] ?? null;
  }

  private async getApproveOnlyMembershipIds(
    tenantId: string,
    branchId: string,
  ): Promise<string[]> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId,
        entitlementKey: 'BUTCHERY_APPROVE_ONLY_BY_BRANCH',
      },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, string[]> | null) ?? {};
    const list = map[branchId];
    return Array.isArray(list) ? list.filter(Boolean) : [];
  }

  private async listButcheryStaff(tenantId: string, branchId: string) {
    // Butcher role only — same branch on the role row, or tenant-wide (null branch).
    const rows = await this.prisma.staffRoleAssignment.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        role: { code: 'BUTCHER' },
        membership: { status: 'ACTIVE' },
        OR: [{ branchId }, { branchId: null }],
      },
      select: {
        staffMembershipId: true,
        membership: {
          select: {
            employeeDisplayName: true,
            user: { select: { email: true } },
          },
        },
      },
      orderBy: { grantedAt: 'desc' },
    });
    const seen = new Set<string>();
    const out: Array<{
      membershipId: string;
      name: string;
      email?: string | null;
    }> = [];
    for (const row of rows) {
      if (seen.has(row.staffMembershipId)) continue;
      seen.add(row.staffMembershipId);
      out.push({
        membershipId: row.staffMembershipId,
        name: row.membership.employeeDisplayName,
        email: row.membership.user?.email ?? null,
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  private async assertCanSellButchery(ctx: AuthContextDto) {
    this.assertCanOperateButchery(ctx);
    // Managers / owners always sell + approve
    if (['MANAGER', 'OWNER_ADMIN'].includes(ctx.roleCode)) return;
    const approveOnly = await this.getApproveOnlyMembershipIds(
      ctx.tenantId!,
      ctx.branchId!,
    );
    if (ctx.staffMembershipId && approveOnly.includes(ctx.staffMembershipId)) {
      throw new ForbiddenException(
        'This butcher is set to Approve only — cannot record sales or send kitchen orders. Change this in Owner Settings → Butchery.',
      );
    }
  }

  private async upsertBranchEntitlementMap(
    tenantId: string,
    userId: string,
    entitlementKey: string,
    branchId: string,
    value: Prisma.InputJsonValue | null,
  ) {
    const existingRow = await this.prisma.tenantEntitlement.findFirst({
      where: { tenantId, entitlementKey },
      orderBy: { createdAt: 'desc' },
    });
    const prevMap =
      (existingRow?.valueJson as Record<
        string,
        Prisma.InputJsonValue | null
      > | null) ?? {};
    const nextMap = {
      ...prevMap,
      [branchId]: value,
    } as Prisma.InputJsonObject;
    if (existingRow) {
      await this.prisma.tenantEntitlement.update({
        where: { id: existingRow.id },
        data: { valueJson: nextMap, changedByUserId: userId },
      });
    } else {
      await this.prisma.tenantEntitlement.create({
        data: {
          tenantId,
          entitlementKey,
          valueJson: nextMap,
          effectiveFrom: new Date(),
          changedByUserId: userId,
        },
      });
    }
  }

  async getSettings(userId: string, branchId?: string) {
    const ctx = await this.requireContext(userId);
    const targetBranchId = branchId || ctx.branchId!;
    const [
      settings,
      butcheryCategoryId,
      categories,
      approveOnlyMembershipIds,
      butchers,
    ] = await Promise.all([
      this.prisma.branchSettings.findUnique({
        where: { branchId: targetBranchId },
        select: { butcheryEnabled: true, butcherTicketsEnabled: true },
      }),
      this.getButcheryCategoryId(ctx.tenantId!, targetBranchId),
      this.prisma.menuCategory.findMany({
        where: {
          tenantId: ctx.tenantId!,
          status: 'ACTIVE',
          menu: { branchId: targetBranchId },
        },
        select: { id: true, name: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.getApproveOnlyMembershipIds(ctx.tenantId!, targetBranchId),
      this.listButcheryStaff(ctx.tenantId!, targetBranchId),
    ]);

    const isManagerOrOwner = ['MANAGER', 'OWNER_ADMIN', 'FNB_MANAGER'].includes(
      ctx.roleCode,
    );
    const isApproveOnly =
      Boolean(ctx.staffMembershipId) &&
      approveOnlyMembershipIds.includes(ctx.staffMembershipId!);
    const canSell = isManagerOrOwner || !isApproveOnly;

    return {
      branchId: targetBranchId,
      butcheryEnabled: settings?.butcheryEnabled ?? false,
      butcherTicketsEnabled: settings?.butcherTicketsEnabled ?? false,
      butcheryCategoryId,
      categories,
      approveOnlyMembershipIds,
      butchers,
      canSell,
      isApproveOnly: !isManagerOrOwner && isApproveOnly,
    };
  }

  async updateSettings(
    userId: string,
    dto: {
      branchId?: string;
      butcheryEnabled?: boolean;
      butcherTicketsEnabled?: boolean;
      butcheryCategoryId?: string | null;
      approveOnlyMembershipIds?: string[];
    },
  ) {
    const ctx = await this.requireContext(userId);
    if (!['OWNER_ADMIN', 'MANAGER', 'FNB_MANAGER'].includes(ctx.roleCode)) {
      throw new ForbiddenException(
        'Only Owner, Manager, or F&B Manager can update Butchery settings.',
      );
    }
    const targetBranchId = dto.branchId || ctx.branchId!;
    const branch = await this.prisma.branch.findFirst({
      where: { id: targetBranchId, tenantId: ctx.tenantId! },
      select: { id: true },
    });
    if (!branch) throw new NotFoundException('Branch not found.');

    let butcheryEnabled = false;
    let butcherTicketsEnabled = false;
    if (
      dto.butcheryEnabled !== undefined ||
      dto.butcherTicketsEnabled !== undefined
    ) {
      const updated = await this.prisma.branchSettings.upsert({
        where: { branchId: targetBranchId },
        create: {
          branchId: targetBranchId,
          tenantId: ctx.tenantId!,
          butcheryEnabled: Boolean(dto.butcheryEnabled ?? false),
          butcherTicketsEnabled: Boolean(dto.butcherTicketsEnabled ?? false),
          updatedByMembershipId: ctx.staffMembershipId ?? null,
        },
        update: {
          ...(dto.butcheryEnabled !== undefined
            ? { butcheryEnabled: Boolean(dto.butcheryEnabled) }
            : {}),
          ...(dto.butcherTicketsEnabled !== undefined
            ? { butcherTicketsEnabled: Boolean(dto.butcherTicketsEnabled) }
            : {}),
          updatedByMembershipId: ctx.staffMembershipId ?? null,
        },
        select: { butcheryEnabled: true, butcherTicketsEnabled: true },
      });
      butcheryEnabled = updated.butcheryEnabled;
      butcherTicketsEnabled = updated.butcherTicketsEnabled;
    } else {
      const existing = await this.prisma.branchSettings.findUnique({
        where: { branchId: targetBranchId },
        select: { butcheryEnabled: true, butcherTicketsEnabled: true },
      });
      butcheryEnabled = existing?.butcheryEnabled ?? false;
      butcherTicketsEnabled = existing?.butcherTicketsEnabled ?? false;
    }

    if (dto.butcheryCategoryId !== undefined) {
      await this.upsertBranchEntitlementMap(
        ctx.tenantId!,
        userId,
        'BUTCHERY_CATEGORY_BY_BRANCH',
        targetBranchId,
        dto.butcheryCategoryId || null,
      );
    }

    if (dto.approveOnlyMembershipIds !== undefined) {
      const butcherStaff = await this.listButcheryStaff(
        ctx.tenantId!,
        targetBranchId,
      );
      const allowed = new Set(butcherStaff.map((b) => b.membershipId));
      const cleaned = Array.from(
        new Set(
          dto.approveOnlyMembershipIds
            .map((id) => String(id).trim())
            .filter((id) => allowed.has(id)),
        ),
      );
      await this.upsertBranchEntitlementMap(
        ctx.tenantId!,
        userId,
        'BUTCHERY_APPROVE_ONLY_BY_BRANCH',
        targetBranchId,
        cleaned,
      );
    }

    const [butcheryCategoryId, approveOnlyMembershipIds, butchers] =
      await Promise.all([
        this.getButcheryCategoryId(ctx.tenantId!, targetBranchId),
        this.getApproveOnlyMembershipIds(ctx.tenantId!, targetBranchId),
        this.listButcheryStaff(ctx.tenantId!, targetBranchId),
      ]);

    return {
      branchId: targetBranchId,
      butcheryEnabled,
      butcherTicketsEnabled,
      butcheryCategoryId,
      approveOnlyMembershipIds,
      butchers,
    };
  }

  async listMenuItems(userId: string) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    const butcheryCategoryId = await this.getButcheryCategoryId(
      ctx.tenantId!,
      ctx.branchId!,
    );

    const items = await this.prisma.menuItem.findMany({
      where: {
        tenantId: ctx.tenantId!,
        soldOut: false,
        status: 'ACTIVE',
        menu: { branchId: ctx.branchId! },
        ...(butcheryCategoryId ? { menuCategoryId: butcheryCategoryId } : {}),
      },
      include: {
        category: { select: { name: true } },
        station: { select: { id: true, name: true, code: true } },
        imageFile: { select: { path: true } },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    return {
      data: items.map((item) => ({
        id: item.id,
        name: item.name,
        amharicName: null,
        price: Number(item.currentPrice),
        currencyCode: item.currencyCode,
        categoryName: item.category?.name ?? null,
        preparationStationId: item.preparationStationId,
        stationName: item.station?.name ?? null,
        stationCode: item.station?.code ?? null,
        imagePath: item.imageFile?.path ?? null,
        imageKey: item.imageKey ?? null,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // Flow 1: Takeaway Meat Sale + Second-Person Approval (No Cashier)
  // ---------------------------------------------------------------------------

  async listTakeawaySales(userId: string, pageRaw?: number, limitRaw?: number) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    const tz = await this.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);
    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 25));
    const where = {
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      businessDate: today,
    };

    const [total, sales] = await Promise.all([
      this.prisma.butcherySale.count({ where }),
      this.prisma.butcherySale.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: sales.map((s) => ({
        id: s.id,
        saleNumber: s.saleNumber,
        menuItemId: s.menuItemId,
        itemName: s.itemNameSnapshot,
        items: s.itemsSnapshot,
        quantity: s.quantity,
        unitPrice: s.unitPrice == null ? null : Number(s.unitPrice),
        weightKg: s.weightKg == null ? null : Number(s.weightKg),
        unitPricePerKg:
          s.unitPricePerKg == null ? null : Number(s.unitPricePerKg),
        totalAmount: Number(s.totalAmount),
        currencyCode: s.currencyCode,
        paymentMethod: s.paymentMethod,
        transferChannel: s.transferChannel,
        transferReference: s.transferReference,
        receiptImageUrl: s.receiptImageUrl,
        note: s.note,
        status: s.status,
        createdByMembershipId: s.createdByMembershipId,
        createdByName: s.createdByNameSnapshot,
        approvedByMembershipId: s.approvedByMembershipId,
        approvedByName: s.approvedByNameSnapshot,
        approvedAt: s.approvedAt,
        rejectionReason: s.rejectionReason,
        createdAt: s.createdAt,
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  private async orderLines(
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
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    await this.assertCanSellButchery(ctx);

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

    const tz = await this.getBranchTimezone(ctx.branchId!);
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
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    this.assertCanOperateButchery(ctx);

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
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    this.assertCanOperateButchery(ctx);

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
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    await this.assertCanSellButchery(ctx);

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

    const tz = await this.getBranchTimezone(ctx.branchId!);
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

  async listKitchenOrders(userId: string, pageRaw?: number, limitRaw?: number) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    const tz = await this.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);
    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 25));

    const butcherMemberships = await this.prisma.staffRoleAssignment.findMany({
      where: {
        branchId: ctx.branchId!,
        role: { code: 'BUTCHER' },
        status: 'ACTIVE',
      },
      select: { staffMembershipId: true },
    });
    const butcherIds = new Set(
      butcherMemberships.map((m) => m.staffMembershipId),
    );
    if (ctx.staffMembershipId) butcherIds.add(ctx.staffMembershipId);

    const where = {
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      businessDate: today,
      roomSessionId: null,
      outsideOrderId: null,
      OR: [
        { tableSessionId: null },
        {
          createdByWaiterMembershipId: {
            in: Array.from(butcherIds),
          },
        },
      ],
    };

    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        include: {
          createdBy: { select: { employeeDisplayName: true } },
          tableSession: {
            include: {
              table: { select: { displayName: true, displayNumber: true } },
            },
          },
          items: {
            include: {
              butcherTicket: {
                select: {
                  ticketNumber: true,
                  issuedAt: true,
                  printedAt: true,
                  source: true,
                },
              },
            },
          },
        },
        orderBy: { confirmedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: orders.map((o) => ({
        orderId: o.id,
        confirmedAt: o.confirmedAt,
        createdByName: o.createdBy.employeeDisplayName,
        tableSessionId: o.tableSessionId,
        tableDisplayName: o.tableSession?.table
          ? (o.tableSession.table.displayNumber ??
            o.tableSession.table.displayName)
          : null,
        items: o.items.map((i) => ({
          orderItemId: i.id,
          itemName: i.itemNameSnapshot,
          quantity: i.quantity,
          unitPrice: Number(i.unitPriceSnapshot),
          state: i.state,
          stationName: i.stationNameSnapshot,
          specialInstruction: i.specialInstruction,
          ticketNumber: i.butcherTicket?.ticketNumber ?? null,
          ticketIssuedAt: i.butcherTicket?.issuedAt ?? null,
          ticketPrintedAt: i.butcherTicket?.printedAt ?? null,
          ticketSource: i.butcherTicket?.source ?? null,
        })),
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async listUnclaimedOrders(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
  ) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    const tz = await this.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);
    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 25));

    const where = {
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      businessDate: today,
      tableSessionId: null,
      roomSessionId: null,
      outsideOrderId: null,
      status: { not: 'CANCELLED' },
    };

    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        include: {
          createdBy: { select: { employeeDisplayName: true } },
          items: {
            include: {
              butcherTicket: {
                select: {
                  ticketNumber: true,
                  issuedAt: true,
                  printedAt: true,
                  source: true,
                },
              },
            },
          },
        },
        orderBy: { confirmedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: orders
        .filter((o) => o.items.length > 0)
        .map((o) => {
          const ticketNumbers = o.items
            .map((i) => i.butcherTicket?.ticketNumber)
            .filter((n): n is number => n != null);
          const primaryTicket = ticketNumbers[0];
          return {
            orderId: o.id,
            shortCode:
              primaryTicket != null
                ? `#${primaryTicket}`
                : `#${o.id.slice(0, 4).toUpperCase()}`,
            ticketNumbers,
            confirmedAt: o.confirmedAt,
            createdByName: o.createdBy.employeeDisplayName,
            totalAmount: o.items.reduce(
              (sum, i) => sum + Number(i.unitPriceSnapshot) * i.quantity,
              0,
            ),
            items: o.items.map((i) => ({
              orderItemId: i.id,
              itemName: i.itemNameSnapshot,
              quantity: i.quantity,
              unitPrice: Number(i.unitPriceSnapshot),
              state: i.state,
              stationName: i.stationNameSnapshot,
              specialInstruction: i.specialInstruction,
              ticketNumber: i.butcherTicket?.ticketNumber ?? null,
              ticketIssuedAt: i.butcherTicket?.issuedAt ?? null,
            })),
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

  async listTableMeatJobs(userId: string) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    this.assertCanOperateButchery(ctx);

    const tz = await this.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);

    const items = await this.prisma.orderItem.findMany({
      where: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        businessDate: today,
        state: 'WAITING_BUTCHER',
        cancelledAt: null,
        tableSessionId: { not: null },
      },
      include: {
        tableSession: {
          include: {
            table: {
              select: { displayName: true, displayNumber: true },
            },
          },
        },
        order: {
          include: {
            createdBy: { select: { employeeDisplayName: true } },
          },
        },
        butcherTicket: {
          select: {
            ticketNumber: true,
            issuedAt: true,
            printedAt: true,
            source: true,
          },
        },
      },
      orderBy: { confirmedAt: 'asc' },
      take: 100,
    });

    const settings = await this.prisma.branchSettings.findUnique({
      where: { branchId: ctx.branchId! },
      select: { butcherTicketsEnabled: true },
    });

    return {
      butcherTicketsEnabled: settings?.butcherTicketsEnabled ?? false,
      data: items.map((item) => ({
        orderItemId: item.id,
        orderId: item.orderId,
        itemName: item.itemNameSnapshot,
        quantity: item.quantity,
        specialInstruction: item.specialInstruction,
        confirmedAt: item.confirmedAt,
        version: item.version,
        tableDisplayName: item.tableSession?.table.displayNumber
          ? `Table ${item.tableSession.table.displayNumber}`
          : (item.tableSession?.table.displayName ?? 'Table'),
        waiterName: item.order.createdBy?.employeeDisplayName ?? 'Waiter',
        stationName: item.stationNameSnapshot,
        ticketNumber: item.butcherTicket?.ticketNumber ?? null,
        ticketIssuedAt: item.butcherTicket?.issuedAt ?? null,
        ticketPrintedAt: item.butcherTicket?.printedAt ?? null,
        ticketSource: item.butcherTicket?.source ?? null,
      })),
    };
  }

  async issueMeatTicket(userId: string, orderItemId: string) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    this.assertCanOperateButchery(ctx);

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
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    this.assertCanOperateButchery(ctx);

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

  async listWaiterMeatTickets(userId: string) {
    const ctx = await this.requireContext(userId);
    if (
      ![
        'WAITER',
        'DISPATCHER',
        'MANAGER',
        'OWNER_ADMIN',
        'FNB_MANAGER',
        'BUTCHER',
      ].includes(ctx.roleCode)
    ) {
      throw new ForbiddenException('Not allowed to view butcher tickets.');
    }

    const tz = await this.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);

    const active = {
      cancelledAt: null,
      state: { in: ['WAITING_BUTCHER', 'QUEUED', 'IN_PREP', 'READY'] },
    };
    const tickets = await this.prisma.butcherTicket.findMany({
      where: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        businessDate: today,
        OR: [
          { orderItem: active },
          {
            source: 'CUSTOMER_WALKUP',
            orderItem: {
              order: { items: { some: { ...active, butcherTicket: null } } },
            },
          },
        ],
      },
      include: {
        orderItem: {
          include: {
            tableSession: {
              include: {
                table: {
                  select: { displayName: true, displayNumber: true },
                },
              },
            },
            order: {
              include: {
                items: {
                  where: active,
                  select: {
                    id: true,
                    itemNameSnapshot: true,
                    quantity: true,
                    state: true,
                    specialInstruction: true,
                    confirmedAt: true,
                    butcherTicket: { select: { id: true } },
                  },
                },
                createdBy: { select: { employeeDisplayName: true } },
              },
            },
          },
        },
      },
      orderBy: { ticketNumber: 'asc' },
      take: 200,
    });

    return {
      data: tickets.map((t) => {
        const lines = t.orderItem.order.items
          .filter(
            (i) =>
              i.id === t.orderItemId ||
              (t.source === 'CUSTOMER_WALKUP' && !i.butcherTicket),
          )
          .map((i) => ({
            orderItemId: i.id,
            itemName: i.itemNameSnapshot,
            quantity: i.quantity,
            state: i.state,
            specialInstruction: i.specialInstruction,
          }));
        return {
          lines,
          ticketNumber: t.ticketNumber,
          issuedAt: t.issuedAt,
          printedAt: t.printedAt,
          source: t.source,
          orderItemId: t.orderItemId,
          orderId: t.orderItem.orderId,
          itemName: t.orderItem.itemNameSnapshot,
          quantity: t.orderItem.quantity,
          state: t.orderItem.state,
          confirmedAt: t.orderItem.confirmedAt,
          specialInstruction: t.orderItem.specialInstruction,
          tableDisplayName: t.orderItem.tableSession?.table.displayNumber
            ? `Table ${t.orderItem.tableSession.table.displayNumber}`
            : (t.orderItem.tableSession?.table.displayName ?? '—'),
          waiterName:
            t.orderItem.order.createdBy?.employeeDisplayName ?? 'Waiter',
        };
      }),
    };
  }

  async markMeatReady(userId: string, orderItemId: string) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    this.assertCanOperateButchery(ctx);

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
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    this.assertCanOperateButchery(ctx);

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
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);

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

  private formatHandoverRow(h: {
    id: string;
    businessDate: Date;
    amount: Prisma.Decimal | number | string;
    note: string | null;
    status: string;
    handedOverAt: Date;
    confirmedAt: Date | null;
    handedOverBy: { employeeDisplayName: string } | null;
    receivedBy: { employeeDisplayName: string } | null;
  }) {
    return {
      id: h.id,
      businessDate: h.businessDate.toISOString().slice(0, 10),
      amount: Math.round(Number(h.amount || 0) * 100) / 100,
      note: h.note,
      status: h.status,
      handedOverByName: h.handedOverBy?.employeeDisplayName ?? null,
      receivedByName: h.receivedBy?.employeeDisplayName ?? null,
      handedOverAt: h.handedOverAt.toISOString(),
      confirmedAt: h.confirmedAt ? h.confirmedAt.toISOString() : null,
    };
  }

  async getCashSummary(userId: string, query?: { from?: string; to?: string }) {
    const ctx = await this.requireContext(userId);
    const settings = await this.prisma.branchSettings.findUnique({
      where: { branchId: ctx.branchId! },
      select: { butcheryEnabled: true },
    });
    const enabled = Boolean(settings?.butcheryEnabled);
    const tz = await this.getBranchTimezone(ctx.branchId!);
    const defaultDay = businessDateUtc(new Date(), tz);
    const defaultYmd = defaultDay.toISOString().slice(0, 10);

    const fromYmd =
      query?.from && /^\d{4}-\d{2}-\d{2}$/.test(query.from.trim())
        ? query.from.trim()
        : defaultYmd;
    const toYmd =
      query?.to && /^\d{4}-\d{2}-\d{2}$/.test(query.to.trim())
        ? query.to.trim()
        : fromYmd;

    const fromDate = new Date(`${fromYmd}T00:00:00.000Z`);
    const toDate = new Date(`${toYmd}T00:00:00.000Z`);
    const rangeStart = fromDate <= toDate ? fromDate : toDate;
    const rangeEnd = fromDate <= toDate ? toDate : fromDate;

    if (!enabled) {
      return {
        data: {
          enabled: false,
          range: {
            from: rangeStart.toISOString().slice(0, 10),
            to: rangeEnd.toISOString().slice(0, 10),
            approvedCash: 0,
            approvedTransfer: 0,
            approvedCount: 0,
            pendingCount: 0,
            rejectedCount: 0,
            transferByChannel: [],
          },
          drawer: {
            allTimeApprovedCash: 0,
            confirmedHandoverTotal: 0,
            pendingHandoverTotal: 0,
            cashInDrawer: 0,
          },
          handovers: [],
        },
      };
    }

    const [rangeSales, allApprovedCashAgg, allHandovers, visibleHandovers] =
      await Promise.all([
        this.prisma.butcherySale.findMany({
          where: {
            tenantId: ctx.tenantId!,
            branchId: ctx.branchId!,
            businessDate: { gte: rangeStart, lte: rangeEnd },
          },
          select: {
            status: true,
            paymentMethod: true,
            transferChannel: true,
            totalAmount: true,
          },
        }),
        this.prisma.butcherySale.aggregate({
          where: {
            tenantId: ctx.tenantId!,
            branchId: ctx.branchId!,
            status: 'APPROVED',
            paymentMethod: 'CASH',
          },
          _sum: { totalAmount: true },
        }),
        this.prisma.butcheryCashHandover.findMany({
          where: {
            tenantId: ctx.tenantId!,
            branchId: ctx.branchId!,
          },
          select: { status: true, amount: true },
        }),
        this.prisma.butcheryCashHandover.findMany({
          where: {
            tenantId: ctx.tenantId!,
            branchId: ctx.branchId!,
            OR: [
              { businessDate: { gte: rangeStart, lte: rangeEnd } },
              { status: 'PENDING' },
            ],
          },
          include: {
            handedOverBy: { select: { employeeDisplayName: true } },
            receivedBy: { select: { employeeDisplayName: true } },
          },
          orderBy: { handedOverAt: 'desc' },
          take: 50,
        }),
      ]);

    let approvedCash = 0;
    let approvedTransfer = 0;
    let approvedCount = 0;
    let pendingCount = 0;
    let rejectedCount = 0;
    const channelMap = new Map<
      string,
      { channel: string; count: number; total: number }
    >();

    for (const s of rangeSales) {
      const amt = Number(s.totalAmount || 0);
      if (s.status === 'APPROVED') {
        approvedCount++;
        if (s.paymentMethod === 'CASH') {
          approvedCash += amt;
        } else {
          approvedTransfer += amt;
          const ch = (s.transferChannel || 'BANK').toUpperCase();
          const prev = channelMap.get(ch) ?? {
            channel: ch,
            count: 0,
            total: 0,
          };
          prev.count += 1;
          prev.total = Math.round((prev.total + amt) * 100) / 100;
          channelMap.set(ch, prev);
        }
      } else if (s.status === 'PENDING_APPROVAL') {
        pendingCount++;
      } else if (s.status === 'REJECTED') {
        rejectedCount++;
      }
    }

    const allTimeApprovedCash = Number(
      allApprovedCashAgg._sum.totalAmount || 0,
    );
    const confirmedHandoverTotal = allHandovers
      .filter((h) => h.status === 'CONFIRMED')
      .reduce((sum, h) => sum + Number(h.amount || 0), 0);
    const pendingHandoverTotal = allHandovers
      .filter((h) => h.status === 'PENDING')
      .reduce((sum, h) => sum + Number(h.amount || 0), 0);
    const cashInDrawer = Math.max(
      0,
      allTimeApprovedCash - confirmedHandoverTotal - pendingHandoverTotal,
    );

    const round2 = (n: number) => Math.round(n * 100) / 100;

    return {
      data: {
        enabled: true,
        range: {
          from: rangeStart.toISOString().slice(0, 10),
          to: rangeEnd.toISOString().slice(0, 10),
          approvedCash: round2(approvedCash),
          approvedTransfer: round2(approvedTransfer),
          approvedCount,
          pendingCount,
          rejectedCount,
          transferByChannel: Array.from(channelMap.values()),
        },
        drawer: {
          allTimeApprovedCash: round2(allTimeApprovedCash),
          confirmedHandoverTotal: round2(confirmedHandoverTotal),
          pendingHandoverTotal: round2(pendingHandoverTotal),
          cashInDrawer: round2(cashInDrawer),
        },
        handovers: visibleHandovers.map((h) => this.formatHandoverRow(h)),
      },
    };
  }

  async createCashHandover(
    userId: string,
    dto: { amount: number; note?: string },
  ) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    this.assertCanOperateButchery(ctx);

    const amount = Math.round(Number(dto.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Handover amount must be greater than 0.');
    }

    const tz = await this.getBranchTimezone(ctx.branchId!);
    const today = businessDateUtc(new Date(), tz);

    const created = await this.prisma.butcheryCashHandover.create({
      data: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        businessDate: today,
        amount: new Prisma.Decimal(amount.toFixed(2)),
        note: dto.note?.trim() || null,
        status: 'PENDING',
        handedOverByMembershipId: ctx.staffMembershipId!,
      },
      include: {
        handedOverBy: { select: { employeeDisplayName: true } },
        receivedBy: { select: { employeeDisplayName: true } },
      },
    });

    this.opsNotify.broadcast({
      type: OpsEventType.CASH_DROP_PENDING,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'ATTENTION',
      title: 'Butchery Cash Handover Pending',
      body: `${created.handedOverBy?.employeeDisplayName || 'Butcher'} handed over ETB ${amount.toFixed(2)} for cashier confirmation.`,
      relatedEntityType: 'ButcheryCashHandover',
      relatedEntityId: created.id,
      payload: { handoverId: created.id, amount },
    });

    return { data: this.formatHandoverRow(created) };
  }

  async confirmCashHandover(userId: string, handoverId: string) {
    const ctx = await this.requireContext(userId);
    await this.assertButcheryEnabled(ctx.branchId!);
    if (!['OWNER_ADMIN', 'MANAGER', 'CASHIER'].includes(ctx.roleCode)) {
      throw new ForbiddenException(
        'Only Cashier, Manager, or Owner can confirm butchery cash handovers.',
      );
    }

    const existing = await this.prisma.butcheryCashHandover.findFirst({
      where: {
        id: handoverId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
    });
    if (!existing) {
      throw new NotFoundException('Butchery cash handover not found.');
    }
    if (existing.status === 'CONFIRMED') {
      throw new ConflictException('Butchery cash handover already confirmed.');
    }

    const updated = await this.prisma.butcheryCashHandover.update({
      where: { id: existing.id },
      data: {
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        receivedByMembershipId: ctx.staffMembershipId ?? null,
      },
      include: {
        handedOverBy: { select: { employeeDisplayName: true } },
        receivedBy: { select: { employeeDisplayName: true } },
      },
    });

    this.opsNotify.broadcast({
      type: OpsEventType.CASH_DROP_RESOLVED,
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId!,
      severity: 'INFO',
      title: 'Butchery Cash Handover Confirmed',
      body: `Confirmed receipt of ETB ${Number(updated.amount).toFixed(2)}.`,
      relatedEntityType: 'ButcheryCashHandover',
      relatedEntityId: updated.id,
      payload: { handoverId: updated.id, status: 'CONFIRMED' },
    });

    return { data: this.formatHandoverRow(updated) };
  }
}
