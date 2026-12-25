import {
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  GetTenantActivityQueryDto,
  TenantActivityResponseDto,
} from '../dto/super-admin-dashboard.dto';
import { activitySummary } from '../activity-summary';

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

    const businessDateRange = {
      gte: startBusinessDate,
      lte: endBusinessDate,
    };
    const timestampRange = {
      gte: startDate,
      lte: endDate,
    };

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
    const tableLimit = query.tableLimit ?? 16;
    const [
      tableCount,
      occupiedByBranch,
      branches,
      diningTables,
      bills,
      payments,
      tableSessions,
      orders,
      shifts,
      cashDrops,
      financeEntries,
      period,
      inventoryEntries,
      auditEvents,
    ] = await Promise.all([
      this.prisma.diningTable.count({ where: floor }),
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
      this.prisma.diningTable.findMany({
        where: { ...floor, ...availability },
        skip: ((query.tablePage ?? 1) - 1) * tableLimit,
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
        orderBy: [{ branchId: 'asc' }, { sortOrder: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.bill.findMany({
        where: {
          ...scopeWhere,
          businessDate: businessDateRange,
        },
        include: {
          branch: true,
          tenant: true,
          generatedBy: true,
          tableSession: { include: { table: true } },
        },
        orderBy: { generatedAt: 'desc' },
        take: 400,
      }),
      this.prisma.payment.findMany({
        where: {
          ...scopeWhere,
          businessDate: businessDateRange,
        },
        include: {
          branch: true,
          tenant: true,
          collector: true,
          bill: true,
        },
        orderBy: { initiatedAt: 'desc' },
        take: 400,
      }),
      this.prisma.tableSession.findMany({
        where: {
          ...scopeWhere,
          businessDate: businessDateRange,
        },
        include: {
          branch: true,
          tenant: true,
          table: true,
          primaryWaiter: true,
          bill: true,
          orders: true,
        },
        orderBy: { openedAt: 'desc' },
        take: 400,
      }),
      this.prisma.order.findMany({
        where: {
          ...scopeWhere,
          businessDate: businessDateRange,
        },
        include: {
          branch: true,
          tenant: true,
          createdBy: true,
          tableSession: { include: { table: true } },
          items: { select: { itemNameSnapshot: true, quantity: true } },
        },
        orderBy: { confirmedAt: 'desc' },
        take: 300,
      }),
      this.prisma.shiftSession.findMany({
        where: {
          ...scopeWhere,
          businessDate: businessDateRange,
        },
        include: {
          branch: true,
          tenant: true,
          membership: true,
          role: true,
        },
        orderBy: { clockInAt: 'desc' },
        take: 300,
      }),
      this.prisma.cashDrop.findMany({
        where: {
          ...scopeWhere,
          businessDate: businessDateRange,
        },
        include: {
          branch: true,
          tenant: true,
          waiter: true,
          receivedBy: true,
        },
        orderBy: { initiatedAt: 'desc' },
        take: 200,
      }),
      this.prisma.manualFinanceEntry.findMany({
        where: {
          ...scopeWhere,
          businessDate: businessDateRange,
          status: { not: 'VOID' },
        },
        include: {
          branch: true,
          tenant: true,
          createdBy: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      activitySummary(this.prisma,scopeWhere,startBusinessDate,endBusinessDate),
      this.prisma.inventoryLedgerEntry.findMany({
        where: {
          ...(tenantId ? { tenantId } : {}),
          ...(branchId ? { branchId } : {}),
          createdAt: timestampRange,
        },
        include: {
          branch: true,
          tenant: true,
          ingredient: true,
          createdBy: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.prisma.auditEvent.findMany({
        where: {
          ...(tenantId ? { tenantId } : {}),
          ...(branchId ? { branchId } : {}),
          occurredAt: timestampRange,
        },
        include: {
          branch: true,
          tenant: true,
          actorUser: true,
          actorStaff: true,
        },
        orderBy: { occurredAt: 'desc' },
        take: 200,
      }),
    ]);

    // 1. Active Tables & Live Floor status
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

    const {dailyBreakdown,gmvByBranch,totals}=period;

    // 3.Unified Chronological Movement Feed
    type MovementItem = {
      id: string;
      timestamp: string;
      category: 'SALES' | 'TABLES' | 'CASH' | 'INVENTORY' | 'SHIFTS' | 'AUDIT';
      title: string;
      subtitle: string;
      amount: number | null;
      status: string;
      actorName: string;
      branchName: string;
      tenantName: string;
    };

    const allMovements: MovementItem[] = [];

    if (movementType === 'ALL' || movementType === 'SALES') {
      for (const b of bills.slice(0, 100)) {
        const tableLabel = b.tableSession?.table?.displayName
          ? ` · ${b.tableSession.table.displayName}`
          : '';
        allMovements.push({
          id: `bill-${b.id}`,
          timestamp: (b.paidAt ?? b.generatedAt).toISOString(),
          category: 'SALES',
          title: `Bill ${b.billNumber}${tableLabel}`,
          subtitle: `Generated by ${b.generatedBy.employeeDisplayName}`,
          amount: Number(b.totalAmount),
          status: b.status,
          actorName: b.generatedBy.employeeDisplayName,
          branchName: b.branch.name,
          tenantName: b.tenant.displayName || b.tenant.legalName || 'Tenant',
        });
      }
      for (const p of payments.slice(0, 100)) {
        allMovements.push({
          id: `pay-${p.id}`,
          timestamp: (p.collectedAt ?? p.initiatedAt).toISOString(),
          category: 'SALES',
          title: `Payment (${p.method}${p.transferChannel ? ` · ${p.transferChannel}` : ''}) — Bill ${p.bill.billNumber}`,
          subtitle: `Collected by ${p.collector.employeeDisplayName}`,
          amount: Number(p.amount),
          status: p.status,
          actorName: p.collector.employeeDisplayName,
          branchName: p.branch.name,
          tenantName: p.tenant.displayName || p.tenant.legalName || 'Tenant',
        });
      }
    }

    if (movementType === 'ALL' || movementType === 'TABLES') {
      for (const ts of tableSessions.slice(0, 100)) {
        allMovements.push({
          id: `ts-${ts.id}`,
          timestamp: (ts.closedAt ?? ts.openedAt).toISOString(),
          category: 'TABLES',
          title: `${ts.table.displayName} Session (${ts.status})`,
          subtitle: `Waiter: ${ts.primaryWaiter.employeeDisplayName} · ${ts.orders.length} order(s)${ts.guestCount ? ` · ${ts.guestCount} guests` : ''}`,
          amount: ts.bill ? Number(ts.bill.totalAmount) : null,
          status: ts.status,
          actorName: ts.primaryWaiter.employeeDisplayName,
          branchName: ts.branch.name,
          tenantName: ts.tenant.displayName || ts.tenant.legalName || 'Tenant',
        });
      }
      for (const o of orders.slice(0, 80)) {
        const itemSummary = o.items
          .slice(0, 3)
          .map((i) => `${i.quantity}x ${i.itemNameSnapshot}`)
          .join(', ');
        allMovements.push({
          id: `ord-${o.id}`,
          timestamp: o.confirmedAt.toISOString(),
          category: 'TABLES',
          title: `Order Confirmed${o.tableSession?.table ? ` · ${o.tableSession.table.displayName}` : ''}`,
          subtitle: itemSummary || `${o.items.length} items`,
          amount: null,
          status: o.status,
          actorName: o.createdBy.employeeDisplayName,
          branchName: o.branch.name,
          tenantName: o.tenant.displayName || o.tenant.legalName || 'Tenant',
        });
      }
    }

    if (movementType === 'ALL' || movementType === 'CASH') {
      for (const cd of cashDrops.slice(0, 80)) {
        allMovements.push({
          id: `cd-${cd.id}`,
          timestamp: (cd.receivedAt ?? cd.initiatedAt).toISOString(),
          category: 'CASH',
          title: `Cash Drop (${cd.status})`,
          subtitle: `Waiter: ${cd.waiter.employeeDisplayName}${cd.receivedBy ? ` → Cashier: ${cd.receivedBy.employeeDisplayName}` : ''}`,
          amount: Number(cd.countedAmount ?? cd.declaredAmount),
          status: cd.status,
          actorName: cd.waiter.employeeDisplayName,
          branchName: cd.branch.name,
          tenantName: cd.tenant.displayName || cd.tenant.legalName || 'Tenant',
        });
      }
      for (const fe of financeEntries.slice(0, 80)) {
        allMovements.push({
          id: `fin-${fe.id}`,
          timestamp: fe.createdAt.toISOString(),
          category: 'CASH',
          title: `${fe.direction}: ${fe.label}`,
          subtitle: `Settled via ${fe.settledVia} · By ${fe.createdBy.employeeDisplayName}`,
          amount: Number(fe.amount),
          status: fe.direction,
          actorName: fe.createdBy.employeeDisplayName,
          branchName: fe.branch.name,
          tenantName: fe.tenant.displayName || fe.tenant.legalName || 'Tenant',
        });
      }
    }

    if (movementType === 'ALL' || movementType === 'INVENTORY') {
      for (const inv of inventoryEntries.slice(0, 80)) {
        const qty = Number(inv.quantityDelta);
        allMovements.push({
          id: `inv-${inv.id}`,
          timestamp: inv.createdAt.toISOString(),
          category: 'INVENTORY',
          title: `Stock ${inv.entryType.replace(/_/g, ' ')}: ${inv.ingredient.name} (${qty > 0 ? `+${qty}` : qty})`,
          subtitle: inv.note || inv.supplierNote || 'Inventory ledger movement',
          amount: inv.unitCostSnapshot
            ? Math.abs(qty) * Number(inv.unitCostSnapshot)
            : null,
          status: inv.entryType,
          actorName: inv.createdBy?.employeeDisplayName || 'System',
          branchName: inv.branch?.name || 'Central Warehouse',
          tenantName:
            inv.tenant.displayName || inv.tenant.legalName || 'Tenant',
        });
      }
    }

    if (movementType === 'ALL' || movementType === 'SHIFTS') {
      for (const s of shifts.slice(0, 80)) {
        allMovements.push({
          id: `shift-${s.id}`,
          timestamp: (s.clockOutAt ?? s.clockInAt).toISOString(),
          category: 'SHIFTS',
          title: `Shift ${s.state === 'OPEN' ? 'Clock-In' : 'Completed'} — ${s.membership.employeeDisplayName}`,
          subtitle: `Role: ${s.role?.name || s.role?.code || 'Staff'}${s.lateByMinutes > 0 ? ` · Late ${s.lateByMinutes}m` : ''}`,
          amount: null,
          status: s.state,
          actorName: s.membership.employeeDisplayName,
          branchName: s.branch.name,
          tenantName: s.tenant.displayName || s.tenant.legalName || 'Tenant',
        });
      }
    }

    if (movementType === 'ALL' || movementType === 'AUDIT') {
      for (const ae of auditEvents.slice(0, 80)) {
        allMovements.push({
          id: `aud-${ae.id}`,
          timestamp: ae.occurredAt.toISOString(),
          category: 'AUDIT',
          title: ae.action.replace(/_/g, ' '),
          subtitle: ae.reason || `${ae.entityType} event`,
          amount: null,
          status: ae.entityType,
          actorName:
            ae.actorStaff?.employeeDisplayName ||
            ae.actorUser?.displayName ||
            'Platform',
          branchName: ae.branch?.name || 'Platform',
          tenantName:
            ae.tenant?.displayName || ae.tenant?.legalName || 'Platform',
        });
      }
    }

    allMovements.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    const search = query.movementSearch?.trim().toLowerCase();
    const filteredMovements = search
      ? allMovements.filter(
          (m) =>
            m.title.toLowerCase().includes(search) ||
            m.subtitle.toLowerCase().includes(search) ||
            m.actorName.toLowerCase().includes(search) ||
            m.branchName.toLowerCase().includes(search) ||
            m.tenantName.toLowerCase().includes(search),
        )
      : allMovements;

    const totalMovements = filteredMovements.length;
    const mPage = Math.max(1, Number(query.movementPage) || 1);
    const mLimit = query.movementLimit
      ? Math.max(1, Math.min(500, Number(query.movementLimit)))
      : 25;
    const mTotalPages = Math.max(1, Math.ceil(totalMovements / mLimit));
    const startIdx = (mPage - 1) * mLimit;
    const paginatedMovements = filteredMovements.slice(
      startIdx,
      startIdx + mLimit,
    );

    const branchesSummary = branches.map((b) => {
      const bOccupied =
        occupiedByBranch.find((row) => row.branchId === b.id)?._count ?? 0;
      const bGmv = gmvByBranch.get(b.id)?.toNumber()??0;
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
        ...totals,
        activeTablesCount: occupiedByBranch.reduce(
          (sum, r) => sum + r._count,
          0,
        ),
        totalTablesCount: tableCount,
      },
      branches: branchesSummary,
      dailyBreakdown,
      activeTables,
      movements: paginatedMovements,
      movementPagination: {
        page: mPage,
        limit: mLimit,
        total: totalMovements,
        totalPages: mTotalPages,
      },
    };
  }
}
