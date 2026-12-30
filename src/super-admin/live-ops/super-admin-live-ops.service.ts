import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  GetLiveOpsQueryDto,
  LiveOpsOrderDto,
  LiveOpsOrderItemDto,
  LiveOpsResponseDto,
} from '../dto/super-admin-dashboard.dto';

const QUEUED_STATES = new Set(['QUEUED', 'NEW', 'PENDING']);
const PREPARING_STATES = new Set(['ACKNOWLEDGED', 'IN_PROGRESS', 'PREPARING']);
const TERMINAL_STATES = new Set([
  'READY',
  'DELIVERED',
  'SERVED',
  'CANCELLED',
  'CANNOT_PREPARE',
]);

function resolveOrderBillStatus(
  bill: {
    status: string;
    totalAmount: unknown;
    amountPaid: unknown;
    paidAt: Date | null;
  } | null,
): string {
  if (!bill) return 'PENDING';
  const total = Number(bill.totalAmount ?? 0);
  const paid = Number(bill.amountPaid ?? 0);
  if (
    bill.paidAt != null ||
    bill.status === 'PAID' ||
    bill.status === 'SETTLED' ||
    bill.status === 'CLOSED' ||
    (total > 0 && paid >= total)
  ) {
    return 'PAID';
  }
  if (bill.status === 'CANCELLED') return 'CANCELLED';
  if (paid > 0) return 'PARTIAL';
  return 'UNPAID';
}

@Injectable()
export class SuperAdminLiveOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async getLiveOps(
    userId: string,
    query: GetLiveOpsQueryDto = {},
  ): Promise<LiveOpsResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const nowMs = Date.now();
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const search = query.search?.trim();
    const onlyLive =
      String(query.onlyLive || '').toLowerCase() === 'true' ||
      query.onlyLive === '1';

    const openSessionWhere = {
      closedAt: null,
      status: { not: 'CLOSED' as const },
    };
    const unpaidBillWhere = {
      paidAt: null,
      status: { notIn: ['SETTLED', 'CLOSED', 'CANCELLED'] },
    };

    const activeOrderWhere = {
      OR: [
        { tableSession: openSessionWhere },
        { roomSession: openSessionWhere },
        { outsideOrder: openSessionWhere },
      ],
      branch: { status: 'ACTIVE' as const },
    };

    const branchWhere = {
      status: 'ACTIVE' as const,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' as const } },
              {
                displayCode: { contains: search, mode: 'insensitive' as const },
              },
              {
                tenant: {
                  displayName: {
                    contains: search,
                    mode: 'insensitive' as const,
                  },
                },
              },
            ],
          }
        : {}),
      ...(onlyLive
        ? {
            OR: [
              { tableSessions: { some: openSessionWhere } },
              { orders: { some: { tableSession: openSessionWhere } } },
              { bills: { some: unpaidBillWhere } },
            ],
          }
        : {}),
    };

    const [
      activeBranchesTotal,
      filteredBranchTotal,
      openSessions,
      openOrders,
      unpaidBillsData,
      activeStaffClockedIn,
      sessionTenants,
      orderTenants,
      activeItemsSummary,
      branches,
    ] = await Promise.all([
      this.prisma.branch.count({ where: { status: 'ACTIVE' } }),
      this.prisma.branch.count({ where: branchWhere }),
      this.prisma.tableSession.count({
        where: { ...openSessionWhere, branch: { status: 'ACTIVE' } },
      }),
      this.prisma.order.count({ where: activeOrderWhere }),
      this.prisma.bill.findMany({
        where: { ...unpaidBillWhere, branch: { status: 'ACTIVE' } },
        select: { branchId: true, totalAmount: true, amountPaid: true },
      }),
      this.prisma.shiftSession.count({
        where: {
          state: 'OPEN',
          clockOutAt: null,
          branch: { status: 'ACTIVE' },
        },
      }),
      this.prisma.tableSession.findMany({
        where: { ...openSessionWhere, branch: { status: 'ACTIVE' } },
        distinct: ['tenantId'],
        select: { tenantId: true },
      }),
      this.prisma.order.findMany({
        where: activeOrderWhere,
        distinct: ['tenantId'],
        select: { tenantId: true },
      }),
      this.prisma.orderItem.findMany({
        where: {
          order: activeOrderWhere,
          state: { notIn: ['CANCELLED', 'CANNOT_PREPARE'] },
        },
        select: {
          state: true,
          confirmedAt: true,
          expectedPrepMinutesSnapshot: true,
        },
      }),
      this.prisma.branch.findMany({
        where: branchWhere,
        include: {
          tenant: {
            select: {
              displayName: true,
              legalName: true,
              currencyCode: true,
            },
          },
          _count: {
            select: {
              diningTables: true,
              tableSessions: { where: openSessionWhere },
              orders: { where: activeOrderWhere },
              bills: { where: unpaidBillWhere },
            },
          },
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    let unpaidBillsAmount = 0;
    const unpaidAmountByBranch = new Map<string, number>();
    for (const bill of unpaidBillsData) {
      const gap = Math.max(
        0,
        Number(bill.totalAmount ?? 0) - Number(bill.amountPaid ?? 0),
      );
      unpaidBillsAmount += gap;
      unpaidAmountByBranch.set(
        bill.branchId,
        (unpaidAmountByBranch.get(bill.branchId) ?? 0) + gap,
      );
    }

    let preparingItems = 0;
    let readyItems = 0;
    let delayedItems = 0;
    for (const it of activeItemsSummary) {
      const elapsed = Math.max(
        0,
        Math.floor((nowMs - it.confirmedAt.getTime()) / 60000),
      );
      const sla = it.expectedPrepMinutesSnapshot ?? 15;
      if (QUEUED_STATES.has(it.state) || PREPARING_STATES.has(it.state)) {
        preparingItems += 1;
        if (elapsed > sla) delayedItems += 1;
      } else if (it.state === 'READY') {
        readyItems += 1;
      }
    }

    const pageBranchIds = branches.map((b) => b.id);
    const [branchOpenShifts, branchOrdersRaw] =
      pageBranchIds.length > 0
        ? await Promise.all([
            this.prisma.shiftSession.groupBy({
              by: ['branchId'],
              where: {
                branchId: { in: pageBranchIds },
                state: 'OPEN',
                clockOutAt: null,
              },
              _count: { _all: true },
            }),
            this.prisma.order.findMany({
              where: {
                branchId: { in: pageBranchIds },
                OR: [
                  { tableSession: openSessionWhere },
                  { roomSession: openSessionWhere },
                  { outsideOrder: openSessionWhere },
                ],
              },
              orderBy: { confirmedAt: 'desc' },
              take: pageBranchIds.length * 30,
              select: {
                id: true,
                branchId: true,
                confirmedAt: true,
                createdBy: {
                  select: { employeeDisplayName: true },
                },
                tableSession: {
                  select: {
                    sessionKind: true,
                    customerName: true,
                    table: { select: { displayName: true, displayNumber: true } },
                    bill: {
                      select: {
                        billNumber: true,
                        status: true,
                        totalAmount: true,
                        amountPaid: true,
                        paidAt: true,
                      },
                    },
                  },
                },
                roomSession: {
                  select: {
                    hotelRoom: { select: { roomNumber: true } },
                    bill: {
                      select: {
                        billNumber: true,
                        status: true,
                        totalAmount: true,
                        amountPaid: true,
                        paidAt: true,
                      },
                    },
                  },
                },
                outsideOrder: {
                  select: {
                    destinationName: true,
                    customerName: true,
                    bills: {
                      take: 1,
                      select: {
                        billNumber: true,
                        status: true,
                        totalAmount: true,
                        amountPaid: true,
                        paidAt: true,
                      },
                    },
                  },
                },
                items: {
                  orderBy: { confirmedAt: 'asc' },
                  select: {
                    id: true,
                    itemNameSnapshot: true,
                    quantity: true,
                    unitPriceSnapshot: true,
                    stationNameSnapshot: true,
                    expectedPrepMinutesSnapshot: true,
                    specialInstruction: true,
                    state: true,
                    confirmedAt: true,
                    modifiers: {
                      select: { optionNameSnapshot: true },
                    },
                  },
                },
              },
            }),
          ])
        : [[], []];

    const shiftCountByBranch = new Map<string, number>();
    for (const row of branchOpenShifts) {
      shiftCountByBranch.set(row.branchId, row._count._all);
    }

    const ordersByBranch = new Map<string, LiveOpsOrderDto[]>();
    const kdsByBranch = new Map<
      string,
      { queued: number; preparing: number; ready: number; delayed: number }
    >();

    for (const ord of branchOrdersRaw) {
      let kds = kdsByBranch.get(ord.branchId);
      if (!kds) {
        kds = { queued: 0, preparing: 0, ready: 0, delayed: 0 };
        kdsByBranch.set(ord.branchId, kds);
      }

      const items: LiveOpsOrderItemDto[] = ord.items.map((it) => {
        const elapsed = Math.max(
          0,
          Math.floor((nowMs - it.confirmedAt.getTime()) / 60000),
        );
        const sla = it.expectedPrepMinutesSnapshot ?? 15;
        const isActiveItem = !TERMINAL_STATES.has(it.state);
        const isDelayed = isActiveItem && elapsed > sla;

        if (QUEUED_STATES.has(it.state)) kds.queued += 1;
        else if (PREPARING_STATES.has(it.state)) kds.preparing += 1;
        else if (it.state === 'READY') kds.ready += 1;
        if (isDelayed) kds.delayed += 1;

        return {
          id: it.id,
          itemName: it.itemNameSnapshot,
          quantity: it.quantity,
          unitPrice: Number(it.unitPriceSnapshot ?? 0),
          stationName: it.stationNameSnapshot || 'Kitchen',
          state: it.state,
          elapsedMinutes: elapsed,
          isDelayed,
          modifiers: it.modifiers?.map((m) => m.optionNameSnapshot) ?? [],
          specialInstruction: it.specialInstruction ?? null,
        };
      });

      const orderElapsed = Math.max(
        0,
        Math.floor((nowMs - ord.confirmedAt.getTime()) / 60000),
      );
      const anyDelayed = items.some((x) => x.isDelayed);

      let sourceType: LiveOpsOrderDto['sourceType'] = 'DINE_IN';
      let sourceLabel = 'Dine-In';
      if (ord.tableSession) {
        if (ord.tableSession.sessionKind === 'CALL_PICKUP') {
          sourceType = 'CALL_PICKUP';
          sourceLabel = ord.tableSession.customerName
            ? `Call Pickup · ${ord.tableSession.customerName}`
            : 'Call Pickup';
        } else {
          sourceType = 'DINE_IN';
          sourceLabel =
            ord.tableSession.table?.displayName ||
            (ord.tableSession.table?.displayNumber != null
              ? `Table ${ord.tableSession.table.displayNumber}`
              : 'Dine-In');
        }
      } else if (ord.roomSession) {
        sourceType = 'ROOM';
        sourceLabel = ord.roomSession.hotelRoom?.roomNumber
          ? `Room ${ord.roomSession.hotelRoom.roomNumber}`
          : 'Room Service';
      } else if (ord.outsideOrder) {
        sourceType = 'OUTSIDE';
        sourceLabel =
          ord.outsideOrder.destinationName ||
          ord.outsideOrder.customerName ||
          'Outside Order';
      }

      const bill =
        ord.tableSession?.bill ??
        ord.roomSession?.bill ??
        ord.outsideOrder?.bills?.[0] ??
        null;

      const dto: LiveOpsOrderDto = {
        orderId: ord.id,
        confirmedAt: ord.confirmedAt.toISOString(),
        elapsedMinutes: orderElapsed,
        delayed: anyDelayed,
        sourceType,
        sourceLabel,
        waiterName: ord.createdBy?.employeeDisplayName || 'Staff',
        billNumber: bill?.billNumber ?? null,
        billStatus: resolveOrderBillStatus(bill),
        billTotal: Number(bill?.totalAmount ?? 0),
        amountPaid: Number(bill?.amountPaid ?? 0),
        items,
      };

      const list = ordersByBranch.get(ord.branchId) ?? [];
      if (list.length < 30) {
        list.push(dto);
        ordersByBranch.set(ord.branchId, list);
      }
    }

    const liveTenantIds = new Set([
      ...sessionTenants.map((row) => row.tenantId),
      ...orderTenants.map((row) => row.tenantId),
    ]);

    return {
      summary: {
        openSessions,
        openOrders,
        unpaidBills: unpaidBillsData.length,
        unpaidBillsAmount: Math.round(unpaidBillsAmount * 100) / 100,
        activeBranches: activeBranchesTotal,
        liveTenants: liveTenantIds.size,
        activeStaffClockedIn,
        preparingItems,
        readyItems,
        delayedItems,
        currencyCode: 'ETB',
      },
      branches: branches.map((branch) => ({
        branchId: branch.id,
        branchName: branch.name,
        branchCode: branch.displayCode || 'MAIN',
        tenantId: branch.tenantId,
        tenantName:
          branch.tenant.displayName || branch.tenant.legalName || 'Tenant',
        currencyCode: branch.tenant.currencyCode || 'ETB',
        status: branch.status,
        openSessions: branch._count.tableSessions,
        openOrders: branch._count.orders,
        unpaidBills: branch._count.bills,
        unpaidAmount:
          Math.round((unpaidAmountByBranch.get(branch.id) ?? 0) * 100) / 100,
        tableCount: branch._count.diningTables,
        clockedInStaff: shiftCountByBranch.get(branch.id) ?? 0,
        kds: kdsByBranch.get(branch.id) ?? {
          queued: 0,
          preparing: 0,
          ready: 0,
          delayed: 0,
        },
        activeOrders: ordersByBranch.get(branch.id) ?? [],
      })),
      pagination: {
        page,
        limit,
        total: filteredBranchTotal,
        totalPages: Math.max(1, Math.ceil(filteredBranchTotal / limit) || 1),
      },
    };
  }
}
