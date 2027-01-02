import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import {
  StartTableSessionDto,
  UpdateTableSessionCustomerDto,
} from '../dto/start-table-session.dto';
import {
  resolveNextAutoCustomerName,
  syncDiningTableOccupancyTx,
} from '../shared/floor-session-label.util';
import {
  CloseTableSessionDto,
  ForceCloseSessionDto,
} from '../dto/close-table-session.dto';
import { MoveTableSessionDto } from '../dto/move-table-session.dto';
import { ChangeTableWaiterDto } from '../dto/change-table-waiter.dto';
import { TableSessionResponseDto } from '../dto/table-session-response.dto';
import { FloorAccessService } from '../access/floor-access.service';
import { FloorReadsService } from '../reads/floor-reads.service';
import { FloorIdempotencyService } from '../shared/floor-idempotency.service';
import {
  CALL_PICKUP_LOCATION,
  CLOSE_COMMAND,
  OPEN_SESSION,
  START_COMMAND,
} from '../shared/floor-constants';
import { CHARGEABLE_ITEM } from '../../billing/shared/billing-constants';
import { lineTotal } from '../../billing/shared/billing-format';

@Injectable()
export class FloorSessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly casl: CaslService,
    private readonly access: FloorAccessService,
    private readonly reads: FloorReadsService,
    private readonly idempotency: FloorIdempotencyService,
  ) {}

  async startSession(
    userId: string,
    dto: StartTableSessionDto,
    idempotencyKey?: string,
  ): Promise<TableSessionResponseDto> {
    const context = await this.access.requireWaiterOnShift(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);

    const existing = await this.idempotency.findIdempotent(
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
    if (!(await this.access.canWaiterOpenTable(context, table.id))) {
      throw new ForbiddenException({
        status: 403,
        code: 'TABLE_NOT_ASSIGNED',
        errors: { table: 'TABLE_NOT_ASSIGNED' },
      });
    }

    const now = new Date();
    const day = await this.access.resolveBranchBusinessDay(context.branchId, now);
    const businessDate = day.businessDate;

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${table.id}, 3))`;

        const branchSettings = await tx.branchSettings.findUnique({
          where: { branchId: context.branchId! },
          select: { allowMultipleSessionsPerTable: true },
        });
        const allowMulti = Boolean(
          branchSettings?.allowMultipleSessionsPerTable,
        );

        const openSessions = await tx.tableSession.findMany({
          where: { tableId: table.id, ...OPEN_SESSION },
          orderBy: { openedAt: 'asc' },
          select: { id: true, openedAt: true, customerName: true },
        });

        if (
          !allowMulti &&
          (openSessions.length > 0 || table.status === 'OCCUPIED')
        ) {
          throw new ConflictException({
            status: 409,
            code: 'TABLE_NOT_AVAILABLE',
            errors: { table: 'TABLE_NOT_AVAILABLE' },
          });
        }

        let resolvedCustomerName = dto.customerName?.trim() || null;
        if (!resolvedCustomerName && allowMulti) {
          if (openSessions.length === 0) {
            resolvedCustomerName = 'Customer 1';
          } else {
            const sittingSessions = await tx.tableSession.findMany({
              where: {
                tableId: table.id,
                openedAt: { gte: openSessions[0].openedAt },
              },
              select: { customerName: true },
            });
            resolvedCustomerName = resolveNextAutoCustomerName(
              sittingSessions.map((s) => s.customerName),
            );
          }
        }

        const session = await tx.tableSession.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            tableId: table.id,
            businessDate,
            primaryWaiterMembershipId: context.staffMembershipId!,
            primaryWaiterShiftSessionId: context.shiftSessionId!,
            sessionKind: 'DINE_IN',
            customerName: resolvedCustomerName,
            customerPhone: dto.customerPhone?.trim() || null,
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

        const payload = this.reads.toSessionDto(session, context.staffMembershipId!);
        await this.idempotency.storeIdempotent(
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

  async closeSession(
    userId: string,
    tableSessionId: string,
    dto: CloseTableSessionDto,
    idempotencyKey?: string,
  ): Promise<TableSessionResponseDto> {
    const context = await this.access.requireBranch(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);

    const existing = await this.idempotency.findIdempotent(context, CLOSE_COMMAND, key, {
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
      session.status !== 'CREDIT' &&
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
      await syncDiningTableOccupancyTx(tx, session.tableId);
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
      const payload = this.reads.toSessionDto(updated, context.staffMembershipId);
      await this.idempotency.storeIdempotent(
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


  async forceCloseSession(
    userId: string,
    tableSessionId: string,
    dto: ForceCloseSessionDto,
  ): Promise<TableSessionResponseDto> {
    const context = await this.access.requireBranch(userId);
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
      return this.reads.toSessionDto(session, context.staffMembershipId);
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
        await syncDiningTableOccupancyTx(tx, session.tableId);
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
      return this.reads.toSessionDto(healed, context.staffMembershipId);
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
    if (
      liveItems.length > 0 &&
      session.status !== 'PAID' &&
      session.status !== 'CREDIT'
    ) {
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
      await syncDiningTableOccupancyTx(tx, session.tableId);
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

    return this.reads.toSessionDto(updated, context.staffMembershipId);
  }

  async changeSessionWaiter(
    userId: string,
    tableSessionId: string,
    dto: ChangeTableWaiterDto,
  ): Promise<TableSessionResponseDto> {
    const context = await this.access.requireSessionActor(userId);
    const session = await this.loadOpenTransferSession(
      context.branchId!,
      tableSessionId,
    );
    await this.access.assertCanManageSession(context, session);
    if (session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }
    this.access.assertSessionTransferable(session.status);

    if (dto.waiterMembershipId === session.primaryWaiterMembershipId) {
      return this.reads.toSessionDto(session, context.staffMembershipId);
    }

    const target = await this.access.requireClockedInWaiter(
      context.branchId!,
      dto.waiterMembershipId,
    );
    await this.access.assertMembershipPin(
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

    return this.reads.toSessionDto(updated, context.staffMembershipId);
  }

  async updateCustomerName(
    userId: string,
    tableSessionId: string,
    dto: UpdateTableSessionCustomerDto,
  ): Promise<TableSessionResponseDto> {
    const context = await this.access.requireSessionActor(userId);
    const trimmed = dto.customerName?.trim();
    if (!trimmed) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { customerName: 'Customer name cannot be empty.' },
      });
    }

    const session = await this.prisma.tableSession.findFirst({
      where: { id: tableSessionId, branchId: context.branchId! },
      include: {
        table: { include: { location: true } },
        primaryWaiter: true,
        assignments: {
          where: { releasedAt: null },
          select: { waiterMembershipId: true },
        },
      },
    });
    if (!session) {
      throw new NotFoundException('Table session not found.');
    }

    const isAssigned = session.assignments.some(
      (a) => a.waiterMembershipId === context.staffMembershipId,
    );
    if (!isAssigned) {
      await this.access.assertCanManageSession(context, session);
    }

    if (session.status === 'CLOSED' || session.closedAt) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { session: 'alreadyClosed' },
      });
    }

    if (dto.expectedVersion != null && session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }

    const updated = await this.prisma.tableSession.update({
      where: { id: session.id },
      data: {
        customerName: trimmed.slice(0, 120),
        version: { increment: 1 },
      },
      include: {
        table: { include: { location: true } },
        primaryWaiter: true,
      },
    });

    return this.reads.toSessionDto(updated, context.staffMembershipId);
  }

  async moveSession(
    userId: string,
    tableSessionId: string,
    dto: MoveTableSessionDto,
  ): Promise<TableSessionResponseDto> {
    const context = await this.access.requireSessionActor(userId);
    const session = await this.loadOpenTransferSession(
      context.branchId!,
      tableSessionId,
    );
    await this.access.assertCanManageSession(context, session);
    if (session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }
    this.access.assertSessionTransferable(session.status);

    if (dto.targetTableId === session.tableId) {
      return this.reads.toSessionDto(session, context.staffMembershipId);
    }

    const [targetTable, branchSettings] = await Promise.all([
      this.prisma.diningTable.findFirst({
        where: {
          id: dto.targetTableId,
          branchId: context.branchId!,
          archivedAt: null,
        },
        include: {
          location: true,
          sessions: {
            where: OPEN_SESSION,
            orderBy: { openedAt: 'asc' },
            include: {
              bill: true,
              primaryWaiter: true,
              table: { include: { location: true } },
            },
          },
        },
      }),
      this.prisma.branchSettings.findUnique({
        where: { branchId: context.branchId! },
        select: { allowMultipleSessionsPerTable: true },
      }),
    ]);
    if (!targetTable) {
      throw new NotFoundException('Target table not found.');
    }
    if (targetTable.location.code === CALL_PICKUP_LOCATION) {
      throw new UnprocessableEntityException(
        'Cannot move a dine-in session to call pickup.',
      );
    }

    const allowMulti = Boolean(branchSettings?.allowMultipleSessionsPerTable);
    const targetSessions = targetTable.sessions;
    const shouldMoveAsNewTab = Boolean(dto.asNewTab && allowMulti);
    const targetSession =
      (dto.targetTableSessionId
        ? targetSessions.find((s) => s.id === dto.targetTableSessionId)
        : targetSessions[0]) ?? null;
    if (targetSessions.length > 0 && !shouldMoveAsNewTab) {
      if (!dto.confirmMerge) {
        throw new ConflictException({
          status: 409,
          code: 'TABLE_MERGE_CONFIRM_REQUIRED',
          errors: {
            targetTableId: 'Target table is occupied. Confirm merge to continue.',
          },
          allowNewTabMove: allowMulti,
          targetTableSessionId: targetSession?.id ?? targetSessions[0].id,
          targetWaiterMembershipId:
            targetSession?.primaryWaiterMembershipId ??
            targetSessions[0].primaryWaiterMembershipId,
          targetWaiterName:
            targetSession?.primaryWaiter.employeeDisplayName ??
            targetSessions[0].primaryWaiter.employeeDisplayName,
          targetSessions: targetSessions.map((s) => ({
            tableSessionId: s.id,
            customerName: s.customerName,
            waiterMembershipId: s.primaryWaiterMembershipId,
            waiterName: s.primaryWaiter.employeeDisplayName,
          })),
        });
      }
      if (!targetSession) {
        throw new NotFoundException('Target table session not found.');
      }
      this.access.assertSessionTransferable(targetSession.status);
      if (
        targetSession.primaryWaiterMembershipId !==
        session.primaryWaiterMembershipId
      ) {
        await this.access.assertMembershipPin(
          targetSession.primaryWaiterMembershipId,
          dto.targetWaiterPin,
          'Receiving waiter must enter their PIN to merge into their table.',
        );
      }
      return this.mergeSessions(context, session, targetSession);
    }

    const timeZone = await this.access.getBranchTimeZone(context.branchId);
    const coverageOwner = await this.access.resolveCoverageWaiterOpenShift(
      context.branchId!,
      targetTable.id,
      timeZone,
    );

    // Section follows table: if destination coverage waiter is clocked in, hand off.
    const willHandOff =
      Boolean(coverageOwner) &&
      coverageOwner!.membershipId !== session.primaryWaiterMembershipId;
    if (willHandOff) {
      await this.access.assertMembershipPin(
        coverageOwner!.membershipId,
        dto.targetWaiterPin,
        'Section waiter must enter their PIN to receive this table.',
      );
    }

    const nextCustomerName = (() => {
      if (!shouldMoveAsNewTab) return session.customerName;
      const cur = session.customerName?.trim();
      const targetNames = targetSessions.map((s) => s.customerName);
      if (!cur) return resolveNextAutoCustomerName(targetNames);
      const collides = targetNames.some(
        (n) => n?.trim().toLowerCase() === cur.toLowerCase(),
      );
      if (collides && /^customer\s+\d+$/i.test(cur)) {
        return resolveNextAutoCustomerName(targetNames);
      }
      return cur;
    })();

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.tableSession.update({
        where: { id: session.id },
        data: {
          tableId: targetTable.id,
          ...(shouldMoveAsNewTab ? { customerName: nextCustomerName } : {}),
          version: { increment: 1 },
        },
      });
      await syncDiningTableOccupancyTx(tx, session.tableId);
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

    return this.reads.toSessionDto(updated, context.staffMembershipId);
  }

  private async mergeSessions(
    context: AuthContextDto,
    source: Awaited<ReturnType<FloorSessionsService['loadOpenTransferSession']>>,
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
      select: { id: true, status: true, amountPaid: true },
    });
    const targetBill = target.bill
      ? await this.prisma.bill.findFirst({
          where: { id: target.bill.id },
          select: { id: true, status: true, amountPaid: true },
        })
      : null;
    if (sourceBill && targetBill) {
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
      (targetBill && ['PAID', 'CLOSED'].includes(targetBill.status))
    ) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_MERGE_PAID_BILL',
        errors: { session: 'Cannot merge a paid or closed bill.' },
      });
    }
    if (
      (sourceBill && new Prisma.Decimal(sourceBill.amountPaid).gt(0)) ||
      (targetBill && new Prisma.Decimal(targetBill.amountPaid).gt(0))
    ) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_MERGE_PARTIAL_PAYMENT',
        errors: {
          session:
            'Cannot merge a table that already has a payment on the bill.',
        },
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
      if (sourceBill && !targetBill) {
        await tx.bill.update({
          where: { id: sourceBill.id },
          data: { tableSessionId: target.id, version: { increment: 1 } },
        });
      }

      const mergedBill = await this.rebuildMergedTableBill(tx, target.id);

      const nextStatus = mergedBill
        ? 'BILL_READY'
        : source.status === 'ACTIVE_ORDER' || target.status === 'ACTIVE_ORDER'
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
      await syncDiningTableOccupancyTx(tx, source.tableId);

      return tx.tableSession.findFirstOrThrow({
        where: { id: target.id },
        include: {
          table: { include: { location: true } },
          primaryWaiter: true,
        },
      });
    });

    return this.reads.toSessionDto(updated, context.staffMembershipId);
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

  /**
   * After a merge, unpaid bills must include every chargeable item now on the
   * surviving table. Otherwise the order can be 1600 while the bill stays 1550.
   */
  private async rebuildMergedTableBill(
    tx: Prisma.TransactionClient,
    tableSessionId: string,
  ) {
    const bill = await tx.bill.findFirst({
      where: { tableSessionId },
      include: { lines: true },
    });
    if (!bill) return null;
    if (['PAID', 'CLOSED'].includes(bill.status)) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_MERGE_PAID_BILL',
        errors: { session: 'Cannot merge a paid or closed bill.' },
      });
    }
    if (new Prisma.Decimal(bill.amountPaid).gt(0)) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_MERGE_PARTIAL_PAYMENT',
        errors: {
          session:
            'Cannot merge a table that already has a payment on the bill.',
        },
      });
    }

    const items = await tx.orderItem.findMany({
      where: { tableSessionId },
      include: { modifiers: true },
      orderBy: { confirmedAt: 'asc' },
    });
    const chargeable = items.filter((item) =>
      CHARGEABLE_ITEM(item.state, item.cancelledAt),
    );
    const chargedTotal = chargeable.reduce(
      (sum, item) => sum.plus(lineTotal(item)),
      new Prisma.Decimal(0),
    );
    const cancelledAmount = bill.lines
      .filter((line) => line.chargeStatus !== 'CHARGED')
      .reduce(
        (sum, line) => sum.plus(line.lineTotal),
        new Prisma.Decimal(0),
      );

    await tx.billLine.deleteMany({
      where: { billId: bill.id, chargeStatus: 'CHARGED' },
    });
    if (chargeable.length > 0) {
      await tx.billLine.createMany({
        data: chargeable.map((item, sortOrder) => {
          const modifierTotal = item.modifiers.reduce(
            (sum, entry) => sum.plus(entry.priceDeltaSnapshot),
            new Prisma.Decimal(0),
          );
          return {
            tenantId: bill.tenantId,
            billId: bill.id,
            orderItemId: item.id,
            itemNameSnapshot: item.itemNameSnapshot,
            quantity: item.quantity,
            unitPriceSnapshot: item.unitPriceSnapshot,
            modifierTotalSnapshot: modifierTotal,
            lineTotal: lineTotal(item),
            currencyCode: item.currencyCode,
            chargeStatus: 'CHARGED',
            sortOrder,
          };
        }),
      });
    }

    await tx.bill.update({
      where: { id: bill.id },
      data: {
        subtotalAmount: chargedTotal.plus(cancelledAmount),
        cancelledAmount,
        totalAmount: chargedTotal,
        version: { increment: 1 },
      },
    });
    return bill;
  }

  async loadOpenTransferSession(branchId: string, tableSessionId: string) {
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
}
