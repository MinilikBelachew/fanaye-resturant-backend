import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  businessDateUtc,
  calendarDayCode,
  calendarMinutes,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../common/business-date';
import { StartTableSessionDto } from './dto/start-table-session.dto';
import {
  CloseTableSessionDto,
  ForceCloseSessionDto,
} from './dto/close-table-session.dto';
import { OpenCallPickupDto } from './dto/open-call-pickup.dto';
import {
  FloorTableDto,
  FloorTablesResponseDto,
} from './dto/floor-tables-response.dto';
import {
  DispatcherBoardResponseDto,
  DispatcherCallDto,
} from './dto/dispatcher-board.dto';
import { TableSessionResponseDto } from './dto/table-session-response.dto';

const OPEN_SESSION = {
  closedAt: null,
  status: { not: 'CLOSED' },
} as const;

const COOKING_STATES = ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'];
const READY_STATE = 'READY';
const START_COMMAND = 'table_session.start';
const CLOSE_COMMAND = 'table_session.close';
const CALL_PICKUP_LOCATION = 'CALL_PICKUP';

@Injectable()
export class FloorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async listFloor(userId: string): Promise<FloorTablesResponseDto> {
    const context = await this.requireBranch(userId);
    return this.loadFloor(context);
  }

  async listWaiterTables(
    userId: string,
    view: string = 'all',
  ): Promise<FloorTablesResponseDto> {
    const context = await this.requireBranch(userId);
    if (context.roleCode !== 'WAITER') {
      throw new ForbiddenException('Waiter tables are for waiters only.');
    }
    const branch = context.branchId
      ? await this.prisma.branch.findUnique({
          where: { id: context.branchId },
          select: { timezone: true },
        })
      : null;
    const timeZone = branch?.timezone || DEFAULT_BRANCH_TIMEZONE;

    const floor = await this.loadFloor(context, timeZone);
    const shiftDefinitionId = await this.resolveActiveShiftDefinitionId(
      context,
      timeZone,
    );

    // Per-table coverage for the active shift and current day of week.
    const coverageByTable = new Map<string, string>();
    if (shiftDefinitionId && context.branchId) {
      const todayCode = calendarDayCode(new Date(), timeZone);

      const rows = await this.prisma.diningTableShiftCoverage.findMany({
        where: {
          branchId: context.branchId,
          shiftDefinitionId,
          dayCode: todayCode,
        },
        select: { diningTableId: true, waiterMembershipId: true },
      });
      for (const row of rows) {
        coverageByTable.set(row.diningTableId, row.waiterMembershipId);
      }
    }

    const filtered = floor.data.filter((table) => {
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

  async startSession(
    userId: string,
    dto: StartTableSessionDto,
    idempotencyKey?: string,
  ): Promise<TableSessionResponseDto> {
    const context = await this.requireWaiterOnShift(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);

    const existing = await this.findIdempotent(
      context,
      START_COMMAND,
      key,
      dto,
    );
    if (existing) {
      return existing as unknown as TableSessionResponseDto;
    }

    const table = await this.prisma.diningTable.findFirst({
      where: {
        id: dto.tableId,
        branchId: context.branchId!,
        archivedAt: null,
      },
      include: { location: true },
    });
    if (!table) {
      throw new NotFoundException('Table not found.');
    }

    const isCallPickup =
      dto.sessionKind === 'CALL_PICKUP' ||
      table.location.code === CALL_PICKUP_LOCATION;

    if (isCallPickup) {
      if (context.roleCode !== 'DISPATCHER') {
        throw new ForbiddenException('Only a dispatcher can open call pickup.');
      }
    } else if (context.roleCode === 'DISPATCHER') {
      throw new ForbiddenException('Dispatchers only open call pickup slots.');
    } else if (!(await this.canWaiterOpenTable(context, table.id))) {
      throw new ForbiddenException({
        status: 403,
        code: 'TABLE_NOT_ASSIGNED',
        errors: { table: 'TABLE_NOT_ASSIGNED' },
      });
    }

    const open = await this.prisma.tableSession.findFirst({
      where: { tableId: table.id, ...OPEN_SESSION },
    });
    if (open || table.status === 'OCCUPIED') {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_NOT_AVAILABLE',
        errors: { table: 'TABLE_NOT_AVAILABLE' },
      });
    }

    const now = new Date();
    const businessDate = businessDateUtc(now);

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const session = await tx.tableSession.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            tableId: table.id,
            businessDate,
            primaryWaiterMembershipId: context.staffMembershipId!,
            primaryWaiterShiftSessionId: context.shiftSessionId!,
            sessionKind: isCallPickup ? 'CALL_PICKUP' : 'DINE_IN',
            customerName: isCallPickup
              ? dto.customerName?.trim() || null
              : null,
            customerPhone: isCallPickup
              ? dto.customerPhone?.trim() || null
              : null,
            guestCount: dto.guestCount ?? null,
            status: 'OPEN',
            openedAt: now,
          },
          include: {
            table: { include: { location: true } },
            primaryWaiter: true,
          },
        });

        await tx.tableAssignment.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            tableSessionId: session.id,
            waiterMembershipId: context.staffMembershipId!,
            shiftSessionId: context.shiftSessionId!,
            assignedByMembershipId: context.staffMembershipId!,
            reason: 'Opened table',
          },
        });

        await tx.diningTable.update({
          where: { id: table.id },
          data: { status: 'OCCUPIED', version: { increment: 1 } },
        });

        const payload = this.toSessionDto(session, context.staffMembershipId!);
        await this.storeIdempotent(
          tx,
          context,
          START_COMMAND,
          key,
          dto,
          payload,
        );
        return payload;
      });

      return created;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException({
          status: 409,
          code: 'TABLE_NOT_AVAILABLE',
          errors: { table: 'TABLE_NOT_AVAILABLE' },
        });
      }
      throw error;
    }
  }

  async getSession(
    userId: string,
    tableSessionId: string,
  ): Promise<TableSessionResponseDto> {
    const context = await this.requireBranch(userId);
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

  async closeSession(
    userId: string,
    tableSessionId: string,
    dto: CloseTableSessionDto,
    idempotencyKey?: string,
  ): Promise<TableSessionResponseDto> {
    const context = await this.requireBranch(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);

    const existing = await this.findIdempotent(context, CLOSE_COMMAND, key, {
      tableSessionId,
      ...dto,
    });
    if (existing) {
      return existing as unknown as TableSessionResponseDto;
    }

    const session = await this.prisma.tableSession.findFirst({
      where: {
        id: tableSessionId,
        branchId: context.branchId!,
      },
      include: {
        table: { include: { location: true } },
        primaryWaiter: true,
        orderItems: {
          where: { cancelledAt: null, state: { not: 'CANCELLED' } },
          select: { id: true },
        },
      },
    });
    if (!session) {
      throw new NotFoundException('Table session not found.');
    }

    const canClose =
      session.primaryWaiterMembershipId === context.staffMembershipId ||
      this.casl.can(context, 'manage', 'Floor');
    if (!canClose) {
      throw new ForbiddenException('You cannot close this table.');
    }

    if (session.status === 'CLOSED' || session.closedAt) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { session: 'alreadyClosed' },
      });
    }

    if (session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }

    // Cancelled-only tickets leave Order rows behind; gate on chargeable items.
    const hasChargeableItems = session.orderItems.length > 0;
    const unpaidBusy =
      hasChargeableItems &&
      session.status !== 'PAID' &&
      session.status !== 'OPEN';
    const unpaidOpenWithOrders =
      hasChargeableItems && session.status === 'OPEN';
    if (unpaidBusy || unpaidOpenWithOrders) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_CLOSE_BLOCKED',
        errors: { session: 'TABLE_CLOSE_BLOCKED' },
      });
    }

    const closed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.tableSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
          closedByMembershipId: context.staffMembershipId,
          version: { increment: 1 },
        },
        include: {
          table: { include: { location: true } },
          primaryWaiter: true,
        },
      });
      await tx.diningTable.update({
        where: { id: session.tableId },
        data: { status: 'AVAILABLE', version: { increment: 1 } },
      });
      await tx.tableAssignment.updateMany({
        where: { tableSessionId: session.id, releasedAt: null },
        data: { releasedAt: new Date() },
      });
      if (session.status === 'PAID') {
        await tx.bill.updateMany({
          where: {
            tableSessionId: session.id,
            status: 'PAID',
          },
          data: {
            status: 'CLOSED',
            closedAt: new Date(),
            closedByMembershipId: context.staffMembershipId,
            version: { increment: 1 },
          },
        });
      }
      const payload = this.toSessionDto(updated, context.staffMembershipId);
      await this.storeIdempotent(
        tx,
        context,
        CLOSE_COMMAND,
        key,
        { tableSessionId, ...dto },
        payload,
      );
      return payload;
    });

    return closed;
  }

  /** Manager daily-close path: close empty / PAID sessions with a reason. */
  async forceCloseSession(
    userId: string,
    tableSessionId: string,
    dto: ForceCloseSessionDto,
  ): Promise<TableSessionResponseDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Floor',
      'Only managers can force-close tables.',
    );

    const session = await this.prisma.tableSession.findFirst({
      where: { id: tableSessionId, branchId: context.branchId! },
      include: {
        table: { include: { location: true } },
        primaryWaiter: true,
        orders: { select: { id: true } },
        bill: true,
        orderItems: {
          where: { cancelledAt: null, state: { not: 'CANCELLED' } },
          select: { id: true, state: true },
        },
      },
    });
    if (!session) throw new NotFoundException('Table session not found.');

    // Already fully closed — idempotent success (Close all / retry safe).
    if (session.status === 'CLOSED') {
      return this.toSessionDto(session, context.staffMembershipId);
    }

    // Heal PAID (or other) rows that got closedAt without status=CLOSED —
    // these used to show in Daily Close but fail force-close with alreadyClosed.
    if (session.closedAt) {
      const healed = await this.prisma.$transaction(async (tx) => {
        const closed = await tx.tableSession.update({
          where: { id: session.id },
          data: {
            status: 'CLOSED',
            closedByMembershipId:
              session.closedByMembershipId ?? context.staffMembershipId,
            closeReason:
              session.closeReason ??
              `Force close heal: ${dto.reason.trim()}`,
            version: { increment: 1 },
          },
          include: {
            table: { include: { location: true } },
            primaryWaiter: true,
          },
        });
        await tx.diningTable.update({
          where: { id: session.tableId },
          data: { status: 'AVAILABLE', version: { increment: 1 } },
        });
        await tx.tableAssignment.updateMany({
          where: { tableSessionId: session.id, releasedAt: null },
          data: { releasedAt: new Date() },
        });
        if (session.status === 'PAID' || session.bill?.status === 'PAID') {
          await tx.bill.updateMany({
            where: { tableSessionId: session.id, status: 'PAID' },
            data: {
              status: 'CLOSED',
              closedAt: session.closedAt ?? new Date(),
              closedByMembershipId: context.staffMembershipId,
              version: { increment: 1 },
            },
          });
        }
        return closed;
      });
      return this.toSessionDto(healed, context.staffMembershipId);
    }

    if (session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }

    const liveItems = session.orderItems.filter((item) =>
      [
        'QUEUED',
        'ACKNOWLEDGED',
        'IN_PREPARATION',
        'READY',
        'CANNOT_PREPARE',
        'SERVED',
      ].includes(item.state),
    );
    if (liveItems.length > 0 && session.status !== 'PAID') {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_FORCE_CLOSE_BLOCKED',
        errors: {
          session:
            'Cancel kitchen tickets or settle the bill before force-closing.',
          openTicketCount: liveItems.length,
        },
      });
    }
    const hasChargeableItems = session.orderItems.length > 0;
    if (
      ['BILL_REQUESTED', 'BILL_READY'].includes(session.status) ||
      (session.status === 'ACTIVE_ORDER' && hasChargeableItems)
    ) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_FORCE_CLOSE_UNPAID',
        errors: {
          session: 'Settle or void unpaid items before force-closing.',
        },
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const closed = await tx.tableSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
          closedByMembershipId: context.staffMembershipId,
          closeReason: dto.reason.trim(),
          version: { increment: 1 },
        },
        include: {
          table: { include: { location: true } },
          primaryWaiter: true,
        },
      });
      await tx.diningTable.update({
        where: { id: session.tableId },
        data: { status: 'AVAILABLE', version: { increment: 1 } },
      });
      await tx.tableAssignment.updateMany({
        where: { tableSessionId: session.id, releasedAt: null },
        data: { releasedAt: new Date() },
      });
      if (session.status === 'PAID' || session.bill?.status === 'PAID') {
        await tx.bill.updateMany({
          where: { tableSessionId: session.id, status: 'PAID' },
          data: {
            status: 'CLOSED',
            closedAt: new Date(),
            closedByMembershipId: context.staffMembershipId,
            version: { increment: 1 },
          },
        });
      }
      return closed;
    });

    return this.toSessionDto(updated, context.staffMembershipId);
  }

  async listDispatcherBoard(
    userId: string,
  ): Promise<DispatcherBoardResponseDto> {
    const context = await this.requireDispatcherOnShift(userId);
    await this.ensureCallPickupSlots(context);

    const sessions = await this.prisma.tableSession.findMany({
      where: {
        branchId: context.branchId!,
        sessionKind: 'CALL_PICKUP',
        ...OPEN_SESSION,
      },
      include: {
        table: true,
        bill: true,
        orderItems: { select: { state: true, cancelledAt: true } },
      },
      orderBy: { openedAt: 'desc' },
    });

    const data: DispatcherCallDto[] = sessions.map((session) => {
      const activeItems = session.orderItems.filter(
        (item) => !item.cancelledAt && item.state !== 'CANCELLED',
      );
      const cookingItemCount = activeItems.filter((item) =>
        COOKING_STATES.includes(item.state),
      ).length;
      const readyItemCount = activeItems.filter(
        (item) => item.state === READY_STATE,
      ).length;
      const hasBill = Boolean(session.bill);
      const billStatus = session.bill?.status ?? null;
      let boardColumn = 'OPEN';
      if (
        session.status === 'PAID' ||
        billStatus === 'PAID' ||
        billStatus === 'CLOSED'
      ) {
        boardColumn = 'PAID';
      } else if (hasBill || session.status === 'BILL_REQUESTED') {
        boardColumn = 'READY_TO_PAY';
      } else if (
        cookingItemCount > 0 ||
        readyItemCount > 0 ||
        activeItems.length > 0
      ) {
        boardColumn = 'IN_KITCHEN';
      }

      return {
        tableSessionId: session.id,
        tableId: session.tableId,
        slotName: session.table.displayName,
        customerName: session.customerName || 'Guest',
        customerPhone: session.customerPhone,
        status: session.status,
        boardColumn,
        openedAt: session.openedAt,
        version: session.version,
        cookingItemCount,
        readyItemCount,
        hasBill,
        billStatus,
        mine: session.primaryWaiterMembershipId === context.staffMembershipId,
      };
    });

    return { data };
  }

  async openCallPickup(
    userId: string,
    dto: OpenCallPickupDto,
    idempotencyKey?: string,
  ): Promise<TableSessionResponseDto> {
    const context = await this.requireDispatcherOnShift(userId);
    await this.ensureCallPickupSlots(context);

    const freeSlot = await this.prisma.diningTable.findFirst({
      where: {
        branchId: context.branchId!,
        archivedAt: null,
        status: 'AVAILABLE',
        location: { code: CALL_PICKUP_LOCATION, status: 'ACTIVE' },
        sessions: { none: OPEN_SESSION },
      },
      include: { location: true },
      orderBy: { sortOrder: 'asc' },
    });
    if (!freeSlot) {
      throw new ConflictException({
        status: 409,
        code: 'NO_CALL_SLOT',
        errors: { table: 'NO_CALL_SLOT' },
      });
    }

    return this.startSession(
      userId,
      {
        tableId: freeSlot.id,
        sessionKind: 'CALL_PICKUP',
        customerName: dto.customerName,
        customerPhone: dto.customerPhone,
      },
      idempotencyKey,
    );
  }

  private async ensureCallPickupSlots(context: AuthContextDto): Promise<void> {
    const existing = await this.prisma.tableLocation.findFirst({
      where: {
        branchId: context.branchId!,
        code: CALL_PICKUP_LOCATION,
        archivedAt: null,
      },
    });
    if (existing) {
      const count = await this.prisma.diningTable.count({
        where: { locationId: existing.id, archivedAt: null },
      });
      if (count > 0) return;
    }

    const location =
      existing ??
      (await this.prisma.tableLocation.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          name: 'Call pickup',
          code: CALL_PICKUP_LOCATION,
          sortOrder: 99,
          status: 'ACTIVE',
        },
      }));

    for (let n = 1; n <= 8; n++) {
      const already = await this.prisma.diningTable.findFirst({
        where: {
          branchId: context.branchId!,
          locationId: location.id,
          displayName: `Call ${n}`,
          archivedAt: null,
        },
      });
      if (already) continue;
      await this.prisma.diningTable.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          locationId: location.id,
          displayName: `Call ${n}`,
          displayNumber: `C${n}`,
          status: 'AVAILABLE',
          sortOrder: n - 1,
        },
      });
    }
  }

  private async autoClosePastDayTables(
    branchId: string,
    timeZone: string,
  ): Promise<void> {
    const now = new Date();
    const todayDate = businessDateUtc(now, timeZone);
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
          where: { cancelledAt: null, state: { not: 'CANCELLED' } },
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
      await tx.diningTable.updateMany({
        where: { id: { in: tableIds } },
        data: { status: 'AVAILABLE', version: { increment: 1 } },
      });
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

  private async getBranchTimeZone(branchId?: string | null): Promise<string> {
    if (!branchId) return DEFAULT_BRANCH_TIMEZONE;
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true },
    });
    return branch?.timezone || DEFAULT_BRANCH_TIMEZONE;
  }

  private async loadFloor(
    context: AuthContextDto,
    branchTimeZone?: string,
  ): Promise<FloorTablesResponseDto> {
    const timeZone =
      branchTimeZone ?? (await this.getBranchTimeZone(context.branchId));
    if (context.branchId) {
      await this.autoClosePastDayTables(context.branchId, timeZone);
    }

    const locations = await this.prisma.tableLocation.findMany({
      where: {
        branchId: context.branchId!,
        status: 'ACTIVE',
        archivedAt: null,
        NOT: { code: CALL_PICKUP_LOCATION },
      },
      orderBy: { sortOrder: 'asc' },
    });

    const tables = await this.prisma.diningTable.findMany({
      where: {
        branchId: context.branchId!,
        archivedAt: null,
        location: { NOT: { code: CALL_PICKUP_LOCATION } },
      },
      include: {
        location: true,
        assignedWaiter: true,
        sessions: {
          where: OPEN_SESSION,
          include: {
            primaryWaiter: true,
            orderItems: {
              select: { state: true },
            },
          },
          take: 1,
        },
      },
      orderBy: [{ location: { sortOrder: 'asc' } }, { sortOrder: 'asc' }],
    });

    const shiftDefinitionId = await this.resolveActiveShiftDefinitionId(
      context,
      timeZone,
    );
    const coverageByTable = new Map<string, { id: string; name: string }>();
    if (shiftDefinitionId && context.branchId) {
      const todayCode = calendarDayCode(new Date(), timeZone);

      const rows = await this.prisma.diningTableShiftCoverage.findMany({
        where: {
          branchId: context.branchId,
          shiftDefinitionId,
          dayCode: todayCode,
        },
        include: { waiter: true },
      });
      for (const row of rows) {
        coverageByTable.set(row.diningTableId, {
          id: row.waiterMembershipId,
          name: row.waiter.employeeDisplayName,
        });
      }
    }

    const data: FloorTableDto[] = tables.map((table) => {
      const session = table.sessions[0] ?? null;
      const items = session?.orderItems ?? [];
      const effectiveVip = Boolean(table.isVip || table.location.isVip);
      const covered = coverageByTable.get(table.id);
      const assignedWaiterMembershipId = covered?.id ?? null;
      const assignedWaiterName = covered?.name ?? null;
      return {
        tableId: table.id,
        displayName: table.displayName,
        displayNumber: table.displayNumber,
        locationId: table.locationId,
        locationName: table.location.name,
        locationCode: table.location.code ?? '',
        tableStatus: table.status,
        tableSessionId: session?.id ?? null,
        sessionStatus: session?.status ?? null,
        visitStartedAt: session?.openedAt ?? null,
        guestCount: session?.guestCount ?? null,
        primaryWaiterMembershipId: session?.primaryWaiterMembershipId ?? null,
        waiterName: session?.primaryWaiter.employeeDisplayName ?? null,
        assignedWaiterMembershipId,
        assignedWaiterName,
        mine: session?.primaryWaiterMembershipId === context.staffMembershipId,
        readyItemCount: items.filter((item) => item.state === READY_STATE)
          .length,
        cookingItemCount: items.filter((item) =>
          COOKING_STATES.includes(item.state),
        ).length,
        delayedItemCount: 0,
        isVip: table.isVip,
        effectiveVip,
        version: session?.version ?? table.version,
      };
    });

    return {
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

  private async canWaiterOpenTable(
    context: AuthContextDto,
    tableId: string,
  ): Promise<boolean> {
    const timeZone = await this.getBranchTimeZone(context.branchId);
    const shiftDefinitionId = await this.resolveActiveShiftDefinitionId(
      context,
      timeZone,
    );
    if (shiftDefinitionId) {
      const todayCode = calendarDayCode(new Date(), timeZone);

      const coverage = await this.prisma.diningTableShiftCoverage.findUnique({
        where: {
          diningTableId_shiftDefinitionId_dayCode: {
            diningTableId: tableId,
            shiftDefinitionId,
            dayCode: todayCode,
          },
        },
      });
      if (coverage) {
        return coverage.waiterMembershipId === context.staffMembershipId;
      }
    }
    return false;
  }

  private async resolveActiveShiftDefinitionId(
    context: AuthContextDto,
    timeZone = DEFAULT_BRANCH_TIMEZONE,
  ): Promise<string | null> {
    const definitions = await this.prisma.shiftDefinition.findMany({
      where: { branchId: context.branchId!, status: 'ACTIVE' },
      orderBy: { startLocalTime: 'asc' },
    });
    if (definitions.length === 0) return null;

    const now = new Date();
    const minutes = calendarMinutes(now, timeZone);
    const inWindowShiftIds = new Set<string>();
    for (const definition of definitions) {
      const start =
        definition.startLocalTime.getUTCHours() * 60 +
        definition.startLocalTime.getUTCMinutes();
      const end =
        definition.endLocalTime.getUTCHours() * 60 +
        definition.endLocalTime.getUTCMinutes();
      const inWindow =
        start <= end
          ? minutes >= start && minutes < end
          : minutes >= start || minutes < end;
      if (inWindow) {
        inWindowShiftIds.add(definition.id);
      }
    }
    const firstWindowShiftId = inWindowShiftIds.values().next().value ?? null;

    // Only honor the waiter's open ShiftSession if it is from today and its
    // shift window is currently active (ignore stale yesterday/ended sessions).
    if (context.shiftSessionId) {
      const session = await this.prisma.shiftSession.findFirst({
        where: { id: context.shiftSessionId, branchId: context.branchId! },
        include: { assignment: true },
      });
      const sessionShiftId = session?.assignment?.shiftDefinitionId ?? null;
      const isTodaySession =
        session?.businessDate != null &&
        calendarYmd(session.businessDate, 'UTC') === calendarYmd(now, timeZone);
      if (
        isTodaySession &&
        sessionShiftId &&
        (inWindowShiftIds.size === 0 || inWindowShiftIds.has(sessionShiftId))
      ) {
        return sessionShiftId;
      }
    }

    if (context.staffMembershipId) {
      const todayCode = calendarDayCode(now, timeZone);
      const dayPlans = await this.prisma.staffDayShift.findMany({
        where: {
          staffMembershipId: context.staffMembershipId,
          dayCode: todayCode,
        },
        select: { shiftDefinitionId: true },
      });
      const activeDayPlan = dayPlans.find((p) =>
        inWindowShiftIds.has(p.shiftDefinitionId),
      );
      if (activeDayPlan) {
        return activeDayPlan.shiftDefinitionId;
      }
      if (!firstWindowShiftId && dayPlans[0]?.shiftDefinitionId) {
        return dayPlans[0].shiftDefinitionId;
      }
    }

    return firstWindowShiftId ?? definitions[0]?.id ?? null;
  }

  private async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  private async requireWaiterOnShift(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    // Runtime: only WAITER/DISPATCHER open tables (not manager manage Floor).
    if (context.roleCode !== 'WAITER' && context.roleCode !== 'DISPATCHER') {
      throw new ForbiddenException('Only a waiter can take a table.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Table',
      'Only a waiter can take a table.',
    );
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        message: 'You must clock in to an active shift before taking orders.',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }
    return context;
  }

  private async requireDispatcherOnShift(
    userId: string,
  ): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (context.roleCode !== 'DISPATCHER') {
      throw new ForbiddenException('Call pickup board is for dispatchers.');
    }
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        message:
          'You must clock in to an active shift before using the call pickup board.',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }
    return context;
  }

  private requireIdempotencyKey(key?: string): string {
    if (!key?.trim()) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { idempotencyKey: 'required' },
      });
    }
    return key.trim();
  }

  private requestHash(body: unknown) {
    return createHash('sha256').update(JSON.stringify(body)).digest('hex');
  }

  private async findIdempotent(
    context: AuthContextDto,
    commandType: string,
    key: string,
    body: unknown,
  ) {
    const row = await this.prisma.idempotencyCommand.findUnique({
      where: {
        tenantId_actorUserId_commandType_idempotencyKey: {
          tenantId: context.tenantId!,
          actorUserId: context.userId,
          commandType,
          idempotencyKey: key,
        },
      },
    });
    if (!row) return null;
    if (row.requestHash !== this.requestHash(body)) {
      throw new ConflictException({
        status: 409,
        errors: { idempotencyKey: 'reuseMismatch' },
      });
    }
    return row.responseBodyJson;
  }

  private async storeIdempotent(
    db: Prisma.TransactionClient,
    context: AuthContextDto,
    commandType: string,
    key: string,
    body: unknown,
    response: TableSessionResponseDto,
  ) {
    await db.idempotencyCommand.upsert({
      where: {
        tenantId_actorUserId_commandType_idempotencyKey: {
          tenantId: context.tenantId!,
          actorUserId: context.userId,
          commandType,
          idempotencyKey: key,
        },
      },
      create: {
        tenantId: context.tenantId!,
        actorUserId: context.userId,
        actorStaffMembershipId: context.staffMembershipId,
        commandType,
        idempotencyKey: key,
        requestHash: this.requestHash(body),
        status: 'SUCCEEDED',
        resourceType: 'table_session',
        resourceId: response.tableSessionId,
        responseStatusCode: 200,
        responseBodyJson: JSON.parse(
          JSON.stringify(response),
        ) as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
      update: {
        status: 'SUCCEEDED',
        responseBodyJson: JSON.parse(
          JSON.stringify(response),
        ) as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
    });
  }

  private toSessionDto(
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
