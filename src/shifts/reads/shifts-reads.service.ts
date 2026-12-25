import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { CaslService } from '../../casl/casl.service';
import { ActiveShiftSummaryDto } from '../dto/manager-force-clock-out.dto';
import {
  businessDateUtc,
  calendarDayCode,
  DEFAULT_BRANCH_TIMEZONE,
} from '../../common/business-date';
import {
  CurrentShiftResponseDto,
  ShiftAssignmentSummaryDto,
  ShiftSessionDto,
  ShiftTableSummaryDto,
  WeeklyShiftPlanItemDto,
} from '../dto/current-shift-response.dto';
import {
  HandoverCandidateDto,
  ShiftHandoverDetailDto,
  ShiftHandoverHistoryItemDto,
  ShiftHandoversResponseDto,
} from '../dto/shift-handover.dto';
import { ShiftsCashService } from '../cash/shifts-cash.service';
import { DAY_ORDER } from '../shared/shifts-constants';
import { formatShiftLocalTime } from '../shared/shifts-format';

@Injectable()
export class ShiftsReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identityContext: IdentityContextService,
    private readonly casl: CaslService,
    private readonly cash: ShiftsCashService,
  ) {}

  async getCurrent(userId: string): Promise<CurrentShiftResponseDto> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.staffMembershipId || !context.branchId) {
      return {
        clockedIn: false,
        shiftSession: null,
        upcomingAssignment: null,
        weeklyPlan: [],
        upcomingAssignments: [],
      };
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId },
      select: { timezone: true },
    });
    const timeZone = branch?.timezone || DEFAULT_BRANCH_TIMEZONE;

    await this.autoCloseStaleWaiterShifts(
      context.staffMembershipId,
      context.branchId,
      timeZone,
    );

    const open = await this.prisma.shiftSession.findFirst({
      where: {
        staffMembershipId: context.staffMembershipId,
        branchId: context.branchId,
        state: 'OPEN',
        clockOutAt: null,
      },
      include: {
        assignment: { include: { definition: true, role: true } },
        role: true,
      },
      orderBy: { clockInAt: 'desc' },
    });

    const [upcoming, weeklyPlan, upcomingAssignments] = await Promise.all([
      this.nextAssignment(context.staffMembershipId, context.branchId),
      this.getWeeklyPlan(context.staffMembershipId),
      this.listUpcomingAssignments(context.staffMembershipId, context.branchId),
    ]);

    const todayDayCode = calendarDayCode(new Date(), timeZone);

    const todayPlan = weeklyPlan.find((item) => item.dayCode === todayDayCode);
    let assignedTables: ShiftTableSummaryDto[] = todayPlan?.tables ?? [];

    if (open) {
      const openShiftDefinitionId = open.assignment?.definition?.id;
      if (
        openShiftDefinitionId &&
        openShiftDefinitionId !== todayPlan?.shiftDefinitionId
      ) {
        const matchingPlan = weeklyPlan.find(
          (item) =>
            item.shiftDefinitionId === openShiftDefinitionId &&
            item.dayCode === todayDayCode,
        );
        if (matchingPlan?.tables && matchingPlan.tables.length > 0) {
          assignedTables = matchingPlan.tables;
        }
      }
    }

    return {
      clockedIn: Boolean(open),
      shiftSession: open ? this.toSessionDto(open) : null,
      upcomingAssignment: upcoming,
      weeklyPlan,
      upcomingAssignments,
      assignedTables,
    };
  }

  private async resolveAssignment(
    membershipId: string,
    branchId: string,
    shiftAssignmentId?: string,
  ) {
    const include = { definition: true, role: true } as const;
    if (shiftAssignmentId) {
      return this.prisma.shiftAssignment.findFirst({
        where: {
          id: shiftAssignmentId,
          staffMembershipId: membershipId,
          branchId,
        },
        include,
      });
    }

    const now = new Date();
    const covering = await this.prisma.shiftAssignment.findFirst({
      where: {
        staffMembershipId: membershipId,
        branchId,
        status: 'SCHEDULED',
        scheduledStartAt: { lte: now },
        scheduledEndAt: { gte: now },
      },
      include,
    });
    if (covering) return covering;

    const upcoming = await this.prisma.shiftAssignment.findFirst({
      where: {
        staffMembershipId: membershipId,
        branchId,
        status: 'SCHEDULED',
        scheduledStartAt: { gte: now },
      },
      include,
      orderBy: { scheduledStartAt: 'asc' },
    });
    if (upcoming) return upcoming;

    return null;
  }

  private async nextAssignment(
    membershipId: string,
    branchId: string,
  ): Promise<ShiftAssignmentSummaryDto | null> {
    const assignment = await this.resolveAssignment(membershipId, branchId);
    if (!assignment) return null;
    return {
      id: assignment.id,
      definitionName: assignment.definition?.name ?? 'Shift',
      scheduledStartAt: assignment.scheduledStartAt,
      scheduledEndAt: assignment.scheduledEndAt,
      roleCode: assignment.role?.code ?? null,
    };
  }

  private async getWeeklyPlan(
    membershipId: string,
  ): Promise<WeeklyShiftPlanItemDto[]> {
    const [rows, coverages] = await Promise.all([
      this.prisma.staffDayShift.findMany({
        where: { staffMembershipId: membershipId },
        include: { shiftDefinition: true },
      }),
      this.prisma.diningTableShiftCoverage.findMany({
        where: {
          waiterMembershipId: membershipId,
          table: { archivedAt: null },
        },
        include: {
          table: {
            include: { location: true },
          },
        },
      }),
    ]);

    const tablesByShiftDay = new Map<string, ShiftTableSummaryDto[]>();
    for (const cov of coverages) {
      if (!cov.table) continue;
      const tableDto: ShiftTableSummaryDto = {
        tableId: cov.table.id,
        displayName: cov.table.displayName,
        displayNumber: cov.table.displayNumber,
        locationName: cov.table.location?.name ?? 'Main Floor',
      };
      if (cov.dayCode) {
        const key = `${cov.shiftDefinitionId}:${cov.dayCode}`;
        if (!tablesByShiftDay.has(key)) tablesByShiftDay.set(key, []);
        tablesByShiftDay.get(key)!.push(tableDto);
      } else {
        for (const day of DAY_ORDER) {
          const key = `${cov.shiftDefinitionId}:${day}`;
          if (!tablesByShiftDay.has(key)) tablesByShiftDay.set(key, []);
          tablesByShiftDay.get(key)!.push(tableDto);
        }
      }
    }

    for (const list of tablesByShiftDay.values()) {
      list.sort((a, b) =>
        (a.displayNumber || a.displayName).localeCompare(
          b.displayNumber || b.displayName,
          undefined,
          { numeric: true },
        ),
      );
    }

    return rows
      .map((row) => {
        const key = `${row.shiftDefinitionId}:${row.dayCode}`;
        const shiftTables = tablesByShiftDay.get(key) ?? [];
        return {
          dayCode: row.dayCode,
          definitionName: row.shiftDefinition?.name ?? 'Shift',
          startLocalTime: formatShiftLocalTime(
            row.shiftDefinition.startLocalTime,
          ),
          endLocalTime: formatShiftLocalTime(row.shiftDefinition.endLocalTime),
          shiftDefinitionId: row.shiftDefinitionId,
          tables: shiftTables,
        };
      })
      .sort(
        (a, b) =>
          DAY_ORDER.indexOf(a.dayCode as (typeof DAY_ORDER)[number]) -
          DAY_ORDER.indexOf(b.dayCode as (typeof DAY_ORDER)[number]),
      );
  }

  private async listUpcomingAssignments(
    membershipId: string,
    branchId: string,
  ): Promise<ShiftAssignmentSummaryDto[]> {
    const now = new Date();
    const horizon = new Date(now);
    horizon.setDate(horizon.getDate() + 14);

    const rows = await this.prisma.shiftAssignment.findMany({
      where: {
        staffMembershipId: membershipId,
        branchId,
        status: 'SCHEDULED',
        scheduledEndAt: { gte: now },
        scheduledStartAt: { lte: horizon },
      },
      include: { definition: true, role: true },
      orderBy: { scheduledStartAt: 'asc' },
      take: 21,
    });

    return rows.map((row) => ({
      id: row.id,
      definitionName: row.definition?.name ?? 'Shift',
      scheduledStartAt: row.scheduledStartAt,
      scheduledEndAt: row.scheduledEndAt,
      roleCode: row.role?.code ?? null,
    }));
  }

  private toSessionDto(session: {
    id: string;
    state: string;
    version: number;
    clockInAt: Date;
    clockOutAt: Date | null;
    scheduledStartAtSnapshot: Date | null;
    scheduledEndAtSnapshot: Date | null;
    branchId: string;
    shiftAssignmentId: string | null;
    assignment: {
      definition: { name: string } | null;
      role: { code: string } | null;
    } | null;
    role: { code: string } | null;
  }): ShiftSessionDto {
    return {
      id: session.id,
      state: session.state,
      version: session.version,
      clockInAt: session.clockInAt,
      clockOutAt: session.clockOutAt,
      scheduledStartAt: session.scheduledStartAtSnapshot,
      scheduledEndAt: session.scheduledEndAtSnapshot,
      definitionName: session.assignment?.definition?.name ?? null,
      roleCode: session.role?.code ?? session.assignment?.role?.code ?? null,
      branchId: session.branchId,
      assignmentId: session.shiftAssignmentId,
    };
  }

  async getHandoverCandidates(userId: string): Promise<HandoverCandidateDto[]> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      return [];
    }

    const members = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId: context.tenantId,
        status: 'ACTIVE',
        id: { not: context.staffMembershipId ?? '' },
        branchAssignments: {
          some: {
            branchId: context.branchId,
            status: 'ACTIVE',
            releasedAt: null,
          },
        },
        roleAssignments: {
          some: {
            status: 'ACTIVE',
            revokedAt: null,
            role: { code: 'CASHIER' },
          },
        },
      },
      include: {
        user: { include: { photo: true } },
        roleAssignments: {
          where: { status: 'ACTIVE', revokedAt: null },
          include: { role: true },
        },
      },
      orderBy: { employeeDisplayName: 'asc' },
    });

    return members.map((m) => ({
      membershipId: m.id,
      displayName:
        m.user?.displayName || m.employeeDisplayName || 'Staff Member',
      roleCode: m.roleAssignments[0]?.role?.code ?? 'CASHIER',
      photoUrl: m.user?.photo?.path ?? null,
    }));
  }

  async getWaiterHandoverCandidates(
    userId: string,
  ): Promise<HandoverCandidateDto[]> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      return [];
    }

    const members = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId: context.tenantId,
        status: 'ACTIVE',
        id: { not: context.staffMembershipId ?? '' },
        branchAssignments: {
          some: {
            branchId: context.branchId,
            status: 'ACTIVE',
            releasedAt: null,
          },
        },
        roleAssignments: {
          some: {
            status: 'ACTIVE',
            revokedAt: null,
            role: { code: 'WAITER' },
          },
        },
      },
      include: {
        user: { include: { photo: true } },
        roleAssignments: {
          where: { status: 'ACTIVE', revokedAt: null },
          include: { role: true },
        },
      },
      orderBy: { employeeDisplayName: 'asc' },
    });

    return members.map((m) => ({
      membershipId: m.id,
      displayName:
        m.user?.displayName || m.employeeDisplayName || 'Staff Member',
      roleCode: m.roleAssignments[0]?.role?.code ?? 'WAITER',
      photoUrl: m.user?.photo?.path ?? null,
    }));
  }

  async listManagerActiveSessions(
    userId: string,
  ): Promise<ActiveShiftSummaryDto[]> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.branchId) {
      throw new ForbiddenException('Branch context required.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Shift',
      'Only managers can view active staff shifts.',
    );

    const now = new Date();
    const openSessions = await this.prisma.shiftSession.findMany({
      where: {
        branchId: context.branchId,
        state: 'OPEN',
        clockOutAt: null,
      },
      include: {
        membership: {
          include: {
            user: { select: { displayName: true, email: true, phone: true } },
          },
        },
        role: true,
        tableSessions: {
          where: {
            closedAt: null,
            status: { not: 'CLOSED' },
          },
          include: {
            table: { include: { location: true } },
          },
        },
      },
      orderBy: { clockInAt: 'desc' },
    });

    const results: ActiveShiftSummaryDto[] = [];
    for (const session of openSessions) {
      const undropped = await this.cash.calculateWaiterUndroppedCash(
        context.branchId,
        session.staffMembershipId,
        session.id,
      );

      const scheduledEnd = session.scheduledEndAtSnapshot;
      const isExpired = Boolean(scheduledEnd && scheduledEnd < now);

      results.push({
        shiftSessionId: session.id,
        staffMembershipId: session.staffMembershipId,
        staffName: session.membership?.user?.displayName || 'Unknown Staff',
        roleCode: session.role?.code,
        roleName: session.role?.name,
        clockInAt: session.clockInAt,
        scheduledStartAt: session.scheduledStartAtSnapshot,
        scheduledEndAt: scheduledEnd,
        isExpired,
        lateByMinutes: session.lateByMinutes,
        openTablesCount: session.tableSessions.length,
        openTables: session.tableSessions.map((ts) => ({
          sessionTableId: ts.id,
          tableId: ts.tableId,
          tableName: ts.table.displayName,
          locationName: ts.table.location?.name,
          guestCount: ts.guestCount,
          openedAt: ts.openedAt,
        })),
        undroppedCash: undropped.toFixed(2),
      });
    }

    return results;
  }

  async listManagerHandovers(
    userId: string,
    query: {
      from?: string;
      to?: string;
      kind?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {},
  ): Promise<ShiftHandoversResponseDto> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.branchId) {
      throw new ForbiddenException('Branch context required.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Shift',
      'Only managers can view shift handovers.',
    );

    const kind = (query.kind || 'ALL').toUpperCase();
    const actions =
      kind === 'CASHIER'
        ? ['SHIFT_HANDOVER']
        : kind === 'WAITER'
          ? ['WAITER_SHIFT_HANDOVER']
          : ['SHIFT_HANDOVER', 'WAITER_SHIFT_HANDOVER'];

    const occurredAt: { gte?: Date; lte?: Date } = {};
    if (query.from && /^\d{4}-\d{2}-\d{2}$/.test(query.from)) {
      occurredAt.gte = new Date(`${query.from}T00:00:00+03:00`);
    }
    if (query.to && /^\d{4}-\d{2}-\d{2}$/.test(query.to)) {
      occurredAt.lte = new Date(`${query.to}T23:59:59.999+03:00`);
    }

    const events = await this.prisma.auditEvent.findMany({
      where: {
        branchId: context.branchId,
        action: { in: ['SHIFT_HANDOVER', 'WAITER_SHIFT_HANDOVER'] },
        ...(Object.keys(occurredAt).length > 0 ? { occurredAt } : {}),
      },
      orderBy: { occurredAt: 'desc' },
      take: 500,
    });

    const mappedAll: ShiftHandoverHistoryItemDto[] = events.map((ev) => {
      const meta = (ev.metadataJson ?? {}) as Record<string, unknown>;
      if (ev.action === 'WAITER_SHIFT_HANDOVER') {
        const tables = Array.isArray(meta.tablesTransferred)
          ? meta.tablesTransferred.map((t) => String(t))
          : [];
        return {
          id: ev.id,
          kind: 'WAITER',
          handedOverAt: ev.occurredAt,
          outgoingName: String(meta.outgoingWaiter ?? 'Waiter'),
          incomingName: String(meta.incomingWaiter ?? 'Waiter'),
          transferredCashAmount: String(meta.transferredCashAmount ?? '0'),
          tablesTransferredCount: Number(
            meta.tablesTransferredCount ?? tables.length,
          ),
          tablesTransferredNames: tables,
          notes: typeof meta.notes === 'string' ? meta.notes : undefined,
        };
      }
      return {
        id: ev.id,
        kind: 'CASHIER',
        handedOverAt: ev.occurredAt,
        outgoingName: String(meta.outgoingCashier ?? 'Cashier'),
        incomingName: String(meta.incomingCashier ?? 'Cashier'),
        countedAmount: String(meta.countedAmount ?? '0'),
        floatForNextCashier: String(meta.floatForNextCashier ?? '0'),
        safeDropAmount: String(meta.safeDropAmount ?? '0'),
        varianceAmount: String(meta.varianceAmount ?? '0'),
        notes: typeof meta.notes === 'string' ? meta.notes : undefined,
      };
    });

    const summary = {
      totalCount: mappedAll.length,
      cashierCount: mappedAll.filter((h) => h.kind === 'CASHIER').length,
      waiterCount: mappedAll.filter((h) => h.kind === 'WAITER').length,
      varianceCount: mappedAll.filter(
        (h) =>
          h.kind === 'CASHIER' &&
          Math.abs(Number(h.varianceAmount ?? 0)) > 0.01,
      ).length,
    };

    const search = (query.search || '').trim().toLowerCase();
    const filtered = mappedAll.filter((h) => {
      if (actions.length === 1) {
        if (kind === 'CASHIER' && h.kind !== 'CASHIER') return false;
        if (kind === 'WAITER' && h.kind !== 'WAITER') return false;
      }
      if (!search) return true;
      return (
        h.outgoingName.toLowerCase().includes(search) ||
        h.incomingName.toLowerCase().includes(search) ||
        (h.notes ?? '').toLowerCase().includes(search) ||
        (h.tablesTransferredNames ?? []).some((t) =>
          t.toLowerCase().includes(search),
        )
      );
    });

    const limit = Math.min(100, Math.max(1, Number(query.limit) || 15));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, Number(query.page) || 1));
    const start = (page - 1) * limit;

    return {
      items: filtered.slice(start, start + limit),
      total,
      page,
      limit,
      totalPages,
      summary,
    };
  }

  async getManagerHandoverDetail(
    userId: string,
    handoverId: string,
  ): Promise<ShiftHandoverDetailDto> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.branchId) {
      throw new ForbiddenException('Branch context required.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Shift',
      'Only managers can view shift handover details.',
    );

    const ev = await this.prisma.auditEvent.findFirst({
      where: {
        id: handoverId,
        branchId: context.branchId,
        action: { in: ['SHIFT_HANDOVER', 'WAITER_SHIFT_HANDOVER'] },
      },
    });
    if (!ev) {
      throw new NotFoundException('Shift handover record not found.');
    }

    const meta = (ev.metadataJson ?? {}) as Record<string, unknown>;
    const stationMap = new Map<string, { itemCount: number; total: number }>();
    const addStationItem = (
      stationName: string,
      qty: number,
      lineTotal: number,
    ) => {
      const key = stationName || 'Other';
      const cur = stationMap.get(key) ?? { itemCount: 0, total: 0 };
      cur.itemCount += qty;
      cur.total += lineTotal;
      stationMap.set(key, cur);
    };

    if (ev.action === 'WAITER_SHIFT_HANDOVER') {
      const shiftSessionId = ev.entityId ?? undefined;
      const windowStart = new Date(ev.occurredAt.getTime() - 10_000);
      const windowEnd = new Date(ev.occurredAt.getTime() + 10_000);

      // Find TableAssignments released at handover or created with reason SHIFT_HANDOVER
      const assignments = shiftSessionId
        ? await this.prisma.tableAssignment.findMany({
            where: {
              branchId: context.branchId,
              OR: [
                {
                  shiftSessionId,
                  releasedAt: { gte: windowStart, lte: windowEnd },
                },
                {
                  reason: 'SHIFT_HANDOVER',
                  assignedAt: { gte: windowStart, lte: windowEnd },
                  assignedByMembershipId: ev.actorStaffMembershipId ?? undefined,
                },
              ],
            },
            include: {
              session: {
                include: {
                  table: { include: { location: true } },
                  orders: { select: { id: true } },
                  orderItems: {
                    where: { state: { not: 'CANCELLED' } },
                    orderBy: { createdAt: 'asc' },
                  },
                },
              },
            },
          })
        : [];

      const seenSessionIds = new Set<string>();
      const tables = [] as ShiftHandoverDetailDto['tables'];
      let openTablesTotal = 0;

      for (const a of assignments) {
        const ts = a.session;
        if (!ts || seenSessionIds.has(ts.id)) continue;
        seenSessionIds.add(ts.id);

        let tableTotal = 0;
        let itemsCount = 0;
        const items = ts.orderItems.map((oi) => {
          const unit = Number(oi.unitPriceSnapshot);
          const lineTotal = unit * oi.quantity;
          tableTotal += lineTotal;
          itemsCount += oi.quantity;
          addStationItem(oi.stationNameSnapshot, oi.quantity, lineTotal);
          return {
            id: oi.id,
            itemName: oi.itemNameSnapshot,
            quantity: oi.quantity,
            unitPrice: unit.toFixed(2),
            totalPrice: lineTotal.toFixed(2),
            stationName: oi.stationNameSnapshot,
            state: oi.state,
          };
        });

        openTablesTotal += tableTotal;
        tables.push({
          tableSessionId: ts.id,
          tableName: ts.table.displayName,
          locationName: ts.table.location?.name,
          guestCount: ts.guestCount,
          openedAt: ts.openedAt,
          ordersCount: ts.orders.length,
          itemsCount,
          totalAmount: tableTotal.toFixed(2),
          items,
        });
      }

      // Payments & cash drops during the outgoing waiter's shift
      const [payments, drops] = shiftSessionId
        ? await Promise.all([
            this.prisma.payment.findMany({
              where: {
                collectorShiftSessionId: shiftSessionId,
                status: { not: 'CANCELLED' },
              },
            }),
            this.prisma.cashDrop.findMany({
              where: { waiterShiftSessionId: shiftSessionId },
            }),
          ])
        : [[], []];

      let cashCollected = 0;
      let nonCashCollected = 0;
      const pmMap = new Map<string, { count: number; total: number }>();
      for (const p of payments) {
        const amt = Number(p.amount);
        if (p.method.toUpperCase() === 'CASH') cashCollected += amt;
        else nonCashCollected += amt;
        const cur = pmMap.get(p.method) ?? { count: 0, total: 0 };
        cur.count += 1;
        cur.total += amt;
        pmMap.set(p.method, cur);
      }

      const cashDropsGiven = drops.reduce(
        (sum, d) => sum + Number(d.countedAmount ?? d.declaredAmount ?? 0),
        0,
      );

      return {
        id: ev.id,
        kind: 'WAITER',
        handedOverAt: ev.occurredAt,
        outgoingName: String(meta.outgoingWaiter ?? 'Waiter'),
        incomingName: String(meta.incomingWaiter ?? 'Waiter'),
        notes: typeof meta.notes === 'string' ? meta.notes : undefined,
        money: {
          cashCollected: cashCollected.toFixed(2),
          nonCashCollected: nonCashCollected.toFixed(2),
          cashDropsGiven: cashDropsGiven.toFixed(2),
          transferredCashAmount: Number(
            meta.transferredCashAmount ?? 0,
          ).toFixed(2),
          openTablesTotalValue: openTablesTotal.toFixed(2),
        },
        stationBreakdown: Array.from(stationMap.entries()).map(
          ([stationName, v]) => ({
            stationName,
            itemCount: v.itemCount,
            totalAmount: v.total.toFixed(2),
          }),
        ),
        tables,
        paymentMethods: Array.from(pmMap.entries()).map(([method, v]) => ({
          method,
          count: v.count,
          totalAmount: v.total.toFixed(2),
        })),
        cashDrops: [],
      };
    }

    // CASHIER handover (entityId = CashierFinancialSession.id)
    const financial = ev.entityId
      ? await this.prisma.cashierFinancialSession.findUnique({
          where: { id: ev.entityId },
          include: {
            cashDrops: {
              include: {
                waiter: {
                  include: { user: { select: { displayName: true } } },
                },
              },
            },
          },
        })
      : null;

    const payments = financial
      ? await this.prisma.payment.findMany({
          where: {
            collectorShiftSessionId: financial.shiftSessionId,
            status: { not: 'CANCELLED' },
          },
          include: {
            bill: {
              include: {
                lines: {
                  include: {
                    orderItem: true,
                  },
                },
              },
            },
          },
        })
      : [];

    let cashCollected = 0;
    let nonCashCollected = 0;
    const pmMap = new Map<string, { count: number; total: number }>();
    const seenBillIds = new Set<string>();

    for (const p of payments) {
      const amt = Number(p.amount);
      if (p.method.toUpperCase() === 'CASH') cashCollected += amt;
      else nonCashCollected += amt;
      const cur = pmMap.get(p.method) ?? { count: 0, total: 0 };
      cur.count += 1;
      cur.total += amt;
      pmMap.set(p.method, cur);

      if (p.bill && !seenBillIds.has(p.bill.id)) {
        seenBillIds.add(p.bill.id);
        for (const line of p.bill.lines) {
          const station =
            line.orderItem?.stationNameSnapshot ?? 'Counter / Other';
          addStationItem(
            station,
            Number(line.quantity),
            Number(line.lineTotal),
          );
        }
      }
    }

    const openingFloat = Number(financial?.openingFloatAmount ?? 0);
    const cashDropsList = (financial?.cashDrops ?? []).map((d) => ({
      id: d.id,
      waiterName: d.waiter?.user?.displayName ?? 'Waiter',
      amount: Number(d.countedAmount ?? d.declaredAmount ?? 0).toFixed(2),
      receivedAt: d.receivedAt,
    }));
    const cashDropsReceived = cashDropsList.reduce(
      (sum, d) => sum + Number(d.amount),
      0,
    );
    const counted = Number(meta.countedAmount ?? 0);
    const variance = Number(meta.varianceAmount ?? 0);
    const expectedCash = counted - variance;

    return {
      id: ev.id,
      kind: 'CASHIER',
      handedOverAt: ev.occurredAt,
      outgoingName: String(meta.outgoingCashier ?? 'Cashier'),
      incomingName: String(meta.incomingCashier ?? 'Cashier'),
      notes: typeof meta.notes === 'string' ? meta.notes : undefined,
      money: {
        openingFloat: openingFloat.toFixed(2),
        cashCollected: cashCollected.toFixed(2),
        nonCashCollected: nonCashCollected.toFixed(2),
        cashDropsReceived: cashDropsReceived.toFixed(2),
        expectedCash: expectedCash.toFixed(2),
        countedAmount: counted.toFixed(2),
        floatForNextCashier: Number(meta.floatForNextCashier ?? 0).toFixed(2),
        safeDropAmount: Number(meta.safeDropAmount ?? 0).toFixed(2),
        varianceAmount: variance.toFixed(2),
      },
      stationBreakdown: Array.from(stationMap.entries()).map(
        ([stationName, v]) => ({
          stationName,
          itemCount: v.itemCount,
          totalAmount: v.total.toFixed(2),
        }),
      ),
      tables: [],
      paymentMethods: Array.from(pmMap.entries()).map(([method, v]) => ({
        method,
        count: v.count,
        totalAmount: v.total.toFixed(2),
      })),
      cashDrops: cashDropsList,
    };
  }

  private async autoCloseStaleWaiterShifts(
    staffMembershipId: string,
    branchId: string,
    timeZone: string,
  ): Promise<void> {
    const now = new Date();
    const todayDate = businessDateUtc(now, timeZone);
    const staleSessions = await this.prisma.shiftSession.findMany({
      where: {
        staffMembershipId,
        branchId,
        state: 'OPEN',
        clockOutAt: null,
        businessDate: { lt: todayDate },
      },
      include: {
        role: { select: { code: true } },
        cashierSession: { select: { id: true, status: true } },
      },
    });

    for (const stale of staleSessions) {
      if (
        stale.role?.code === 'CASHIER' ||
        stale.cashierSession?.status === 'OPEN'
      ) {
        continue;
      }
      await this.prisma.shiftSession.updateMany({
        where: { id: stale.id, state: 'OPEN', clockOutAt: null },
        data: {
          state: 'CLOSED',
          clockOutAt: stale.scheduledEndAtSnapshot ?? now,
        },
      });
    }
  }
}
