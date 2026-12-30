import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import { queryPaginatedMovements } from '../activity-movements';
import { activitySummary } from '../activity-summary';
import {
  GetTenantActivityQueryDto,
  TenantActivityResponseDto,
} from '../dto/super-admin-dashboard.dto';

@Injectable()
export class SuperAdminActivityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async getTenantActivity(
    userId: string,
    query: GetTenantActivityQueryDto,
  ): Promise<TenantActivityResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const tenantId = query.tenantId?.trim() || undefined;
    const branchId = query.branchId?.trim() || undefined;
    const movementType = (query.movementType || 'ALL').trim().toUpperCase();

    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);

    const endDate = query.endDate?.trim()
      ? new Date(`${query.endDate.trim()}T23:59:59.999Z`)
      : new Date(todayUtc.getTime() + 86_399_999);

    const defaultStart = new Date(todayUtc);
    defaultStart.setUTCDate(defaultStart.getUTCDate() - 6);

    const startDate = query.startDate?.trim()
      ? new Date(`${query.startDate.trim()}T00:00:00.000Z`)
      : defaultStart;

    const startBusinessDate = new Date(
      Date.UTC(
        startDate.getUTCFullYear(),
        startDate.getUTCMonth(),
        startDate.getUTCDate(),
      ),
    );
    const endBusinessDate = new Date(
      Date.UTC(
        endDate.getUTCFullYear(),
        endDate.getUTCMonth(),
        endDate.getUTCDate(),
      ),
    );

    const scopeWhere: { tenantId?: string; branchId?: string } = {};
    if (tenantId) scopeWhere.tenantId = tenantId;
    if (branchId) scopeWhere.branchId = branchId;

    const floor: Prisma.DiningTableWhereInput = {
      archivedAt: null,
      ...scopeWhere,
    };
    const occupied: Prisma.DiningTableWhereInput = {
      OR: [
        { status: { in: ['OCCUPIED', 'BILL_REQUESTED'] } },
        { sessions: { some: { closedAt: null, status: { not: 'CLOSED' } } } },
      ],
    };
    const availability =
      query.tableFilter === 'occupied'
        ? occupied
        : query.tableFilter === 'available'
          ? { NOT: occupied }
          : {};

    const tableSearch = query.tableSearch?.trim();
    const tableSearchWhere: Prisma.DiningTableWhereInput = tableSearch
      ? {
          OR: [
            { displayName: { contains: tableSearch, mode: 'insensitive' } },
            { displayNumber: { contains: tableSearch, mode: 'insensitive' } },
            { branch: { name: { contains: tableSearch, mode: 'insensitive' } } },
            {
              tenant: {
                OR: [
                  {
                    displayName: {
                      contains: tableSearch,
                      mode: 'insensitive',
                    },
                  },
                  {
                    legalName: { contains: tableSearch, mode: 'insensitive' },
                  },
                ],
              },
            },
            {
              assignedWaiter: {
                employeeDisplayName: {
                  contains: tableSearch,
                  mode: 'insensitive',
                },
              },
            },
            {
              sessions: {
                some: {
                  closedAt: null,
                  status: { not: 'CLOSED' },
                  primaryWaiter: {
                    employeeDisplayName: {
                      contains: tableSearch,
                      mode: 'insensitive',
                    },
                  },
                },
              },
            },
          ],
        }
      : {};

    const filteredTableWhere: Prisma.DiningTableWhereInput = {
      ...floor,
      ...availability,
      ...tableSearchWhere,
    };

    const tableLimit = Math.max(
      1,
      Math.min(100, Number(query.tableLimit) || 16),
    );
    const requestedTablePage = Math.max(1, Number(query.tablePage) || 1);
    const movementLimit = Math.max(
      1,
      Math.min(500, Number(query.movementLimit) || 25),
    );
    const movementPage = Math.max(1, Number(query.movementPage) || 1);

    const [
      tableCount,
      filteredTablesTotal,
      occupiedByBranch,
      branches,
      period,
      movementResult,
    ] = await Promise.all([
      this.prisma.diningTable.count({ where: floor }),
      this.prisma.diningTable.count({ where: filteredTableWhere }),
      this.prisma.diningTable.groupBy({
        by: ['branchId'],
        where: { ...floor, ...occupied },
        _count: true,
      }),
      this.prisma.branch.findMany({
        where: {
          status: 'ACTIVE',
          ...(tenantId ? { tenantId } : {}),
        },
        include: {
          tenant: { select: { displayName: true, legalName: true } },
          _count: {
            select: {
              diningTables: { where: { archivedAt: null } },
              tableSessions: {
                where: { closedAt: null, status: { not: 'CLOSED' } },
              },
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
      activitySummary(
        this.prisma,
        scopeWhere,
        startBusinessDate,
        endBusinessDate,
        {
          page: query.dailyPage,
          limit: query.dailyLimit,
          search: query.dailySearch,
          sortBy: query.dailySortBy,
          sortDir: query.dailySortDir,
        },
      ),
      queryPaginatedMovements(this.prisma, {
        tenantId,
        branchId,
        startBusinessDate,
        endBusinessDate,
        startDate,
        endDate,
        movementType,
        search: query.movementSearch,
        page: movementPage,
        limit: movementLimit,
      }),
    ]);

    const tableTotalPages = Math.max(
      1,
      Math.ceil(filteredTablesTotal / tableLimit),
    );
    const safeTablePage = Math.min(requestedTablePage, tableTotalPages);

    const diningTables =
      filteredTablesTotal === 0
        ? []
        : await this.prisma.diningTable.findMany({
            where: filteredTableWhere,
            skip: (safeTablePage - 1) * tableLimit,
            take: tableLimit,
            include: {
              branch: { select: { name: true } },
              tenant: { select: { displayName: true, legalName: true } },
              assignedWaiter: { select: { employeeDisplayName: true } },
              sessions: {
                where: { closedAt: null, status: { not: 'CLOSED' } },
                include: {
                  primaryWaiter: { select: { employeeDisplayName: true } },
                  bill: { select: { totalAmount: true, status: true } },
                  _count: { select: { orders: true } },
                },
                orderBy: { openedAt: 'desc' },
                take: 1,
              },
            },
            orderBy: [
              { branchId: 'asc' },
              { sortOrder: 'asc' },
              { id: 'asc' },
            ],
          });

    const activeTables = diningTables.map((t) => {
      const openSession = t.sessions[0] ?? null;
      const isOccupied =
        Boolean(openSession) ||
        t.status === 'OCCUPIED' ||
        t.status === 'BILL_REQUESTED';
      return {
        tableId: t.id,
        tableName: t.displayName,
        tableNumber: t.displayNumber || t.displayName,
        isVip: t.isVip,
        branchId: t.branchId,
        branchName: t.branch.name,
        tenantId: t.tenantId,
        tenantName: t.tenant.displayName || t.tenant.legalName || 'Tenant',
        status: openSession?.billRequestedAt
          ? 'BILL_REQUESTED'
          : isOccupied
            ? 'OCCUPIED'
            : t.status,
        isOccupied,
        sessionId: openSession?.id ?? null,
        waiterName:
          openSession?.primaryWaiter?.employeeDisplayName ||
          t.assignedWaiter?.employeeDisplayName ||
          null,
        guestCount: openSession?.guestCount ?? null,
        openedAt: openSession?.openedAt?.toISOString() ?? null,
        runningBillTotal: openSession?.bill
          ? Number(openSession.bill.totalAmount)
          : 0,
        billStatus: openSession?.bill?.status ?? null,
        ordersCount: openSession?._count.orders ?? 0,
      };
    });

    const branchesSummary = branches.map((b) => {
      const bOccupied =
        occupiedByBranch.find((row) => row.branchId === b.id)?._count ?? 0;
      const bGmv = period.gmvByBranch.get(b.id)?.toNumber() ?? 0;
      return {
        id: b.id,
        name: b.name,
        displayCode: b.displayCode || 'MAIN',
        serviceMode: b.serviceMode,
        tenantId: b.tenantId,
        tenantName: b.tenant.displayName || b.tenant.legalName || 'Tenant',
        totalTables: b._count.diningTables,
        activeTables: bOccupied,
        openSessions: b._count.tableSessions,
        periodGmv: bGmv,
      };
    });

    return {
      summary: {
        ...period.totals,
        activeTablesCount: occupiedByBranch.reduce(
          (sum, r) => sum + r._count,
          0,
        ),
        totalTablesCount: tableCount,
      },
      branches: branchesSummary,
      dailyBreakdown: period.dailyBreakdown,
      dailyPagination: period.dailyPagination,
      activeTables,
      tablePagination: {
        page: safeTablePage,
        limit: tableLimit,
        total: filteredTablesTotal,
        totalPages: tableTotalPages,
      },
      movements: movementResult.movements,
      movementPagination: movementResult.pagination,
    };
  }
}
