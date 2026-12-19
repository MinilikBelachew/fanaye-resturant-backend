import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  businessDateUtc,
  businessDayCode,
  businessYmd,
  calendarMinutes,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
  type WeekdayCode,
} from '../common/business-date';
import {
  actorMayManageFloor,
  loadFloorGrants,
} from '../common/floor-grants';
import {
  loadBranchFloorSettings,
  resolveWaiterFloorAccess,
  type BranchFloorSettings,
  type WaiterFloorMode,
} from '../common/waiter-floor-access';
import { StartTableSessionDto } from './dto/start-table-session.dto';
import {
  CloseTableSessionDto,
  ForceCloseSessionDto,
} from './dto/close-table-session.dto';
import { MoveTableSessionDto } from './dto/move-table-session.dto';
import { ChangeTableWaiterDto } from './dto/change-table-waiter.dto';
import { ActiveWaiterColleaguesResponseDto } from './dto/active-waiter-colleagues.dto';
import {
  DispatcherCallOpenedDto,
  OpenCallPickupDto,
} from './dto/open-call-pickup.dto';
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

/** Waiting at station — not cooking yet. */
const QUEUED_STATES = ['QUEUED', 'CONFIRMED'];
/** Station has started the dish. */
const COOKING_STATES = ['ACKNOWLEDGED', 'IN_PREPARATION'];
const READY_STATE = 'READY';
const START_COMMAND = 'table_session.start';
const CLOSE_COMMAND = 'table_session.close';
const CALL_PICKUP_LOCATION = 'CALL_PICKUP';

type BranchBusinessDay = {
  now: Date;
  timeZone: string;
  cutoffHour: number;
  dayCode: WeekdayCode;
  ymd: string;
  businessDate: Date;
  waiterFloorMode: WaiterFloorMode;
};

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
    const day = await this.resolveBranchBusinessDay(context.branchId);

    const floor = await this.loadFloor(context, day.timeZone, day);
    const shiftDefinitionId = await this.resolveActiveShiftDefinitionId(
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

    if (table.location.code === CALL_PICKUP_LOCATION) {
      throw new ForbiddenException(
        'Call pickup now uses outside orders. Open a call from the dispatcher board.',
      );
    }
    if (context.roleCode === 'DISPATCHER') {
      throw new ForbiddenException(
        'Dispatchers open call pickup orders from the dispatcher board.',
      );
    }
    if (!(await this.canWaiterOpenTable(context, table.id))) {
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
    const day = await this.resolveBranchBusinessDay(context.branchId, now);
    const businessDate = day.businessDate;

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
            sessionKind: 'DINE_IN',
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
          where: {
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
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
          where: {
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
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

  async listActiveWaiterColleagues(
    userId: string,
  ): Promise<ActiveWaiterColleaguesResponseDto> {
    const context = await this.requireBranch(userId);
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

  async changeSessionWaiter(
    userId: string,
    tableSessionId: string,
    dto: ChangeTableWaiterDto,
  ): Promise<TableSessionResponseDto> {
    const context = await this.requireSessionActor(userId);
    const session = await this.loadOpenTransferSession(
      context.branchId!,
      tableSessionId,
    );
    await this.assertCanManageSession(context, session);
    if (session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }
    this.assertSessionTransferable(session.status);

    if (dto.waiterMembershipId === session.primaryWaiterMembershipId) {
      return this.toSessionDto(session, context.staffMembershipId);
    }

    const target = await this.requireClockedInWaiter(
      context.branchId!,
      dto.waiterMembershipId,
    );
    await this.assertMembershipPin(
      dto.waiterMembershipId,
      dto.targetWaiterPin,
      'Receiving waiter must enter their PIN to take this table.',
    );

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.reassignSessionWaiterTx(tx, {
        sessionId: session.id,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        tableId: session.tableId,
        fromMembershipId: session.primaryWaiterMembershipId,
        toMembershipId: target.membershipId,
        toShiftSessionId: target.shiftSessionId,
        assignedByMembershipId: context.staffMembershipId!,
        reason: dto.reason?.trim() || 'CHANGE_SERVER',
        now,
      });

      return tx.tableSession.findFirstOrThrow({
        where: { id: session.id },
        include: {
          table: { include: { location: true } },
          primaryWaiter: true,
        },
      });
    });

    return this.toSessionDto(updated, context.staffMembershipId);
  }

  async moveSession(
    userId: string,
    tableSessionId: string,
    dto: MoveTableSessionDto,
  ): Promise<TableSessionResponseDto> {
    const context = await this.requireSessionActor(userId);
    const session = await this.loadOpenTransferSession(
      context.branchId!,
      tableSessionId,
    );
    await this.assertCanManageSession(context, session);
    if (session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }
    this.assertSessionTransferable(session.status);

    if (dto.targetTableId === session.tableId) {
      return this.toSessionDto(session, context.staffMembershipId);
    }

    const targetTable = await this.prisma.diningTable.findFirst({
      where: {
        id: dto.targetTableId,
        branchId: context.branchId!,
        archivedAt: null,
      },
      include: {
        location: true,
        sessions: {
          where: OPEN_SESSION,
          include: {
            bill: true,
            primaryWaiter: true,
            table: { include: { location: true } },
          },
          take: 1,
        },
      },
    });
    if (!targetTable) {
      throw new NotFoundException('Target table not found.');
    }
    if (targetTable.location.code === CALL_PICKUP_LOCATION) {
      throw new UnprocessableEntityException(
        'Cannot move a dine-in session to call pickup.',
      );
    }

    const targetSession = targetTable.sessions[0] ?? null;
    if (targetSession) {
      if (!dto.confirmMerge) {
        throw new ConflictException({
          status: 409,
          code: 'TABLE_MERGE_CONFIRM_REQUIRED',
          errors: {
            targetTableId: 'Target table is occupied. Confirm merge to continue.',
          },
          targetTableSessionId: targetSession.id,
          targetWaiterMembershipId: targetSession.primaryWaiterMembershipId,
          targetWaiterName: targetSession.primaryWaiter.employeeDisplayName,
        });
      }
      this.assertSessionTransferable(targetSession.status);
      if (
        targetSession.primaryWaiterMembershipId !==
        session.primaryWaiterMembershipId
      ) {
        await this.assertMembershipPin(
          targetSession.primaryWaiterMembershipId,
          dto.targetWaiterPin,
          'Receiving waiter must enter their PIN to merge into their table.',
        );
      }
      return this.mergeSessions(context, session, targetSession);
    }

    const timeZone = await this.getBranchTimeZone(context.branchId);
    const coverageOwner = await this.resolveCoverageWaiterOpenShift(
      context.branchId!,
      targetTable.id,
      timeZone,
    );

    // Section follows table: if destination coverage waiter is clocked in, hand off.
    const willHandOff =
      Boolean(coverageOwner) &&
      coverageOwner!.membershipId !== session.primaryWaiterMembershipId;
    if (willHandOff) {
      await this.assertMembershipPin(
        coverageOwner!.membershipId,
        dto.targetWaiterPin,
        'Section waiter must enter their PIN to receive this table.',
      );
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.tableSession.update({
        where: { id: session.id },
        data: {
          tableId: targetTable.id,
          version: { increment: 1 },
        },
      });
      await tx.diningTable.update({
        where: { id: session.tableId },
        data: { status: 'AVAILABLE', version: { increment: 1 } },
      });
      await tx.diningTable.update({
        where: { id: targetTable.id },
        data: { status: 'OCCUPIED', version: { increment: 1 } },
      });

      if (willHandOff && coverageOwner) {
        await this.reassignSessionWaiterTx(tx, {
          sessionId: session.id,
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          tableId: targetTable.id,
          fromMembershipId: session.primaryWaiterMembershipId,
          toMembershipId: coverageOwner.membershipId,
          toShiftSessionId: coverageOwner.shiftSessionId,
          assignedByMembershipId: context.staffMembershipId!,
          reason: 'TABLE_MOVED',
          now,
        });
      }

      return tx.tableSession.findFirstOrThrow({
        where: { id: session.id },
        include: {
          table: { include: { location: true } },
          primaryWaiter: true,
        },
      });
    });

    return this.toSessionDto(updated, context.staffMembershipId);
  }

  private async mergeSessions(
    context: AuthContextDto,
    source: Awaited<ReturnType<FloorService['loadOpenTransferSession']>>,
    target: {
      id: string;
      tableId: string;
      status: string;
      guestCount: number | null;
      primaryWaiterMembershipId: string;
      primaryWaiterShiftSessionId: string | null;
      bill: { id: string; status: string } | null;
      table: {
        displayName: string;
        displayNumber: string | null;
        location: { name: string };
      };
      primaryWaiter: { employeeDisplayName: string };
    },
  ): Promise<TableSessionResponseDto> {
    const sourceBill = await this.prisma.bill.findFirst({
      where: { tableSessionId: source.id },
      select: { id: true, status: true },
    });
    if (sourceBill && target.bill) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_MERGE_BOTH_HAVE_BILLS',
        errors: {
          session:
            'Both tables have bills. Cancel or settle one bill before merging.',
        },
      });
    }
    if (
      (sourceBill && ['PAID', 'CLOSED'].includes(sourceBill.status)) ||
      (target.bill && ['PAID', 'CLOSED'].includes(target.bill.status))
    ) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_MERGE_PAID_BILL',
        errors: { session: 'Cannot merge a paid or closed bill.' },
      });
    }

    const now = new Date();
    const mergedGuestCount =
      (source.guestCount ?? 0) + (target.guestCount ?? 0) || null;

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.order.updateMany({
        where: { tableSessionId: source.id },
        data: { tableSessionId: target.id },
      });
      await tx.orderItem.updateMany({
        where: { tableSessionId: source.id },
        data: { tableSessionId: target.id },
      });
      await tx.billRequest.updateMany({
        where: { tableSessionId: source.id },
        data: { tableSessionId: target.id },
      });
      if (sourceBill && !target.bill) {
        await tx.bill.update({
          where: { id: sourceBill.id },
          data: { tableSessionId: target.id, version: { increment: 1 } },
        });
      }

      const nextStatus =
        source.status === 'ACTIVE_ORDER' || target.status === 'ACTIVE_ORDER'
          ? 'ACTIVE_ORDER'
          : source.status === 'ATTENTION_REQUIRED' ||
              target.status === 'ATTENTION_REQUIRED'
            ? 'ATTENTION_REQUIRED'
            : source.status === 'BILL_READY' || target.status === 'BILL_READY'
              ? 'BILL_READY'
              : source.status === 'BILL_REQUESTED' ||
                  target.status === 'BILL_REQUESTED'
                ? 'BILL_REQUESTED'
                : target.status;

      await tx.tableSession.update({
        where: { id: target.id },
        data: {
          guestCount: mergedGuestCount,
          status: nextStatus,
          version: { increment: 1 },
        },
      });

      await tx.tableAssignment.updateMany({
        where: { tableSessionId: source.id, releasedAt: null },
        data: { releasedAt: now },
      });
      await tx.tableSession.update({
        where: { id: source.id },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId,
          closeReason: `Merged into ${target.table.displayName}`,
          version: { increment: 1 },
        },
      });
      await tx.diningTable.update({
        where: { id: source.tableId },
        data: { status: 'AVAILABLE', version: { increment: 1 } },
      });

      return tx.tableSession.findFirstOrThrow({
        where: { id: target.id },
        include: {
          table: { include: { location: true } },
          primaryWaiter: true,
        },
      });
    });

    return this.toSessionDto(updated, context.staffMembershipId);
  }

  private async reassignSessionWaiterTx(
    tx: Prisma.TransactionClient,
    args: {
      sessionId: string;
      tenantId: string;
      branchId: string;
      tableId: string;
      fromMembershipId: string;
      toMembershipId: string;
      toShiftSessionId: string;
      assignedByMembershipId: string;
      reason: string;
      now: Date;
    },
  ) {
    await tx.tableSession.update({
      where: { id: args.sessionId },
      data: {
        primaryWaiterMembershipId: args.toMembershipId,
        primaryWaiterShiftSessionId: args.toShiftSessionId,
        version: { increment: 1 },
      },
    });
    await tx.tableAssignment.updateMany({
      where: { tableSessionId: args.sessionId, releasedAt: null },
      data: { releasedAt: args.now },
    });
    await tx.tableAssignment.create({
      data: {
        tenantId: args.tenantId,
        branchId: args.branchId,
        tableSessionId: args.sessionId,
        waiterMembershipId: args.toMembershipId,
        shiftSessionId: args.toShiftSessionId,
        assignedByMembershipId: args.assignedByMembershipId,
        assignedAt: args.now,
        reason: args.reason,
      },
    });
    await tx.diningTable.updateMany({
      where: {
        id: args.tableId,
        assignedWaiterMembershipId: args.fromMembershipId,
      },
      data: {
        assignedWaiterMembershipId: args.toMembershipId,
        version: { increment: 1 },
      },
    });
  }

  private async assertMembershipPin(
    membershipId: string,
    pin: string | undefined,
    message: string,
  ) {
    const trimmed = String(pin ?? '').trim();
    if (!/^\d{4}$/.test(trimmed)) {
      throw new UnauthorizedException({
        status: 401,
        code: 'TARGET_WAITER_PIN_REQUIRED',
        message,
        errors: { targetWaiterPin: 'required' },
      });
    }
    const membership = await this.prisma.tenantStaffMembership.findFirst({
      where: { id: membershipId, status: 'ACTIVE' },
      include: { user: { include: { credential: true } } },
    });
    if (!membership?.user?.credential?.passwordHash) {
      throw new ForbiddenException(
        'Receiving waiter has no PIN configured.',
      );
    }
    const ok = await bcrypt.compare(
      trimmed,
      membership.user.credential.passwordHash,
    );
    if (!ok) {
      throw new UnauthorizedException({
        status: 401,
        code: 'TARGET_WAITER_PIN_INVALID',
        message: 'Invalid PIN for receiving waiter.',
        errors: { targetWaiterPin: 'invalid' },
      });
    }
  }

  private async requireClockedInWaiter(
    branchId: string,
    membershipId: string,
  ): Promise<{ membershipId: string; shiftSessionId: string }> {
    const waiterRoles = ['WAITER', 'DISPATCHER'];
    const shift = await this.prisma.shiftSession.findFirst({
      where: {
        branchId,
        staffMembershipId: membershipId,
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
      select: { id: true, staffMembershipId: true },
    });
    if (!shift) {
      throw new UnprocessableEntityException(
        'Target waiter must be clocked in on an open shift.',
      );
    }
    return {
      membershipId: shift.staffMembershipId,
      shiftSessionId: shift.id,
    };
  }

  private async resolveCoverageWaiterOpenShift(
    branchId: string,
    tableId: string,
    timeZone: string,
  ): Promise<{ membershipId: string; shiftSessionId: string } | null> {
    const definitions = await this.prisma.shiftDefinition.findMany({
      where: { branchId, status: 'ACTIVE' },
      orderBy: { startLocalTime: 'asc' },
    });
    if (definitions.length === 0) return null;

    const day = await this.resolveBranchBusinessDay(branchId);
    let shiftDefinitionId: string | null = null;
    // Roster mirrors coverage across shifts — do not flip by clock window.
    if (day.waiterFloorMode !== 'ROSTER') {
      const minutes = calendarMinutes(day.now, timeZone || day.timeZone);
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
          shiftDefinitionId = definition.id;
          break;
        }
      }
    }
    if (!shiftDefinitionId) shiftDefinitionId = definitions[0]?.id ?? null;
    if (!shiftDefinitionId) return null;

    const coverage = await this.prisma.diningTableShiftCoverage.findUnique({
      where: {
        diningTableId_shiftDefinitionId_dayCode: {
          diningTableId: tableId,
          shiftDefinitionId,
          dayCode: day.dayCode,
        },
      },
      select: { waiterMembershipId: true },
    });
    if (!coverage) return null;

    try {
      return await this.requireClockedInWaiter(
        branchId,
        coverage.waiterMembershipId,
      );
    } catch {
      return null;
    }
  }

  private async loadOpenTransferSession(branchId: string, tableSessionId: string) {
    const session = await this.prisma.tableSession.findFirst({
      where: { id: tableSessionId, branchId, ...OPEN_SESSION },
      include: {
        table: { include: { location: true } },
        primaryWaiter: true,
      },
    });
    if (!session) {
      throw new NotFoundException('Open table session not found.');
    }
    return session;
  }

  private assertSessionTransferable(status: string) {
    if (status === 'CLOSED' || status === 'PAID') {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_TRANSFER_BLOCKED',
        errors: {
          session: 'Paid or closed tables cannot be moved or reassigned.',
        },
      });
    }
  }

  private async assertCanManageSession(
    context: AuthContextDto,
    session: { primaryWaiterMembershipId: string },
  ) {
    const isOwner =
      session.primaryWaiterMembershipId === context.staffMembershipId;
    const isFloorManager = this.casl.can(context, 'manage', 'Floor');
    if (isOwner || isFloorManager) return;
    if (context.roleCode === 'SUPERVISOR' && context.tenantId && context.branchId) {
      const grants = await loadFloorGrants(
        this.prisma,
        context.tenantId,
        context.branchId,
      );
      if (actorMayManageFloor(context.roleCode, grants)) return;
    }
    throw new ForbiddenException(
      'Only the table owner or a manager can move or reassign this table.',
    );
  }

  private async requireSessionActor(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (this.casl.can(context, 'manage', 'Floor')) {
      return context;
    }
    if (context.roleCode === 'SUPERVISOR') {
      const grants = await loadFloorGrants(
        this.prisma,
        context.tenantId!,
        context.branchId!,
      );
      if (!actorMayManageFloor(context.roleCode, grants)) {
        throw new ForbiddenException({
          status: 403,
          code: 'FLOOR_GRANT_REQUIRED',
          message:
            'Supervisor floor manage is off. Ask a manager to enable it.',
        });
      }
      return context;
    }
    if (context.roleCode !== 'WAITER' && context.roleCode !== 'DISPATCHER') {
      throw new ForbiddenException('Only a waiter or manager can do this.');
    }
    const { context: withSession } = await resolveWaiterFloorAccess(
      this.prisma,
      context,
    );
    return withSession;
  }

  async listDispatcherBoard(
    userId: string,
  ): Promise<DispatcherBoardResponseDto> {
    const context = await this.requireDispatcherOnShift(userId);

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
    const context = await this.requireDispatcherOnShift(userId);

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

  async openCallPickup(
    userId: string,
    dto: OpenCallPickupDto,
  ): Promise<DispatcherCallOpenedDto> {
    const context = await this.requireDispatcherOnShift(userId);
    const customerName = dto.customerName.trim();
    const customerPhone = dto.customerPhone?.trim() || null;

    const day = await this.resolveBranchBusinessDay(context.branchId);
    const created = await this.prisma.outsideOrder.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        businessDate: day.businessDate,
        source: 'DISPATCHER',
        destinationType: 'OTHER',
        destinationName: customerName,
        customerName,
        customerPhone,
        createdByMembershipId: context.staffMembershipId!,
        waiterShiftSessionId: context.shiftSessionId!,
        requiresMaterialReturn: false,
        status: 'OPEN',
      },
    });

    return {
      outsideOrderId: created.id,
      destinationName: created.destinationName,
      customerName: created.customerName || customerName,
      customerPhone: created.customerPhone,
      status: created.status,
      version: created.version,
      openedAt: created.openedAt,
      mine: true,
    };
  }

  private async autoClosePastDayTables(
    branchId: string,
    day?: BranchBusinessDay,
  ): Promise<void> {
    const resolved = day ?? (await this.resolveBranchBusinessDay(branchId));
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
    dayHint?: BranchBusinessDay,
  ): Promise<FloorTablesResponseDto> {
    const day =
      dayHint ?? (await this.resolveBranchBusinessDay(context.branchId));
    void branchTimeZone;
    if (context.branchId) {
      await this.autoClosePastDayTables(context.branchId, day);
    }

    const locations = await this.prisma.tableLocation.findMany({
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
    });

    // Slim select: UI only needs location scalars + open session waiter name + item states.
    const tables = await this.prisma.diningTable.findMany({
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
          take: 1,
          select: {
            id: true,
            status: true,
            openedAt: true,
            guestCount: true,
            primaryWaiterMembershipId: true,
            version: true,
            primaryWaiter: { select: { employeeDisplayName: true } },
            orderItems: { select: { state: true } },
          },
        },
      },
      orderBy: [{ location: { sortOrder: 'asc' } }, { sortOrder: 'asc' }],
    });

    const shiftDefinitionId = await this.resolveActiveShiftDefinitionId(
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
        waiterName: session?.primaryWaiter?.employeeDisplayName ?? null,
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
    const day = await this.resolveBranchBusinessDay(context.branchId);
    const shiftDefinitionId = await this.resolveActiveShiftDefinitionId(
      context,
      day,
    );
    if (shiftDefinitionId) {
      const coverage = await this.prisma.diningTableShiftCoverage.findUnique({
        where: {
          diningTableId_shiftDefinitionId_dayCode: {
            diningTableId: tableId,
            shiftDefinitionId,
            dayCode: day.dayCode,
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
    dayOrTimeZone: BranchBusinessDay | string = DEFAULT_BRANCH_TIMEZONE,
  ): Promise<string | null> {
    const day =
      typeof dayOrTimeZone === 'string'
        ? await this.resolveBranchBusinessDay(context.branchId)
        : dayOrTimeZone;
    const timeZone = day.timeZone;

    const definitions = await this.prisma.shiftDefinition.findMany({
      where: { branchId: context.branchId!, status: 'ACTIVE' },
      orderBy: { startLocalTime: 'asc' },
    });
    if (definitions.length === 0) return null;

    // Roster: coverage is day-based and mirrored across shifts. Prefer today's
    // day plan, else the first active definition — never flip mid-day by window.
    if (day.waiterFloorMode === 'ROSTER') {
      if (context.staffMembershipId) {
        const dayPlan = await this.prisma.staffDayShift.findFirst({
          where: {
            staffMembershipId: context.staffMembershipId,
            dayCode: day.dayCode,
          },
          select: { shiftDefinitionId: true },
          orderBy: { shiftDefinitionId: 'asc' },
        });
        if (dayPlan?.shiftDefinitionId) {
          return dayPlan.shiftDefinitionId;
        }
      }
      return definitions[0]?.id ?? null;
    }

    const now = day.now;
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

    // Only honor the waiter's open ShiftSession if it is from today's business
    // day and its shift window is currently active (ignore stale/ended sessions).
    if (context.shiftSessionId) {
      const session = await this.prisma.shiftSession.findFirst({
        where: { id: context.shiftSessionId, branchId: context.branchId! },
        include: { assignment: true },
      });
      const sessionShiftId = session?.assignment?.shiftDefinitionId ?? null;
      const isTodaySession =
        session?.businessDate != null &&
        calendarYmd(session.businessDate, 'UTC') === day.ymd;
      if (
        isTodaySession &&
        sessionShiftId &&
        (inWindowShiftIds.size === 0 || inWindowShiftIds.has(sessionShiftId))
      ) {
        return sessionShiftId;
      }
    }

    if (context.staffMembershipId) {
      const dayPlans = await this.prisma.staffDayShift.findMany({
        where: {
          staffMembershipId: context.staffMembershipId,
          dayCode: day.dayCode,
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

  /** Branch timezone + cutoff → one business day for coverage / sessions. */
  private async resolveBranchBusinessDay(
    branchId: string | null | undefined,
    now = new Date(),
  ): Promise<BranchBusinessDay> {
    const floor: BranchFloorSettings | null = branchId
      ? await loadBranchFloorSettings(this.prisma, branchId)
      : null;
    const timeZone = floor?.timezone || DEFAULT_BRANCH_TIMEZONE;
    const cutoffHour = floor?.businessDayCutoffHour ?? 0;
    return {
      now,
      timeZone,
      cutoffHour,
      dayCode: businessDayCode(now, timeZone, cutoffHour),
      ymd: businessYmd(now, timeZone, cutoffHour),
      businessDate: businessDateUtc(now, timeZone, cutoffHour),
      waiterFloorMode: floor?.waiterFloorMode ?? 'SHIFT',
    };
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
    const { context: withSession } = await resolveWaiterFloorAccess(
      this.prisma,
      context,
    );
    return withSession;
  }

  private async requireDispatcherOnShift(
    userId: string,
  ): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (context.roleCode !== 'DISPATCHER') {
      throw new ForbiddenException('Call pickup board is for dispatchers.');
    }
    const { context: withSession } = await resolveWaiterFloorAccess(
      this.prisma,
      context,
    );
    return withSession;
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
