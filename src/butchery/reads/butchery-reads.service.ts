import { ForbiddenException, Injectable } from '@nestjs/common';
import { businessDateUtc } from '../../common/business-date';
import { PrismaService } from '../../database/prisma.service';
import { ButcheryAccessService } from '../access/butchery-access.service';
import { formatHandoverRow } from '../shared/butchery-shared';

@Injectable()
export class ButcheryReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ButcheryAccessService,
  ) {}

  async getSettings(userId: string, branchId?: string) {
    const ctx = await this.access.requireContext(userId);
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
      this.access.getButcheryCategoryId(ctx.tenantId!, targetBranchId),
      this.prisma.menuCategory.findMany({
        where: {
          tenantId: ctx.tenantId!,
          status: 'ACTIVE',
          menu: { branchId: targetBranchId },
        },
        select: { id: true, name: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.access.getApproveOnlyMembershipIds(ctx.tenantId!, targetBranchId),
      this.access.listButcheryStaff(ctx.tenantId!, targetBranchId),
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

  async listMenuItems(userId: string) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    const butcheryCategoryId = await this.access.getButcheryCategoryId(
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

  // ---------------------------------------------------------------------------
  // Flow 1: Takeaway Meat Sale + Second-Person Approval (No Cashier)
  // ---------------------------------------------------------------------------

  async listTakeawaySales(userId: string, pageRaw?: number, limitRaw?: number) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    const tz = await this.access.getBranchTimezone(ctx.branchId!);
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

  async listKitchenOrders(userId: string, pageRaw?: number, limitRaw?: number) {
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    const tz = await this.access.getBranchTimezone(ctx.branchId!);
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
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    const tz = await this.access.getBranchTimezone(ctx.branchId!);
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
    const ctx = await this.access.requireContext(userId);
    await this.access.assertButcheryEnabled(ctx.branchId!);
    this.access.assertCanOperateButchery(ctx);

    const tz = await this.access.getBranchTimezone(ctx.branchId!);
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

  async listWaiterMeatTickets(userId: string) {
    const ctx = await this.access.requireContext(userId);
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

    const tz = await this.access.getBranchTimezone(ctx.branchId!);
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

  async getCashSummary(userId: string, query?: { from?: string; to?: string }) {
    const ctx = await this.access.requireContext(userId);
    const settings = await this.prisma.branchSettings.findUnique({
      where: { branchId: ctx.branchId! },
      select: { butcheryEnabled: true },
    });
    const enabled = Boolean(settings?.butcheryEnabled);
    const tz = await this.access.getBranchTimezone(ctx.branchId!);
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
        handovers: visibleHandovers.map((h) => formatHandoverRow(h)),
      },
    };
  }
}
