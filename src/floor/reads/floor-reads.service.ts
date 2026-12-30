import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { businessDateUtc } from '../../common/business-date';
import { ActiveWaiterColleaguesResponseDto } from '../dto/active-waiter-colleagues.dto';
import {
  FloorTableDto,
  FloorTablesResponseDto,
} from '../dto/floor-tables-response.dto';
import {
  DispatcherBoardResponseDto,
  DispatcherCallDto,
} from '../dto/dispatcher-board.dto';
import { TableSessionResponseDto } from '../dto/table-session-response.dto';
import { FloorAccessService } from '../access/floor-access.service';
import {
  CALL_PICKUP_LOCATION,
  COOKING_STATES,
  OPEN_SESSION,
  QUEUED_STATES,
  READY_STATE,
  BranchBusinessDay,
} from '../shared/floor-constants';
import { syncDiningTableOccupancyTx } from '../shared/floor-session-label.util';

@Injectable()
export class FloorReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly casl: CaslService,
    private readonly access: FloorAccessService,
  ) {}

  async listFloor(userId: string): Promise<FloorTablesResponseDto> {
    const context = await this.access.requireBranch(userId);
    return this.loadFloor(context);
  }

  async listWaiterTables(
    userId: string,
    view: string = 'all',
  ): Promise<FloorTablesResponseDto> {
    const context = await this.access.requireBranch(userId);
    if (context.roleCode !== 'WAITER') {
      throw new ForbiddenException('Waiter tables are for waiters only.');
    }
    const day = await this.access.resolveBranchBusinessDay(context.branchId);

    const floor = await this.loadFloor(context, day.timeZone, day);
    const shiftDefinitionId = await this.access.resolveActiveShiftDefinitionId(
      context,
      day,
    );

    // Per-table coverage for the active shift and current business day of week.
    const coverageByTable = new Map<string, string>();
    if (shiftDefinitionId && context.branchId) {
      const rows = await this.prisma.diningTableShiftCoverage.findMany({
        where: {
          branchId: context.branchId,
          shiftDefinitionId,
          dayCode: day.dayCode,
        },
        select: { diningTableId: true, waiterMembershipId: true },
      });
      for (const row of rows) {
        coverageByTable.set(row.diningTableId, row.waiterMembershipId);
      }
    }

    const filtered = floor.data.filter((table) => {
      // Move/merge picker: any dine-in table on the branch (not only my coverage).
      if (view === 'transfer') {
        return table.locationCode !== CALL_PICKUP_LOCATION;
      }
      const coverageWaiterId = coverageByTable.get(table.tableId);
      const assignedToMe = coverageWaiterId === context.staffMembershipId;
      if (!assignedToMe && !table.mine) return false;
      if (view === 'available') return !table.tableSessionId;
      if (view === 'my') return table.mine;
      if (view === 'attention') {
        return (
          table.sessionStatus === 'ATTENTION_REQUIRED' ||
          table.sessionStatus === 'BILL_REQUESTED' ||
          table.delayedItemCount > 0 ||
          table.readyItemCount > 0
        );
      }
      return true;
    });

    const visibleLocationIds = new Set(
      filtered.map((table) => table.locationId).filter(Boolean),
    );
    return {
      locations: floor.locations.filter((location) =>
        visibleLocationIds.has(location.id),
      ),
      data: filtered,
    };
  }

  async getSession(
    userId: string,
    tableSessionId: string,
  ): Promise<TableSessionResponseDto> {
    const context = await this.access.requireBranch(userId);
    const session = await this.prisma.tableSession.findFirst({
      where: {
        id: tableSessionId,
        branchId: context.branchId!,
      },
      include: {
        table: { include: { location: true } },
        primaryWaiter: true,
      },
    });
    if (!session) {
      throw new NotFoundException('Table session not found.');
    }
    return this.toSessionDto(session, context.staffMembershipId);
  }

  async listActiveWaiterColleagues(
    userId: string,
  ): Promise<ActiveWaiterColleaguesResponseDto> {
    const context = await this.access.requireBranch(userId);
    if (
      context.roleCode !== 'WAITER' &&
      context.roleCode !== 'DISPATCHER' &&
      !this.casl.can(context, 'manage', 'Floor')
    ) {
      throw new ForbiddenException('Not allowed to list active waiters.');
    }

    const waiterRoles = ['WAITER', 'DISPATCHER'];
    const shifts = await this.prisma.shiftSession.findMany({
      where: {
        branchId: context.branchId!,
        clockOutAt: null,
        state: 'OPEN',
        membership: { status: 'ACTIVE' },
        OR: [
          { role: { code: { in: waiterRoles } } },
          {
            membership: {
              roleAssignments: {
                some: {
                  status: 'ACTIVE',
                  revokedAt: null,
                  role: { code: { in: waiterRoles } },
                },
              },
            },
          },
        ],
      },
      include: {
        membership: {
          select: { id: true, employeeDisplayName: true },
        },
      },
      orderBy: { clockInAt: 'asc' },
    });

    return {
      data: shifts
        .filter((s) => s.membership.id !== context.staffMembershipId)
        .map((s) => ({
          membershipId: s.membership.id,
          displayName: s.membership.employeeDisplayName,
          shiftSessionId: s.id,
        })),
    };
  }

  async listDispatcherBoard(
    userId: string,
  ): Promise<DispatcherBoardResponseDto> {
    const context = await this.access.requireDispatcherOnShift(userId);

    const orders = await this.prisma.outsideOrder.findMany({
      where: {
        branchId: context.branchId!,
        source: 'DISPATCHER',
        status: { not: 'CLOSED' },
      },
      include: {
        bills: {
          take: 1,
          orderBy: { generatedAt: 'desc' },
          select: { status: true },
        },
        items: { select: { state: true, cancelledAt: true } },
      },
      orderBy: { openedAt: 'desc' },
      take: 200,
    });

    const data: DispatcherCallDto[] = orders.map((order) => {
      const activeItems = order.items.filter(
        (item) => !item.cancelledAt && item.state !== 'CANCELLED',
      );
      const queuedItemCount = activeItems.filter((item) =>
        QUEUED_STATES.includes(item.state),
      ).length;
      const cookingItemCount = activeItems.filter((item) =>
        COOKING_STATES.includes(item.state),
      ).length;
      const readyItemCount = activeItems.filter(
        (item) => item.state === READY_STATE,
      ).length;
      const bill = order.bills[0] ?? null;
      const hasBill = Boolean(bill);
      const billStatus = bill?.status ?? null;
      let boardColumn = 'OPEN';
      if (
        order.status === 'PAID' ||
        billStatus === 'PAID' ||
        billStatus === 'CLOSED'
      ) {
        boardColumn = 'PAID';
      } else if (hasBill || order.status === 'BILL_REQUESTED') {
        boardColumn = 'READY_TO_PAY';
      } else if (cookingItemCount > 0 || readyItemCount > 0) {
        boardColumn = 'IN_KITCHEN';
      } else if (queuedItemCount > 0 || activeItems.length > 0) {
        boardColumn = 'QUEUED';
      }

      return {
        outsideOrderId: order.id,
        destinationName: order.destinationName,
        customerName: order.customerName || order.destinationName || 'Guest',
        customerPhone: order.customerPhone,
        status: order.status,
        boardColumn,
        openedAt: order.openedAt,
        version: order.version,
        queuedItemCount,
        cookingItemCount,
        readyItemCount,
        hasBill,
        billStatus,
        mine: order.createdByMembershipId === context.staffMembershipId,
      };
    });

    return { data };
  }

  async listDispatcherUnpaidBills(
    userId: string,
    opts?: { from?: string; to?: string },
  ) {
    const context = await this.access.requireDispatcherOnShift(userId);

    const fromYmd = opts?.from?.trim() || undefined;
    const toYmd = opts?.to?.trim() || fromYmd;
    const businessDateFilter =
      fromYmd && toYmd
        ? {
            gte: businessDateUtc(new Date(`${fromYmd}T12:00:00`)),
            lte: businessDateUtc(new Date(`${toYmd}T12:00:00`)),
          }
        : undefined;

    const bills = await this.prisma.bill.findMany({
      where: {
        branchId: context.branchId!,
        status: { in: ['GENERATED', 'PAYMENT_PENDING'] },
        ...(businessDateFilter ? { businessDate: businessDateFilter } : {}),
        outsideOrder: {
          source: 'DISPATCHER',
          createdByMembershipId: context.staffMembershipId!,
        },
      },
      include: {
        outsideOrder: {
          select: {
            id: true,
            customerName: true,
            customerPhone: true,
            destinationName: true,
            status: true,
            closedAt: true,
          },
        },
      },
      orderBy: { generatedAt: 'desc' },
      take: 200,
    });

    return {
      data: bills.map((bill) => ({
        billId: bill.id,
        billNumber: bill.billNumber,
        status: bill.status,
        totalAmount: bill.totalAmount.toFixed(2),
        amountPaid: bill.amountPaid.toFixed(2),
        businessDate: bill.businessDate,
        generatedAt: bill.generatedAt,
        outsideOrderId: bill.outsideOrderId!,
        customerName:
          bill.outsideOrder?.customerName ||
          bill.outsideOrder?.destinationName ||
          'Guest',
        customerPhone: bill.outsideOrder?.customerPhone ?? null,
        callStatus: bill.outsideOrder?.status ?? 'OPEN',
        callClosed: Boolean(bill.outsideOrder?.closedAt),
      })),
    };
  }

  async autoClosePastDayTables(
    branchId: string,
    day?: BranchBusinessDay,
  ): Promise<void> {
    const resolved = day ?? (await this.access.resolveBranchBusinessDay(branchId));
    const now = resolved.now;
    const todayDate = resolved.businessDate;
    const staleSessions = await this.prisma.tableSession.findMany({
      where: {
        branchId,
        sessionKind: 'DINE_IN',
        closedAt: null,
        status: { not: 'CLOSED' },
        businessDate: { lt: todayDate },
      },
      select: {
        id: true,
        tableId: true,
        status: true,
        orderItems: {
          where: {
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
          select: { id: true },
          take: 1,
        },
      },
    });
    const closableSessions = staleSessions.filter(
      (s) => s.status === 'PAID' || s.orderItems.length === 0,
    );
    if (closableSessions.length === 0) return;

    const sessionIds = closableSessions.map((s) => s.id);
    const tableIds = Array.from(new Set(closableSessions.map((s) => s.tableId)));
    const paidSessionIds = closableSessions
      .filter((s) => s.status === 'PAID')
      .map((s) => s.id);

    await this.prisma.$transaction(async (tx) => {
      await tx.tableSession.updateMany({
        where: { id: { in: sessionIds }, closedAt: null },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closeReason: 'AUTO_CLOSED_DAY_ROLLOVER',
          version: { increment: 1 },
        },
      });
      for (const tableId of tableIds) {
        await syncDiningTableOccupancyTx(tx, tableId);
      }
      await tx.tableAssignment.updateMany({
        where: { tableSessionId: { in: sessionIds }, releasedAt: null },
        data: { releasedAt: now },
      });
      if (paidSessionIds.length > 0) {
        await tx.bill.updateMany({
          where: {
            tableSessionId: { in: paidSessionIds },
            status: 'PAID',
          },
          data: {
            status: 'CLOSED',
            closedAt: now,
            version: { increment: 1 },
          },
        });
      }
    });
  }

  async loadFloor(
    context: AuthContextDto,
    branchTimeZone?: string,
    dayHint?: BranchBusinessDay,
  ): Promise<FloorTablesResponseDto> {
    const day =
      dayHint ?? (await this.access.resolveBranchBusinessDay(context.branchId));
    void branchTimeZone;
    if (context.branchId) {
      await this.autoClosePastDayTables(context.branchId, day);
    }

    const [branchSettings, locations, tables] = await Promise.all([
      this.prisma.branchSettings.findUnique({
        where: { branchId: context.branchId! },
        select: { allowMultipleSessionsPerTable: true },
      }),
      this.prisma.tableLocation.findMany({
        where: {
          branchId: context.branchId!,
          status: 'ACTIVE',
          archivedAt: null,
          NOT: { code: CALL_PICKUP_LOCATION },
        },
        select: {
          id: true,
          code: true,
          name: true,
          sortOrder: true,
          isVip: true,
        },
        orderBy: { sortOrder: 'asc' },
      }),
      // Slim select: UI only needs location scalars + open sessions + item states.
      this.prisma.diningTable.findMany({
        where: {
          branchId: context.branchId!,
          archivedAt: null,
          location: { NOT: { code: CALL_PICKUP_LOCATION } },
        },
        select: {
          id: true,
          displayName: true,
          displayNumber: true,
          locationId: true,
          status: true,
          isVip: true,
          version: true,
          location: {
            select: { name: true, code: true, isVip: true, sortOrder: true },
          },
          sessions: {
            where: OPEN_SESSION,
            orderBy: { openedAt: 'asc' },
            select: {
              id: true,
              status: true,
              customerName: true,
              openedAt: true,
              guestCount: true,
              primaryWaiterMembershipId: true,
              version: true,
              primaryWaiter: { select: { employeeDisplayName: true } },
              orderItems: {
                where: { cancelledAt: null },
                select: { state: true },
              },
            },
          },
        },
        orderBy: [{ location: { sortOrder: 'asc' } }, { sortOrder: 'asc' }],
      }),
    ]);
    const allowMultipleSessionsPerTable = Boolean(
      branchSettings?.allowMultipleSessionsPerTable,
    );

    const shiftDefinitionId = await this.access.resolveActiveShiftDefinitionId(
      context,
      day,
    );
    const coverageByTable = new Map<string, { id: string; name: string }>();
    if (shiftDefinitionId && context.branchId) {
      const rows = await this.prisma.diningTableShiftCoverage.findMany({
        where: {
          branchId: context.branchId,
          shiftDefinitionId,
          dayCode: day.dayCode,
        },
        select: {
          diningTableId: true,
          waiterMembershipId: true,
          waiter: { select: { employeeDisplayName: true } },
        },
      });
      for (const row of rows) {
        coverageByTable.set(row.diningTableId, {
          id: row.waiterMembershipId,
          name: row.waiter.employeeDisplayName,
        });
      }
    }

    const data: FloorTableDto[] = tables.map((table) => {
      const openSessions = table.sessions ?? [];
      const mineSessions = openSessions.filter(
        (s) => s.primaryWaiterMembershipId === context.staffMembershipId,
      );
      const session = mineSessions[0] ?? openSessions[0] ?? null;
      const itemsToAggregate =
        mineSessions.length > 0
          ? mineSessions.flatMap((s) => s.orderItems ?? [])
          : openSessions.flatMap((s) => s.orderItems ?? []);
      const effectiveVip = Boolean(table.isVip || table.location.isVip);
      const covered = coverageByTable.get(table.id);
      const assignedWaiterMembershipId = covered?.id ?? null;
      const assignedWaiterName = covered?.name ?? null;
      const guestSum = openSessions.reduce(
        (sum, s) => sum + (s.guestCount ?? 0),
        0,
      );
      return {
        tableId: table.id,
        displayName: table.displayName,
        displayNumber: table.displayNumber,
        locationId: table.locationId,
        locationName: table.location.name,
        locationCode: table.location.code ?? '',
        tableStatus: openSessions.length > 0 ? 'OCCUPIED' : table.status,
        tableSessionId: session?.id ?? null,
        sessionStatus: session?.status ?? null,
        customerName: session?.customerName ?? null,
        visitStartedAt: session?.openedAt ?? null,
        guestCount:
          openSessions.length > 1
            ? guestSum > 0
              ? guestSum
              : null
            : (session?.guestCount ?? null),
        primaryWaiterMembershipId: session?.primaryWaiterMembershipId ?? null,
        waiterName: session?.primaryWaiter?.employeeDisplayName ?? null,
        assignedWaiterMembershipId,
        assignedWaiterName,
        mine: mineSessions.length > 0,
        readyItemCount: itemsToAggregate.filter(
          (item) => item.state === READY_STATE,
        ).length,
        cookingItemCount: itemsToAggregate.filter((item) =>
          COOKING_STATES.includes(item.state),
        ).length,
        delayedItemCount: 0,
        isVip: table.isVip,
        effectiveVip,
        version: session?.version ?? table.version,
        openSessionCount: openSessions.length,
        sessions: openSessions.map((s) => {
          const sItems = s.orderItems ?? [];
          const chargeableCount = sItems.filter(
            (i) => !['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(i.state),
          ).length;
          return {
            tableSessionId: s.id,
            sessionStatus: s.status,
            customerName: s.customerName ?? null,
            guestCount: s.guestCount ?? null,
            openedAt: s.openedAt,
            primaryWaiterMembershipId: s.primaryWaiterMembershipId,
            waiterName: s.primaryWaiter?.employeeDisplayName ?? 'Server',
            mine: s.primaryWaiterMembershipId === context.staffMembershipId,
            readyItemCount: sItems.filter((item) => item.state === READY_STATE)
              .length,
            cookingItemCount: sItems.filter((item) =>
              COOKING_STATES.includes(item.state),
            ).length,
            delayedItemCount: 0,
            itemCount: chargeableCount,
            version: s.version,
          };
        }),
      };
    });

    return {
      allowMultipleSessionsPerTable,
      locations: locations.map((location) => ({
        id: location.id,
        code: location.code,
        name: location.name,
        sortOrder: location.sortOrder,
        isVip: location.isVip,
      })),
      data,
    };
  }

  toSessionDto(
    session: {
      id: string;
      tableId: string;
      status: string;
      sessionKind?: string | null;
      customerName?: string | null;
      customerPhone?: string | null;
      primaryWaiterMembershipId: string;
      guestCount: number | null;
      openedAt: Date;
      closedAt: Date | null;
      businessDate: Date;
      version: number;
      table: {
        displayName: string;
        displayNumber: string | null;
        location: { name: string };
      };
      primaryWaiter: { employeeDisplayName: string };
    },
    membershipId: string | null,
  ): TableSessionResponseDto {
    return {
      tableSessionId: session.id,
      tableId: session.tableId,
      displayName: session.table.displayName,
      displayNumber: session.table.displayNumber,
      locationName: session.table.location.name,
      status: session.status,
      sessionKind: session.sessionKind || 'DINE_IN',
      customerName: session.customerName ?? null,
      customerPhone: session.customerPhone ?? null,
      primaryWaiterMembershipId: session.primaryWaiterMembershipId,
      waiterName: session.primaryWaiter.employeeDisplayName,
      guestCount: session.guestCount,
      openedAt: session.openedAt,
      closedAt: session.closedAt,
      businessDate: session.businessDate.toISOString().slice(0, 10),
      version: session.version,
      mine: session.primaryWaiterMembershipId === membershipId,
    };
  }
}
