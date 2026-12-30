import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import {
  AdminDiningTableDto,
  AdminFloorLayoutResponseDto,
  AdminTableLocationDto,
} from '../../dto/floor-layout-response.dto';
import {
  TableDetailResponseDto,
  TableKpiPeriodDto,
  TableVisitHistoryResponseDto,
} from '../../dto/table-detail.dto';
import { SiteService } from '../../../site/site.service';
import { FloorLayoutAccessService } from '../access/floor-layout-access.service';
import {
  ACTIVE_COOKING,
  READY_STATES,
} from '../shared/floor-layout-constants';
import {
  formatTime,
  localYmd,
  resolveTableRange,
  roundMoney,
} from '../shared/floor-layout-helpers';

@Injectable()
export class FloorLayoutReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sites: SiteService,
    private readonly access: FloorLayoutAccessService,
  ) {}

  async layout(
    userId: string,
    requestedShiftId?: string,
    requestedDayCode?: string,
  ): Promise<AdminFloorLayoutResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const [locations, waiters, shifts] = await Promise.all([
      this.prisma.tableLocation.findMany({
        where: {
          branchId: context.branchId!,
          archivedAt: null,
          status: 'ACTIVE',
        },
        include: {
          tables: {
            where: { archivedAt: null },
            include: { assignedWaiter: true },
            orderBy: [{ sortOrder: 'asc' }, { displayName: 'asc' }],
          },
        },
        orderBy: { sortOrder: 'asc' },
      }),
      this.listWaiters(context),
      this.prisma.shiftDefinition.findMany({
        where: { branchId: context.branchId!, status: 'ACTIVE' },
        orderBy: { startLocalTime: 'asc' },
      }),
    ]);

    let activeShiftId: string | null = null;
    if (shifts.length > 0) {
      const now = new Date();
      const minutes = now.getHours() * 60 + now.getMinutes();
      for (const shift of shifts) {
        const start =
          shift.startLocalTime.getUTCHours() * 60 +
          shift.startLocalTime.getUTCMinutes();
        const end =
          shift.endLocalTime.getUTCHours() * 60 +
          shift.endLocalTime.getUTCMinutes();
        const inWindow =
          start <= end
            ? minutes >= start && minutes < end
            : minutes >= start || minutes < end;
        if (inWindow) {
          activeShiftId = shift.id;
          break;
        }
      }
      if (!activeShiftId) {
        activeShiftId = shifts[0].id;
      }
    }

    const selectedShiftId =
      requestedShiftId !== undefined
        ? requestedShiftId === 'all'
          ? null
          : requestedShiftId
        : activeShiftId;

    const dayCodes = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const now = new Date();
    const effectiveDayCode = requestedDayCode || dayCodes[now.getDay()];

    let coverageMap: Map<string, { id: string; name: string }> | undefined;
    if (selectedShiftId) {
      const coverages = await this.prisma.diningTableShiftCoverage.findMany({
        where: {
          branchId: context.branchId!,
          shiftDefinitionId: selectedShiftId,
          ...(effectiveDayCode ? { dayCode: effectiveDayCode } : {}),
        },
        include: {
          waiter: true,
        },
      });
      coverageMap = new Map();
      for (const row of coverages) {
        coverageMap.set(row.diningTableId, {
          id: row.waiterMembershipId,
          name: row.waiter.employeeDisplayName,
        });
      }
    }

    return {
      data: locations.map((location) =>
        this.toLocationDto(location, coverageMap),
      ),
      waiters,
      shifts: shifts.map((s) => ({
        id: s.id,
        name: s.name,
        startLocalTime: formatTime(s.startLocalTime),
        endLocalTime: formatTime(s.endLocalTime),
      })),
      activeShiftId,
      selectedShiftId,
      selectedDayCode: effectiveDayCode,
    };
  }

  async getTableDetail(
    userId: string,
    tableId: string,
  ): Promise<TableDetailResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const table = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        branchId: context.branchId!,
        archivedAt: null,
      },
      include: {
        location: true,
        assignedWaiter: true,
      },
    });
    if (!table) {
      throw new NotFoundException('Table not found.');
    }

    const site = await this.sites.ensureSiteForTenant(context.tenantId!);
    const slug = site.slug;

    const openSessions = await this.prisma.tableSession.findMany({
      where: {
        tableId: table.id,
        closedAt: null,
        status: { not: 'CLOSED' },
      },
      include: {
        primaryWaiter: { select: { employeeDisplayName: true } },
        bill: {
          select: {
            billNumber: true,
            status: true,
            totalAmount: true,
            amountPaid: true,
            currencyCode: true,
          },
        },
      },
      orderBy: { openedAt: 'asc' },
    });

    const liveSessions: NonNullable<TableDetailResponseDto['live']>[] = [];
    if (openSessions.length > 0) {
      const items = await this.prisma.orderItem.findMany({
        where: {
          tableSessionId: { in: openSessions.map((s) => s.id) },
          cancelledAt: null,
        },
        select: {
          tableSessionId: true,
          state: true,
          queuedAt: true,
          expectedPrepMinutesSnapshot: true,
        },
      });
      const now = Date.now();
      for (const sess of openSessions) {
        let cookingItemCount = 0;
        let readyItemCount = 0;
        let delayedItemCount = 0;
        let sessionItemCount = 0;
        for (const item of items) {
          if (item.tableSessionId !== sess.id) continue;
          sessionItemCount += 1;
          if (READY_STATES.includes(item.state)) readyItemCount += 1;
          if (ACTIVE_COOKING.includes(item.state)) {
            cookingItemCount += 1;
            const started = item.queuedAt?.getTime() ?? now;
            const thresholdMin = item.expectedPrepMinutesSnapshot ?? 15;
            if (now - started > thresholdMin * 60_000) delayedItemCount += 1;
          }
        }
        liveSessions.push({
          tableSessionId: sess.id,
          sessionStatus: sess.status,
          customerName: sess.customerName ?? null,
          guestCount: sess.guestCount,
          openedAt: sess.openedAt.toISOString(),
          waiterName: sess.primaryWaiter.employeeDisplayName,
          waiterMembershipId: sess.primaryWaiterMembershipId,
          cookingItemCount,
          readyItemCount,
          delayedItemCount,
          openItemCount: sessionItemCount,
          billTotal:
            sess.bill != null ? Number(sess.bill.totalAmount) : null,
          amountPaid:
            sess.bill != null ? Number(sess.bill.amountPaid) : null,
          billStatus: sess.bill?.status ?? null,
          billNumber: sess.bill?.billNumber ?? null,
        });
      }
    }
    const openSession = openSessions[0] ?? null;
    const live = liveSessions[0] ?? null;

    const [kpisToday, kpisWeek] = await Promise.all([
      this.computeTableKpis(context.branchId!, table.id, 'today'),
      this.computeTableKpis(context.branchId!, table.id, 'week'),
    ]);

    return {
      id: table.id,
      displayName: table.displayName,
      displayNumber: table.displayNumber,
      locationId: table.locationId,
      locationName: table.location.name,
      status: table.status,
      tableStatus: openSession ? 'OCCUPIED' : table.status || 'AVAILABLE',
      assignedWaiterMembershipId: table.assignedWaiterMembershipId,
      assignedWaiterName: table.assignedWaiter?.employeeDisplayName ?? null,
      qrRelativeUrl: `/r/${slug}/t/${table.id}`,
      qrSlug: slug,
      live,
      liveSessions,
      kpisToday,
      kpisWeek,
      version: table.version,
    };
  }

  async listTableVisits(
    userId: string,
    tableId: string,
    opts?: {
      q?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<TableVisitHistoryResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const table = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        branchId: context.branchId!,
        archivedAt: null,
      },
      select: { id: true },
    });
    if (!table) {
      throw new NotFoundException('Table not found.');
    }

    const { period, rangeStart, rangeEnd, periodLabel } = resolveTableRange(
      opts?.period,
      opts?.fromDate,
      opts?.toDate,
    );

    const page = Math.max(1, Number(opts?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(opts?.limit) || 20));
    const skip = (page - 1) * limit;
    const q = opts?.q?.trim();

    const where: Prisma.TableSessionWhereInput = {
      branchId: context.branchId!,
      tableId,
      closedAt: { not: null },
      businessDate: { gte: rangeStart, lte: rangeEnd },
      ...(q
        ? {
            OR: [
              {
                primaryWaiter: {
                  employeeDisplayName: {
                    contains: q,
                    mode: 'insensitive',
                  },
                },
              },
              {
                bill: {
                  billNumber: { contains: q, mode: 'insensitive' },
                },
              },
              {
                status: { contains: q, mode: 'insensitive' },
              },
            ],
          }
        : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.tableSession.count({ where }),
      this.prisma.tableSession.findMany({
        where,
        orderBy: [{ closedAt: 'desc' }, { openedAt: 'desc' }],
        skip,
        take: limit,
        include: {
          primaryWaiter: { select: { employeeDisplayName: true } },
          bill: {
            select: {
              billNumber: true,
              status: true,
              totalAmount: true,
              amountPaid: true,
              currencyCode: true,
            },
          },
          _count: {
            select: { orders: true, orderItems: true },
          },
        },
      }),
    ]);

    return {
      tableId,
      period,
      periodLabel,
      data: rows.map((row) => {
        const revenue = row.bill ? Number(row.bill.totalAmount) : 0;
        const amountPaid = row.bill ? Number(row.bill.amountPaid) : 0;
        let durationMinutes: number | null = null;
        if (row.closedAt) {
          durationMinutes = Math.max(
            0,
            Math.round(
              (row.closedAt.getTime() - row.openedAt.getTime()) / 60000,
            ),
          );
        }
        return {
          tableSessionId: row.id,
          status: row.status,
          businessDate: localYmd(row.businessDate),
          openedAt: row.openedAt.toISOString(),
          closedAt: row.closedAt?.toISOString() ?? null,
          guestCount: row.guestCount,
          waiterName: row.primaryWaiter.employeeDisplayName,
          billNumber: row.bill?.billNumber ?? null,
          billStatus: row.bill?.status ?? null,
          revenue,
          amountPaid,
          currencyCode: row.bill?.currencyCode ?? 'ETB',
          orderCount: row._count.orders,
          itemCount: row._count.orderItems,
          durationMinutes,
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async computeTableKpis(
    branchId: string,
    tableId: string,
    period: 'today' | 'week',
  ): Promise<TableKpiPeriodDto> {
    const { rangeStart, rangeEnd, periodLabel } = resolveTableRange(period);
    const sessions = await this.prisma.tableSession.findMany({
      where: {
        branchId,
        tableId,
        closedAt: { not: null },
        businessDate: { gte: rangeStart, lte: rangeEnd },
      },
      select: {
        guestCount: true,
        bill: {
          select: {
            totalAmount: true,
            amountPaid: true,
          },
        },
      },
    });

    const turns = sessions.length;
    let revenue = 0;
    let covers = 0;
    for (const s of sessions) {
      covers += s.guestCount ?? 0;
      if (s.bill) {
        const paid = Number(s.bill.amountPaid);
        const total = Number(s.bill.totalAmount);
        revenue += paid > 0 ? paid : total;
      }
    }
    revenue = roundMoney(revenue);
    const avgTicket = turns > 0 ? roundMoney(revenue / turns) : 0;

    return {
      period,
      periodLabel,
      turns,
      revenue,
      avgTicket,
      covers,
      currencyCode: 'ETB',
    };
  }

  async listWaiters(context: AuthContextDto) {
    const rows = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: {
            branchId: context.branchId!,
            status: 'ACTIVE',
          },
        },
        roleAssignments: {
          some: {
            status: 'ACTIVE',
            role: { code: 'WAITER' },
          },
        },
      },
      orderBy: { employeeDisplayName: 'asc' },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.employeeDisplayName,
    }));
  }

  toLocationDto(
    location: {
      id: string;
      name: string;
      code: string;
      sortOrder: number;
      status: string;
      isVip: boolean;
      tables: Array<{
        id: string;
        locationId: string;
        displayName: string;
        displayNumber: string | null;
        status: string;
        sortOrder: number;
        isVip: boolean;
        assignedWaiterMembershipId: string | null;
        version: number;
        assignedWaiter: { employeeDisplayName: string } | null;
        location?: { name: string; isVip?: boolean };
      }>;
    },
    coverageMap?: Map<string, { id: string; name: string }>,
  ): AdminTableLocationDto {
    return {
      id: location.id,
      name: location.name,
      code: location.code,
      sortOrder: location.sortOrder,
      status: location.status,
      isVip: location.isVip,
      tables: location.tables.map((table) =>
        this.toTableDto(
          {
            ...table,
            location: { name: location.name, isVip: location.isVip },
          },
          coverageMap,
        ),
      ),
    };
  }

  toTableDto(
    table: {
      id: string;
      locationId: string;
      displayName: string;
      displayNumber: string | null;
      status: string;
      sortOrder: number;
      isVip: boolean;
      assignedWaiterMembershipId: string | null;
      version: number;
      assignedWaiter: { employeeDisplayName: string } | null;
      location: { name: string; isVip?: boolean };
    },
    coverageMap?: Map<string, { id: string; name: string }>,
  ): AdminDiningTableDto {
    const placeVip = Boolean(table.location.isVip);
    let assignedWaiterMembershipId = table.assignedWaiterMembershipId;
    let assignedWaiterName = table.assignedWaiter?.employeeDisplayName ?? null;

    if (coverageMap) {
      const shiftCovered = coverageMap.get(table.id);
      if (shiftCovered) {
        assignedWaiterMembershipId = shiftCovered.id;
        assignedWaiterName = shiftCovered.name;
      } else {
        assignedWaiterMembershipId = null;
        assignedWaiterName = null;
      }
    }

    return {
      id: table.id,
      locationId: table.locationId,
      locationName: table.location.name,
      displayName: table.displayName,
      displayNumber: table.displayNumber,
      status: table.status,
      sortOrder: table.sortOrder,
      assignedWaiterMembershipId,
      assignedWaiterName,
      isVip: table.isVip,
      effectiveVip: table.isVip || placeVip,
      version: table.version,
    };
  }
}
