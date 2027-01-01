import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  WaiterPerformanceResponseDto,
  WaiterPerformanceRowDto,
} from './dto/waiter-performance-response.dto';
import {
  WaiterDetailResponseDto,
  WaiterOrderHistoryResponseDto,
} from './dto/waiter-detail.dto';

type Period = 'day' | 'week' | 'month' | 'custom';

@Injectable()
export class WaiterPerformanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async list(
    userId: string,
    periodRaw?: string,
    fromRaw?: string,
    toRaw?: string,
  ): Promise<WaiterPerformanceResponseDto> {
    const context = await this.requireAdmin(userId);
    const period = this.parsePeriod(periodRaw);
    const { from, to } = this.rangeFor(period, fromRaw, toRaw);

    const waiters = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: { branchId: context.branchId!, status: 'ACTIVE' },
        },
        roleAssignments: {
          some: { status: 'ACTIVE', role: { code: 'WAITER' } },
        },
      },
      include: {
        user: true,
        shiftTableCoverages: {
          where: { branchId: context.branchId! },
          include: { shiftDefinition: true },
        },
      },
      orderBy: { employeeDisplayName: 'asc' },
    });

    const sessions = await this.prisma.shiftSession.findMany({
      where: {
        branchId: context.branchId!,
        businessDate: { gte: from, lte: to },
        staffMembershipId: { in: waiters.map((w) => w.id) },
      },
      include: {
        assignment: { include: { definition: true } },
      },
      orderBy: { clockInAt: 'asc' },
    });

    const sessionIds = sessions.map((s) => s.id);
    const sessionWaiter = new Map(
      sessions.map((session) => [session.id, session.staffMembershipId]),
    );
    const [orders, payments, drops, tables, billSales] = await Promise.all([
      this.prisma.order.findMany({
        where: { waiterShiftSessionId: { in: sessionIds } },
        include: { items: true },
      }),
      this.prisma.payment.findMany({
        where: {
          branchId: context.branchId!,
          collectorShiftSessionId: { in: sessionIds },
        },
      }),
      this.prisma.cashDrop.findMany({
        where: { waiterShiftSessionId: { in: sessionIds } },
      }),
      this.prisma.tableSession.findMany({
        where: { primaryWaiterShiftSessionId: { in: sessionIds } },
        select: {
          id: true,
          primaryWaiterShiftSessionId: true,
          primaryWaiterMembershipId: true,
        },
      }),
      this.loadBillSalesByWaiter(context.branchId!, sessionIds, sessionWaiter),
    ]);

    const now = new Date();
    const rows: WaiterPerformanceRowDto[] = waiters.map((waiter) => {
      const waiterSessions = sessions.filter(
        (s) => s.staffMembershipId === waiter.id,
      );
      const waiterSessionIds = new Set(waiterSessions.map((s) => s.id));

      let hoursWorked = 0;
      for (const session of waiterSessions) {
        const end = session.clockOutAt ?? now;
        hoursWorked += Math.max(
          0,
          (end.getTime() - session.clockInAt.getTime()) / 3_600_000,
        );
      }

      const openSession = waiterSessions.find(
        (s) => s.state === 'OPEN' && !s.clockOutAt,
      );

      let ordersCreatedCount = 0;
      for (const order of orders) {
        if (!waiterSessionIds.has(order.waiterShiftSessionId!)) continue;
        ordersCreatedCount += 1;
      }
      const netAttributedSales =
        billSales.get(waiter.id)?.sales ?? new Prisma.Decimal(0);

      const cashCollected = payments
        .filter(
          (p) =>
            p.collectorShiftSessionId &&
            waiterSessionIds.has(p.collectorShiftSessionId) &&
            p.method === 'CASH' &&
            p.status === 'SETTLED',
        )
        .reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));

      const verifiedTransferAmount = payments
        .filter(
          (p) =>
            p.collectorShiftSessionId &&
            waiterSessionIds.has(p.collectorShiftSessionId) &&
            p.method === 'TRANSFER' &&
            ['SETTLED', 'VERIFIED'].includes(p.status),
        )
        .reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));

      const cashDropped = drops
        .filter(
          (d) =>
            waiterSessionIds.has(d.waiterShiftSessionId) &&
            (d.status === 'RECEIVED' || d.status === 'RESOLVED'),
        )
        .reduce(
          (sum, d) =>
            sum.plus(d.resolutionAmount ?? d.countedAmount ?? d.declaredAmount),
          new Prisma.Decimal(0),
        );

      const pendingDrops = drops
        .filter(
          (d) =>
            waiterSessionIds.has(d.waiterShiftSessionId) &&
            (d.status === 'INITIATED' || d.status === 'DISPUTED'),
        )
        .reduce((sum, d) => sum.plus(d.declaredAmount), new Prisma.Decimal(0));

      const undroppedCash = Prisma.Decimal.max(
        cashCollected.minus(cashDropped).minus(pendingDrops),
        0,
      );

      const tablesServedCount = new Set(
        tables
          .filter((t) => waiterSessionIds.has(t.primaryWaiterShiftSessionId))
          .map((t) => t.id),
      ).size;

      const coverageByShift = new Map<
        string,
        {
          shiftDefinitionId: string;
          shiftName: string;
          startLocalTime: string;
          endLocalTime: string;
          tableCount: number;
        }
      >();
      for (const row of waiter.shiftTableCoverages) {
        const key = row.shiftDefinitionId;
        if (!coverageByShift.has(key)) {
          coverageByShift.set(key, {
            shiftDefinitionId: row.shiftDefinition.id,
            shiftName: row.shiftDefinition.name,
            startLocalTime: formatTime(row.shiftDefinition.startLocalTime),
            endLocalTime: formatTime(row.shiftDefinition.endLocalTime),
            tableCount: 0,
          });
        }
        coverageByShift.get(key)!.tableCount += 1;
      }

      return {
        waiterMembershipId: waiter.id,
        waiterName: waiter.employeeDisplayName,
        phone: waiter.user?.phone ?? null,
        active: waiter.status === 'ACTIVE',
        clockedIn: Boolean(openSession),
        clockInAt: openSession?.clockInAt?.toISOString() ?? null,
        clockOutAt: openSession?.clockOutAt?.toISOString() ?? null,
        hoursWorked: Number(hoursWorked.toFixed(2)),
        sessionsCount: waiterSessions.length,
        assignedShifts: [...coverageByShift.values()].sort((a, b) =>
          a.startLocalTime.localeCompare(b.startLocalTime),
        ),
        ordersCreatedCount,
        tablesServedCount,
        netAttributedSales: money(netAttributedSales),
        cashCollected: money(cashCollected),
        cashDropped: money(cashDropped),
        undroppedCash: money(undroppedCash),
        verifiedTransferAmount: money(verifiedTransferAmount),
      };
    });

    const summary = {
      waiterCount: rows.length,
      clockedInCount: rows.filter((r) => r.clockedIn).length,
      totalHoursWorked: Number(
        rows.reduce((sum, r) => sum + r.hoursWorked, 0).toFixed(2),
      ),
      totalNetSales: money(
        rows.reduce(
          (sum, r) => sum.plus(r.netAttributedSales),
          new Prisma.Decimal(0),
        ),
      ),
      totalCashCollected: money(
        rows.reduce(
          (sum, r) => sum.plus(r.cashCollected),
          new Prisma.Decimal(0),
        ),
      ),
      totalUndroppedCash: money(
        rows.reduce(
          (sum, r) => sum.plus(r.undroppedCash),
          new Prisma.Decimal(0),
        ),
      ),
    };

    return {
      period,
      from: ymd(from),
      to: ymd(to),
      currencyCode: 'ETB',
      summary,
      data: rows,
    };
  }

  async getDetail(
    userId: string,
    membershipId: string,
    periodRaw?: string,
    fromRaw?: string,
    toRaw?: string,
  ): Promise<WaiterDetailResponseDto> {
    const context = await this.requireAdmin(userId);
    const period = this.parsePeriod(periodRaw);
    const { from, to } = this.rangeFor(period, fromRaw, toRaw);

    const waiter = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        branchAssignments: {
          some: { branchId: context.branchId!, status: 'ACTIVE' },
        },
        roleAssignments: {
          some: { status: 'ACTIVE', role: { code: 'WAITER' } },
        },
      },
      include: {
        user: true,
        shiftTableCoverages: {
          where: { branchId: context.branchId! },
          include: {
            shiftDefinition: true,
            table: { include: { location: true } },
          },
        },
      },
    });
    if (!waiter) {
      throw new NotFoundException('Waiter not found.');
    }

    const sessions = await this.prisma.shiftSession.findMany({
      where: {
        branchId: context.branchId!,
        businessDate: { gte: from, lte: to },
        staffMembershipId: waiter.id,
      },
      orderBy: { clockInAt: 'asc' },
    });
    const sessionIds = sessions.map((s) => s.id);

    const sessionWaiter = new Map(
      sessions.map((session) => [session.id, session.staffMembershipId]),
    );
    const [orders, payments, drops, tableSessions, billSales] =
      await Promise.all([
        this.prisma.order.findMany({
          where: { waiterShiftSessionId: { in: sessionIds } },
          include: { items: true },
        }),
        this.prisma.payment.findMany({
          where: {
            branchId: context.branchId!,
            collectorShiftSessionId: { in: sessionIds },
          },
        }),
        this.prisma.cashDrop.findMany({
          where: { waiterShiftSessionId: { in: sessionIds } },
        }),
        this.prisma.tableSession.findMany({
          where: { primaryWaiterShiftSessionId: { in: sessionIds } },
          select: { id: true },
        }),
        this.loadBillSalesByWaiter(context.branchId!, sessionIds, sessionWaiter),
      ]);

    const now = new Date();
    let hoursWorked = 0;
    for (const session of sessions) {
      const end = session.clockOutAt ?? now;
      hoursWorked += Math.max(
        0,
        (end.getTime() - session.clockInAt.getTime()) / 3_600_000,
      );
    }
    const openSession = sessions.find(
      (s) => s.state === 'OPEN' && !s.clockOutAt,
    );

    const waiterBillSales = billSales.get(waiter.id) ?? {
      sales: new Prisma.Decimal(0),
      itemCount: 0,
    };
    const netAttributedSales = waiterBillSales.sales;
    const itemCount = waiterBillSales.itemCount;

    const cashCollected = payments
      .filter((p) => p.method === 'CASH' && p.status === 'SETTLED')
      .reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
    const verifiedTransferAmount = payments
      .filter(
        (p) =>
          p.method === 'TRANSFER' && ['SETTLED', 'VERIFIED'].includes(p.status),
      )
      .reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
    const cashDropped = drops
      .filter((d) => d.status === 'RECEIVED' || d.status === 'RESOLVED')
      .reduce(
        (sum, d) =>
          sum.plus(d.resolutionAmount ?? d.countedAmount ?? d.declaredAmount),
        new Prisma.Decimal(0),
      );
    const pendingDrops = drops
      .filter((d) => d.status === 'INITIATED' || d.status === 'DISPUTED')
      .reduce((sum, d) => sum.plus(d.declaredAmount), new Prisma.Decimal(0));
    const undroppedCash = Prisma.Decimal.max(
      cashCollected.minus(cashDropped).minus(pendingDrops),
      0,
    );

    const coverageByShift = new Map<
      string,
      WaiterDetailResponseDto['assignedShifts'][number]
    >();
    for (const row of waiter.shiftTableCoverages) {
      const key = row.shiftDefinitionId;
      if (!coverageByShift.has(key)) {
        coverageByShift.set(key, {
          shiftDefinitionId: row.shiftDefinition.id,
          shiftName: row.shiftDefinition.name,
          startLocalTime: formatTime(row.shiftDefinition.startLocalTime),
          endLocalTime: formatTime(row.shiftDefinition.endLocalTime),
          tableCount: 0,
          tables: [],
        });
      }
      const entry = coverageByShift.get(key)!;
      entry.tableCount += 1;
      entry.tables.push({
        tableId: row.table.id,
        displayName: row.table.displayName,
        displayNumber: row.table.displayNumber,
        locationName: row.table.location.name,
      });
    }

    return {
      waiterMembershipId: waiter.id,
      waiterName: waiter.employeeDisplayName,
      phone: waiter.user?.phone ?? null,
      email: waiter.user?.email ?? null,
      active: waiter.status === 'ACTIVE',
      clockedIn: Boolean(openSession),
      clockInAt: openSession?.clockInAt?.toISOString() ?? null,
      clockOutAt: openSession?.clockOutAt?.toISOString() ?? null,
      workingDays: waiter.workingDays ?? [],
      period,
      from: ymd(from),
      to: ymd(to),
      currencyCode: 'ETB',
      kpis: {
        hoursWorked: Number(hoursWorked.toFixed(2)),
        sessionsCount: sessions.length,
        ordersCreatedCount: orders.length,
        tablesServedCount: tableSessions.length,
        netAttributedSales: money(netAttributedSales),
        cashCollected: money(cashCollected),
        cashDropped: money(cashDropped),
        undroppedCash: money(undroppedCash),
        verifiedTransferAmount: money(verifiedTransferAmount),
        itemCount,
      },
      assignedShifts: [...coverageByShift.values()].sort((a, b) =>
        a.startLocalTime.localeCompare(b.startLocalTime),
      ),
    };
  }

  async listOrders(
    userId: string,
    membershipId: string,
    opts?: {
      period?: string;
      from?: string;
      to?: string;
      q?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<WaiterOrderHistoryResponseDto> {
    const context = await this.requireAdmin(userId);
    const period = this.parsePeriod(opts?.period);
    const { from, to } = this.rangeFor(period, opts?.from, opts?.to);

    const waiter = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        branchAssignments: {
          some: { branchId: context.branchId!, status: 'ACTIVE' },
        },
        roleAssignments: {
          some: { status: 'ACTIVE', role: { code: 'WAITER' } },
        },
      },
      select: { id: true },
    });
    if (!waiter) {
      throw new NotFoundException('Waiter not found.');
    }

    const sessions = await this.prisma.shiftSession.findMany({
      where: {
        branchId: context.branchId!,
        businessDate: { gte: from, lte: to },
        staffMembershipId: waiter.id,
      },
      select: { id: true },
    });
    const sessionIds = sessions.map((s) => s.id);

    const page = Math.max(1, Number(opts?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(opts?.limit) || 20));
    const skip = (page - 1) * limit;
    const q = opts?.q?.trim().toLowerCase();

    const rows = await this.loadWaiterBillRows(context.branchId!, sessionIds);
    const filtered = q
      ? rows.filter((row) =>
          [
            row.tableDisplayName,
            row.tableDisplayNumber,
            row.status,
            row.billNumber,
          ]
            .filter(Boolean)
            .some((value) => String(value).toLowerCase().includes(q)),
        )
      : rows;
    const total = filtered.length;
    const pageRows = filtered.slice(skip, skip + limit);

    return {
      waiterMembershipId: membershipId,
      period,
      from: ymd(from),
      to: ymd(to),
      data: pageRows.map((row) => ({
        orderId: row.id,
        status: row.status,
        confirmedAt: row.when.toISOString(),
        businessDate: ymd(row.businessDate),
        tableDisplayName: row.tableDisplayName,
        tableDisplayNumber: row.tableDisplayNumber,
        tableId: row.tableId,
        itemCount: row.itemCount,
        netSales: money(row.netSales),
        currencyCode: 'ETB',
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  private async loadBillSalesByWaiter(
    branchId: string,
    sessionIds: string[],
    sessionWaiter: Map<string, string>,
  ) {
    const totals = new Map<
      string,
      { sales: Prisma.Decimal; itemCount: number }
    >();
    if (sessionIds.length === 0) return totals;

    const add = (
      shiftSessionId: string | null | undefined,
      sales: Prisma.Decimal,
      itemCount: number,
    ) => {
      if (!shiftSessionId) return;
      const waiterId = sessionWaiter.get(shiftSessionId);
      if (!waiterId) return;
      const current = totals.get(waiterId) ?? {
        sales: new Prisma.Decimal(0),
        itemCount: 0,
      };
      current.sales = current.sales.plus(sales);
      current.itemCount += itemCount;
      totals.set(waiterId, current);
    };

    const rows = await this.loadBillRows(branchId, sessionIds);
    for (const row of rows) {
      add(row.shiftSessionId, row.netSales, row.itemCount);
    }
    return totals;
  }

  private async loadWaiterBillRows(branchId: string, sessionIds: string[]) {
    const rows = await this.loadBillRows(branchId, sessionIds);
    return rows.sort((a, b) => b.when.getTime() - a.when.getTime());
  }

  private async loadBillRows(branchId: string, sessionIds: string[]) {
    if (sessionIds.length === 0) return [];

    const [bills, openTables, openRooms, openOutside] = await Promise.all([
      this.prisma.bill.findMany({
        where: {
          branchId,
          OR: [
            {
              tableSession: {
                primaryWaiterShiftSessionId: { in: sessionIds },
              },
            },
            {
              roomSession: {
                primaryWaiterShiftSessionId: { in: sessionIds },
              },
            },
            { outsideOrder: { waiterShiftSessionId: { in: sessionIds } } },
          ],
        },
        include: {
          lines: {
            where: { chargeStatus: 'CHARGED' },
            select: { quantity: true },
          },
          tableSession: {
            include: {
              table: {
                select: {
                  id: true,
                  displayName: true,
                  displayNumber: true,
                },
              },
            },
          },
          roomSession: {
            include: {
              hotelRoom: { select: { id: true, roomNumber: true } },
            },
          },
          outsideOrder: {
            select: {
              id: true,
              destinationName: true,
              waiterShiftSessionId: true,
            },
          },
        },
      }),
      this.prisma.tableSession.findMany({
        where: {
          branchId,
          primaryWaiterShiftSessionId: { in: sessionIds },
          bill: null,
          orders: { some: {} },
        },
        include: {
          table: {
            select: { id: true, displayName: true, displayNumber: true },
          },
          orders: {
            include: {
              items: { include: { modifiers: true } },
            },
          },
        },
      }),
      this.prisma.roomSession.findMany({
        where: {
          branchId,
          primaryWaiterShiftSessionId: { in: sessionIds },
          bill: null,
          orders: { some: {} },
        },
        include: {
          hotelRoom: { select: { id: true, roomNumber: true } },
          orders: {
            include: {
              items: { include: { modifiers: true } },
            },
          },
        },
      }),
      this.prisma.outsideOrder.findMany({
        where: {
          branchId,
          waiterShiftSessionId: { in: sessionIds },
          bills: { none: {} },
          orders: { some: {} },
        },
        include: {
          orders: {
            include: {
              items: { include: { modifiers: true } },
            },
          },
        },
      }),
    ]);

    const billedRows = bills.map((bill) => {
      const table = bill.tableSession?.table;
      const room = bill.roomSession?.hotelRoom;
      const outside = bill.outsideOrder;
      return {
        id: bill.id,
        billNumber: bill.billNumber,
        status: bill.status,
        when: bill.generatedAt,
        businessDate: bill.businessDate,
        tableDisplayName:
          table?.displayName ??
          (room
            ? `Room ${room.roomNumber}`
            : (outside?.destinationName ?? 'Seating')),
        tableDisplayNumber:
          table?.displayNumber ?? room?.roomNumber ?? null,
        tableId: table?.id ?? room?.id ?? outside?.id ?? '',
        itemCount: bill.lines.reduce((sum, line) => sum + line.quantity, 0),
        netSales: new Prisma.Decimal(bill.totalAmount),
        shiftSessionId:
          bill.tableSession?.primaryWaiterShiftSessionId ??
          bill.roomSession?.primaryWaiterShiftSessionId ??
          outside?.waiterShiftSessionId ??
          null,
      };
    });

    const openTableRows = openTables.map((session) => {
      const totals = seatingTotals(session.orders);
      return {
        id: session.id,
        billNumber: null as string | null,
        status: session.status,
        when: session.openedAt,
        businessDate: session.businessDate,
        tableDisplayName: session.table.displayName,
        tableDisplayNumber: session.table.displayNumber,
        tableId: session.table.id,
        itemCount: totals.itemCount,
        netSales: totals.sales,
        shiftSessionId: session.primaryWaiterShiftSessionId,
      };
    });

    const openRoomRows = openRooms.map((session) => {
      const totals = seatingTotals(session.orders);
      return {
        id: session.id,
        billNumber: null as string | null,
        status: session.status,
        when: session.openedAt,
        businessDate: session.businessDate,
        tableDisplayName: `Room ${session.hotelRoom.roomNumber}`,
        tableDisplayNumber: session.hotelRoom.roomNumber,
        tableId: session.hotelRoom.id,
        itemCount: totals.itemCount,
        netSales: totals.sales,
        shiftSessionId: session.primaryWaiterShiftSessionId,
      };
    });

    const openOutsideRows = openOutside.map((order) => {
      const totals = seatingTotals(order.orders);
      return {
        id: order.id,
        billNumber: null as string | null,
        status: order.status,
        when: order.openedAt,
        businessDate: order.businessDate,
        tableDisplayName: order.destinationName,
        tableDisplayNumber: null as string | null,
        tableId: order.id,
        itemCount: totals.itemCount,
        netSales: totals.sales,
        shiftSessionId: order.waiterShiftSessionId,
      };
    });

    return [
      ...billedRows,
      ...openTableRows,
      ...openRoomRows,
      ...openOutsideRows,
    ];
  }

  private parsePeriod(raw?: string): Period {
    const value = (raw || 'day').toLowerCase();
    if (
      value === 'day' ||
      value === 'week' ||
      value === 'month' ||
      value === 'custom'
    )
      return value;
    throw new UnprocessableEntityException({
      status: 422,
      errors: { period: 'invalid' },
    });
  }

  private rangeFor(
    period: Period,
    fromRaw?: string,
    toRaw?: string,
  ): { from: Date; to: Date } {
    if (period === 'custom' || fromRaw || toRaw) {
      if (fromRaw) {
        const fromDate = this.parseDateString(fromRaw);
        const toDate = toRaw ? this.parseDateString(toRaw) : fromDate;
        const [from, to] =
          fromDate.getTime() <= toDate.getTime()
            ? [fromDate, toDate]
            : [toDate, fromDate];
        return { from, to };
      }
    }
    const now = new Date();
    const to = utcDay(now);
    if (period === 'day') return { from: to, to };
    if (period === 'week') {
      const from = new Date(to);
      from.setUTCDate(from.getUTCDate() - 6);
      return { from, to };
    }
    const from = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
    return { from, to };
  }

  private parseDateString(raw: string): Date {
    const trimmed = raw.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (match) {
      const y = parseInt(match[1], 10);
      const m = parseInt(match[2], 10) - 1;
      const d = parseInt(match[3], 10);
      return new Date(Date.UTC(y, m, d));
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { date: `Invalid date format: ${raw}` },
      });
    }
    return utcDay(parsed);
  }

  private async requireAdmin(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId || !context.staffMembershipId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'WaiterPerformance',
      'Waiter performance is for managers.',
    );
    return context;
  }
}

function utcDay(value: Date): Date {
  return new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
  );
}

function ymd(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function formatTime(value: Date): string {
  const hours = value.getUTCHours().toString().padStart(2, '0');
  const minutes = value.getUTCMinutes().toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}

function money(value: Prisma.Decimal | string | number): string {
  return new Prisma.Decimal(value).toFixed(2);
}

function seatingTotals(
  orders: Array<{
    items: Array<{
      state: string;
      cancelledAt: Date | null;
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal;
      modifiers: Array<{ priceDeltaSnapshot: Prisma.Decimal }>;
    }>;
  }>,
) {
  let sales = new Prisma.Decimal(0);
  let itemCount = 0;
  for (const order of orders) {
    for (const item of order.items) {
      if (
        item.cancelledAt ||
        ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(item.state)
      ) {
        continue;
      }
      const unit = item.modifiers.reduce(
        (sum, modifier) => sum.plus(modifier.priceDeltaSnapshot),
        new Prisma.Decimal(item.unitPriceSnapshot),
      );
      itemCount += item.quantity;
      sales = sales.plus(unit.mul(item.quantity));
    }
  }
  return { sales, itemCount };
}
