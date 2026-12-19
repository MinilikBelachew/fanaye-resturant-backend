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
import { InventoryService } from '../inventory/inventory.service';
import { businessYmd } from '../common/business-date';
import { lockBranch } from '../billing/financial-guard';
import { auditRange, reconcile } from '../billing/reconciliation';
import {
  CreateDailyCloseDto,
  VersionedDailyCloseDto,
} from './dto/daily-close.dto';
import {
  DailyCloseBlockerDto,
  DailyCloseDto,
  DailyCloseListResponseDto,
  DailyCloseLockResponseDto,
  DailyClosePreviewResponseDto,
  DailyCloseResponseDto,
  DailyCloseStationLineDto,
  DailyCloseSummaryDto,
  DailyCloseWaiterLineDto,
} from './dto/daily-close-response.dto';

const CREATE_COMMAND = 'daily_close.create';
const LOCK_COMMAND = 'daily_close.lock';
const OPEN_KITCHEN_STATES = [
  'CONFIRMED',
  'QUEUED',
  'ACKNOWLEDGED',
  'IN_PREPARATION',
  'READY',
  'DELAYED',
] as const;
const DAY_CLOSE_ABANDON_REASON = 'Day closed – abandoned kitchen ticket';

/** Kitchen tickets are auto-cancelled on lock; they must not block readiness. */
function hardBlockers(
  blockers: DailyCloseBlockerDto[],
): DailyCloseBlockerDto[] {
  return blockers.filter((blocker) => blocker.code !== 'OPEN_KITCHEN_TICKET');
}

type Snapshot = {
  summary: DailyCloseSummaryDto;
  waiters: DailyCloseWaiterLineDto[];
  stations: DailyCloseStationLineDto[];
  blockers: DailyCloseBlockerDto[];
  tableCount: number;
  orderCount: number;
  itemCount: number;
  managerOverrideCount: number;
  raw: {
    grossOrderValue: Prisma.Decimal;
    cancelledValue: Prisma.Decimal;
    netBilledSales: Prisma.Decimal;
    cashSales: Prisma.Decimal;
    verifiedTransferSales: Prisma.Decimal;
    pendingTransferAmount: Prisma.Decimal;
    suspiciousTransferAmount: Prisma.Decimal;
    cashierExpectedCash: Prisma.Decimal;
    cashierCountedCash: Prisma.Decimal;
    cashierVariance: Prisma.Decimal;
    undroppedWaiterCash: Prisma.Decimal;
    kitchenTicketValue: Prisma.Decimal;
  };
};

@Injectable()
export class DailyCloseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly inventory: InventoryService,
  ) {}

  async financialAudit(
    userId: string,
    from: string,
    to: string,
    page?: string,
  ) {
    const context = await this.requirePrepare(userId);
    if (
      !context.branchId ||
      !context.tenantId ||
      !['MANAGER', 'OWNER_ADMIN', 'FNB_MANAGER'].includes(context.roleCode)
    )
      throw new ForbiddenException();
    return auditRange(
      this.prisma,
      userId,
      context.tenantId,
      context.branchId,
      from,
      to,
      page,
    );
  }

  async preview(
    userId: string,
    businessDateRaw?: string,
  ): Promise<DailyClosePreviewResponseDto> {
    const context = await this.requirePrepare(userId);
    const businessDate = this.parseBusinessDate(
      businessDateRaw ?? businessYmd(),
    );
    const snapshot = await this.buildSnapshot(context.branchId!, businessDate);
    const existing = await this.prisma.operationalDailyClose.findUnique({
      where: {
        branchId_businessDate: {
          branchId: context.branchId!,
          businessDate,
        },
      },
    });

    const blocking = hardBlockers(snapshot.blockers);
    return {
      data: {
        businessDate: ymd(businessDate),
        currencyCode: 'ETB',
        readiness: {
          ready: blocking.length === 0,
          blockers: snapshot.blockers,
        },
        summary: snapshot.summary,
        orderCount: snapshot.orderCount,
        itemCount: snapshot.itemCount,
        tableCount: snapshot.tableCount,
        openTableCount: snapshot.blockers.filter(
          (b) =>
            b.code === 'OPEN_TABLE_SESSION' || b.code === 'OPEN_ROOM_SESSION',
        ).length,
        waiters: snapshot.waiters,
        stations: snapshot.stations,
        existingDailyCloseId: existing?.id ?? null,
        existingStatus: existing?.status ?? null,
        existingVersion: existing?.version ?? null,
      },
    };
  }

  async create(
    userId: string,
    dto: CreateDailyCloseDto,
    idempotencyKey?: string,
  ): Promise<DailyCloseResponseDto> {
    const context = await this.requirePrepare(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existingIdempotent = await this.findIdempotent(
      context,
      CREATE_COMMAND,
      key,
      dto,
    );
    if (existingIdempotent) {
      return existingIdempotent as unknown as DailyCloseResponseDto;
    }

    const businessDate = this.parseBusinessDate(dto.businessDate);
    const already = await this.prisma.operationalDailyClose.findUnique({
      where: {
        branchId_businessDate: {
          branchId: context.branchId!,
          businessDate,
        },
      },
    });
    if (already) {
      throw new ConflictException({
        status: 409,
        code: 'DAILY_CLOSE_ALREADY_EXISTS',
        errors: { dailyCloseId: already.id },
      });
    }

    const snapshot = await this.buildSnapshot(context.branchId!, businessDate);
    const status =
      hardBlockers(snapshot.blockers).length === 0
        ? 'READY_FOR_REVIEW'
        : 'DRAFT';

    const payload = await this.prisma.$transaction(async (tx) => {
      const close = await tx.operationalDailyClose.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate,
          status,
          currencyCode: 'ETB',
          generatedByMembershipId: context.staffMembershipId!,
          ...this.totalsData(snapshot),
          tableCount: snapshot.tableCount,
          orderCount: snapshot.orderCount,
          itemCount: snapshot.itemCount,
          managerOverrideCount: snapshot.managerOverrideCount,
          blockingIssuesJson: {
            issues: snapshot.blockers,
            kitchenTicketValue: snapshot.summary.kitchenTicketValue,
          } as unknown as Prisma.InputJsonValue,
        },
      });
      await this.replaceLines(tx, context, close.id, snapshot);
      const dtoOut = await this.toDtoFromId(tx, close.id);
      const wrapped = { data: dtoOut };
      await this.storeIdempotent(
        tx,
        context,
        CREATE_COMMAND,
        key,
        dto,
        wrapped,
        close.id,
      );
      return wrapped;
    });

    return payload;
  }

  async refresh(
    userId: string,
    dailyCloseId: string,
  ): Promise<DailyCloseResponseDto> {
    const context = await this.requirePrepare(userId);
    const close = await this.requireClose(context, dailyCloseId);
    if (close.status === 'LOCKED') {
      throw new ConflictException({
        status: 409,
        code: 'DAILY_CLOSE_ALREADY_LOCKED',
        errors: { status: close.status },
      });
    }
    if (!['DRAFT', 'READY_FOR_REVIEW', 'APPROVED'].includes(close.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'DAILY_CLOSE_NOT_REFRESHABLE',
        errors: { status: close.status },
      });
    }

    const snapshot = await this.buildSnapshot(
      context.branchId!,
      close.businessDate,
    );
    const status =
      close.status === 'APPROVED'
        ? 'APPROVED'
        : hardBlockers(snapshot.blockers).length === 0
          ? 'READY_FOR_REVIEW'
          : 'DRAFT';

    await this.prisma.$transaction(async (tx) => {
      await tx.operationalDailyClose.update({
        where: {
          id: close.id,
          version: close.version,
          status: { not: 'LOCKED' },
        },
        data: {
          status,
          ...this.totalsData(snapshot),
          tableCount: snapshot.tableCount,
          orderCount: snapshot.orderCount,
          itemCount: snapshot.itemCount,
          managerOverrideCount: snapshot.managerOverrideCount,
          blockingIssuesJson: {
            issues: snapshot.blockers,
            kitchenTicketValue: snapshot.summary.kitchenTicketValue,
          } as unknown as Prisma.InputJsonValue,
          version: { increment: 1 },
        },
      });
      await this.replaceLines(tx, context, close.id, snapshot);
    });

    return { data: await this.toDtoFromId(this.prisma, close.id) };
  }

  async approve(
    userId: string,
    dailyCloseId: string,
    dto: VersionedDailyCloseDto,
  ): Promise<DailyCloseResponseDto> {
    const context = await this.requireApprove(userId);
    const close = await this.requireClose(context, dailyCloseId);
    if (close.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        code: 'VERSION_CONFLICT',
        errors: { expectedVersion: close.version },
      });
    }
    if (close.status === 'LOCKED') {
      throw new ConflictException({
        status: 409,
        code: 'DAILY_CLOSE_ALREADY_LOCKED',
        errors: { status: close.status },
      });
    }
    if (!['READY_FOR_REVIEW', 'DRAFT', 'APPROVED'].includes(close.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'DAILY_CLOSE_NOT_APPROVABLE',
        errors: { status: close.status },
      });
    }

    await this.prisma.operationalDailyClose.update({
      where: {
        id: close.id,
        version: close.version,
        status: { not: 'LOCKED' },
      },
      data: {
        status: 'APPROVED',
        approvedAt: new Date(),
        approvedByMembershipId: context.staffMembershipId!,
        version: { increment: 1 },
      },
    });

    return { data: await this.toDtoFromId(this.prisma, close.id) };
  }

  async lock(
    userId: string,
    dailyCloseId: string,
    dto: VersionedDailyCloseDto,
    idempotencyKey?: string,
  ): Promise<DailyCloseLockResponseDto> {
    const context = await this.requireLock(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existingIdempotent = await this.findIdempotent(
      context,
      LOCK_COMMAND,
      key,
      { dailyCloseId, ...dto },
    );
    if (existingIdempotent) {
      return existingIdempotent as unknown as DailyCloseLockResponseDto;
    }

    const close = await this.requireClose(context, dailyCloseId);
    if (close.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        code: 'VERSION_CONFLICT',
        errors: { expectedVersion: close.version },
      });
    }
    if (close.status === 'LOCKED') {
      throw new ConflictException({
        status: 409,
        code: 'DAILY_CLOSE_ALREADY_LOCKED',
        errors: { status: close.status },
      });
    }

    const now = new Date();
    const payload = await this.prisma.$transaction(
      async (tx) => {
        await lockBranch(tx, context.branchId!, true);
        const current = await tx.operationalDailyClose.findUniqueOrThrow({
          where: { id: close.id },
        });
        if (current.status === 'LOCKED' || current.version !== close.version)
          throw new ConflictException('Close changed. Reload.');
        await this.abandonOpenKitchenTickets(context, tx, close.businessDate);
        const snapshot = await this.buildSnapshot(
          context.branchId!,
          close.businessDate,
          tx,
        );
        const blocking = hardBlockers(snapshot.blockers);
        if (blocking.length)
          throw new ConflictException({
            status: 409,
            code: 'DAILY_CLOSE_BLOCKED',
            errors: { blockers: blocking },
          });
        const updated = await tx.operationalDailyClose.update({
          where: {
            id: close.id,
            version: close.version,
            status: { not: 'LOCKED' },
          },
          data: {
            status: 'LOCKED',
            lockedAt: now,
            lockedByMembershipId: context.staffMembershipId!,
            approvedAt: close.approvedAt ?? now,
            approvedByMembershipId:
              close.approvedByMembershipId ?? context.staffMembershipId!,
            ...this.totalsData(snapshot),
            tableCount: snapshot.tableCount,
            orderCount: snapshot.orderCount,
            itemCount: snapshot.itemCount,
            managerOverrideCount: snapshot.managerOverrideCount,
            blockingIssuesJson: {
              issues: [],
              kitchenTicketValue: snapshot.summary.kitchenTicketValue,
            },
            version: { increment: 1 },
          },
        });
        await this.replaceLines(tx, context, close.id, snapshot);
        const wrapped: DailyCloseLockResponseDto = {
          data: {
            dailyCloseId: updated.id,
            status: updated.status,
            businessDate: ymd(updated.businessDate),
            lockedAt: updated.lockedAt,
            lockedByMembershipId: updated.lockedByMembershipId,
            version: updated.version,
          },
        };
        await this.storeIdempotent(
          tx,
          context,
          LOCK_COMMAND,
          key,
          { dailyCloseId, ...dto },
          wrapped,
          updated.id,
        );
        return wrapped;
      },
      { timeout: 60000 },
    );

    return payload;
  }

  async list(
    userId: string,
    query: { from?: string; to?: string; status?: string },
  ): Promise<DailyCloseListResponseDto> {
    const context = await this.requirePrepare(userId);
    const where: Prisma.OperationalDailyCloseWhereInput = {
      branchId: context.branchId!,
    };
    if (query.from || query.to) {
      where.businessDate = {};
      if (query.from)
        where.businessDate.gte = this.parseBusinessDate(query.from);
      if (query.to) where.businessDate.lte = this.parseBusinessDate(query.to);
    }
    if (query.status?.trim()) {
      where.status = {
        in: query.status
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      };
    }

    const rows = await this.prisma.operationalDailyClose.findMany({
      where,
      orderBy: { businessDate: 'desc' },
      take: 30,
      include: {
        waiterLines: { include: { waiter: true } },
        stationLines: true,
      },
    });

    return {
      data: rows.map((row) => this.mapClose(row)),
    };
  }

  async getOne(
    userId: string,
    dailyCloseId: string,
  ): Promise<DailyCloseResponseDto> {
    const context = await this.requirePrepare(userId);
    await this.requireClose(context, dailyCloseId);
    return { data: await this.toDtoFromId(this.prisma, dailyCloseId) };
  }

  private async buildSnapshot(
    branchId: string,
    businessDate: Date,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<Snapshot> {
    const [
      bills,
      payments,
      openSessions,
      leftoverOpenSessions,
      openRoomSessions,
      leftoverOpenRoomSessions,
      openKitchenTickets,
      openDrops,
      receivedDrops,
      cashierSessions,
      reconciliations,
      waiterShifts,
      orderItems,
      stations,
    ] = await Promise.all([
      db.bill.findMany({
        where: {
          branchId,
          businessDate,
          status: { notIn: ['CANCELLED', 'FAILED', 'VOID', 'VOIDED'] },
        },
      }),
      db.payment.findMany({
        where: {
          branchId,
          businessDate,
        },
        include: {
          bill: {
            include: {
              tableSession: { include: { table: true } },
              roomSession: { include: { hotelRoom: true } },
            },
          },
        },
      }),
      db.tableSession.findMany({
        where: {
          branchId,
          businessDate,
          // PAID+closedAt leftovers must not block daily close / force-close.
          status: { not: 'CLOSED' },
          closedAt: null,
          sessionKind: { notIn: ['CALL_PICKUP', 'COUNTER'] },
        },
        include: { table: true },
      }),
      db.tableSession.findMany({
        where: {
          branchId,
          status: { not: 'CLOSED' },
          closedAt: null,
          sessionKind: { notIn: ['CALL_PICKUP', 'COUNTER'] },
          businessDate: { lt: businessDate },
        },
        include: { table: true },
      }),
      db.roomSession.findMany({
        where: {
          branchId,
          businessDate,
          status: { not: 'CLOSED' },
          closedAt: null,
        },
        include: { hotelRoom: true },
      }),
      db.roomSession.findMany({
        where: {
          branchId,
          status: { not: 'CLOSED' },
          closedAt: null,
          businessDate: { lt: businessDate },
        },
        include: { hotelRoom: true },
      }),
      db.orderItem.findMany({
        where: {
          branchId,
          businessDate: { lte: businessDate },
          cancelledAt: null,
          state: { in: [...OPEN_KITCHEN_STATES] },
        },
        include: {
          tableSession: { include: { table: true } },
          roomSession: { include: { hotelRoom: true } },
        },
        take: 200,
      }),
      db.cashDrop.findMany({
        where: {
          branchId,
          businessDate: { lte: businessDate },
          status: { in: ['INITIATED', 'DISPUTED'] },
        },
        include: { waiter: true },
      }),
      db.cashDrop.findMany({
        where: {
          branchId,
          status: { in: ['RECEIVED', 'RESOLVED'] },
          businessDate,
        },
      }),
      db.cashierFinancialSession.findMany({
        where: { branchId, businessDate },
        include: { cashier: true, reconciliation: true },
      }),
      db.cashierReconciliation.findMany({
        where: { branchId, businessDate },
      }),
      db.shiftSession.findMany({
        where: {
          branchId,
          AND: [
            { businessDate },
            { cashierSession: { is: null } },
            { NOT: { role: { code: 'CASHIER' } } },
            {
              OR: [
                { role: { code: 'WAITER' } },
                { payments: { some: {} } },
                { waiterCashDrops: { some: {} } },
                { orders: { some: {} } },
              ],
            },
          ],
        },
        include: { membership: true },
      }),
      db.orderItem.findMany({
        where: {
          branchId,
          businessDate,
        },
        include: { modifiers: true },
      }),
      db.preparationStation.findMany({
        where: { branchId },
      }),
    ]);

    const shifts = waiterShifts;
    const dayItems = orderItems;
    const dayPayments = payments;
    const netBilledSales = bills.reduce(
      (sum, bill) => sum.plus(bill.totalAmount),
      new Prisma.Decimal(0),
    );
    let cancelledValue = new Prisma.Decimal(0);
    let kitchenTicketValue = new Prisma.Decimal(0);
    for (const item of dayItems) {
      const value = item.modifiers
        .reduce((v, m) => v.plus(m.priceDeltaSnapshot), item.unitPriceSnapshot)
        .mul(item.quantity);
      if (item.state === 'CANCELLED' || item.cancelledAt)
        cancelledValue = cancelledValue.plus(value);
      else if (!['VOIDED', 'CANNOT_PREPARE'].includes(item.state))
        kitchenTicketValue = kitchenTicketValue.plus(value);
    }
    const grossOrderValue = kitchenTicketValue.plus(cancelledValue);

    let cashSales = new Prisma.Decimal(0);
    let verifiedTransferSales = new Prisma.Decimal(0);
    let pendingTransferAmount = new Prisma.Decimal(0);
    let suspiciousTransferAmount = new Prisma.Decimal(0);

    for (const payment of dayPayments) {
      if (payment.method === 'CASH' && payment.status === 'SETTLED') {
        cashSales = cashSales.plus(payment.amount);
      }
      if (payment.method === 'TRANSFER') {
        if (['SETTLED', 'VERIFIED'].includes(payment.status)) {
          verifiedTransferSales = verifiedTransferSales.plus(payment.amount);
        } else if (
          ['VERIFICATION_PENDING', 'PENDING', 'SUBMITTED'].includes(
            payment.status,
          )
        ) {
          pendingTransferAmount = pendingTransferAmount.plus(payment.amount);
        } else if (
          ['REJECTED', 'SUSPICIOUS', 'FLAGGED'].includes(payment.status)
        ) {
          suspiciousTransferAmount = suspiciousTransferAmount.plus(
            payment.amount,
          );
        }
      }
    }

    let cashierExpectedCash = new Prisma.Decimal(0);
    let cashierCountedCash = new Prisma.Decimal(0);
    const expectedBySessionId = new Map<string, Prisma.Decimal>();
    for (const session of cashierSessions) {
      const expected = await this.sessionExpected(session, db);
      expectedBySessionId.set(session.id, expected);
      cashierExpectedCash = cashierExpectedCash.plus(expected);
      if (session.reconciliation) {
        cashierCountedCash = cashierCountedCash.plus(
          session.reconciliation.countedCashAmount,
        );
      }
    }
    const openingFloat = cashierSessions.reduce(
      (sum, session) => sum.plus(session.openingFloatAmount),
      new Prisma.Decimal(0),
    );
    const receivedDropTotal = receivedDrops.reduce(
      (sum, drop) =>
        sum.plus(
          drop.resolutionAmount ?? drop.countedAmount ?? drop.declaredAmount,
        ),
      new Prisma.Decimal(0),
    );
    const drawerFloor = openingFloat.plus(receivedDropTotal);
    if (cashierExpectedCash.lt(drawerFloor)) {
      cashierExpectedCash = drawerFloor;
    }
    const cashierVariance = cashierCountedCash.minus(cashierExpectedCash);

    const waiters: DailyCloseWaiterLineDto[] = [];
    let undroppedWaiterCash = new Prisma.Decimal(0);

    for (const shift of shifts) {
      const line = await this.waiterLineForShift(
        branchId,
        shift.id,
        shift.staffMembershipId,
        shift.membership.employeeDisplayName,
        businessDate,
        db,
      );
      // Only list waiters with real activity for this day (not empty shifts).
      const hasActivity =
        line.ordersCreatedCount > 0 ||
        line.tablesServedCount > 0 ||
        new Prisma.Decimal(line.cashCollected).gt(0) ||
        new Prisma.Decimal(line.cashDropped).gt(0) ||
        new Prisma.Decimal(line.undroppedCash).gt(0) ||
        new Prisma.Decimal(line.verifiedTransferAmount).gt(0);
      if (!hasActivity) continue;
      waiters.push(line);
      undroppedWaiterCash = undroppedWaiterCash.plus(line.undroppedCash);
    }
    waiters.sort(
      (a, b) =>
        Number(b.undroppedCash) - Number(a.undroppedCash) ||
        Number(b.cashCollected) - Number(a.cashCollected),
    );

    const stationsOut: DailyCloseStationLineDto[] = stations.map((station) => {
      const items = dayItems.filter(
        (item) => item.currentPreparationStationId === station.id,
      );
      return {
        stationId: station.id,
        stationName: station.name,
        itemsHandledCount: items.filter((item) =>
          ['READY', 'SERVED', 'COMPLETED'].includes(item.state),
        ).length,
        delayedItemCount: items.filter((item) => item.state === 'DELAYED')
          .length,
        cannotPrepareCount: items.filter(
          (item) => item.state === 'CANNOT_PREPARE',
        ).length,
      };
    });

    const blockers: DailyCloseBlockerDto[] = [];
    const report = await reconcile(
      db,
      [branchId],
      businessDate,
      businessDate,
      1,
      false,
    );
    for (const issue of report.issues)
      blockers.push({
        code: 'FINANCIAL_' + issue.code,
        entityId: issue.billId ?? issue.itemId ?? issue.paymentId,
        message: [
          issue.bill ?? issue.itemId ?? issue.paymentId,
          issue.code.replaceAll('_', ' '),
          'expected ' +
            issue.expected +
            ' ETB, recorded ' +
            issue.actual +
            ' ETB',
        ].join(' · '),
      });
    if (report.issueCount > report.issues.length)
      blockers.push({
        code: 'FINANCIAL_MORE',
        message: report.issueCount + ' discrepancies. See financial audit.',
      });

    for (const session of openSessions) {
      if (session.status === 'CLOSED') continue;
      if (session.sessionKind === 'CALL_PICKUP') continue;
      if (session.sessionKind === 'COUNTER') continue;
      blockers.push({
        code: 'OPEN_TABLE_SESSION',
        message: `${session.table.displayName} is still ${session.status}.`,
        entityId: session.id,
        expectedVersion: session.version,
      });
    }

    for (const session of leftoverOpenSessions) {
      if (session.status === 'CLOSED') continue;
      if (session.sessionKind === 'CALL_PICKUP') continue;
      if (session.sessionKind === 'COUNTER') continue;
      blockers.push({
        code: 'OPEN_TABLE_SESSION',
        message: `${session.table.displayName} is still open from ${ymd(session.businessDate)}. Close it before lock.`,
        entityId: session.id,
        expectedVersion: session.version,
      });
    }

    for (const session of openRoomSessions) {
      if (session.status === 'CLOSED') continue;
      blockers.push({
        code: 'OPEN_ROOM_SESSION',
        message: `Room ${session.hotelRoom.roomNumber} is still ${session.status}.`,
        entityId: session.id,
        expectedVersion: session.version,
      });
    }

    for (const session of leftoverOpenRoomSessions) {
      if (session.status === 'CLOSED') continue;
      blockers.push({
        code: 'OPEN_ROOM_SESSION',
        message: `Room ${session.hotelRoom.roomNumber} is still open from ${ymd(session.businessDate)}. Close it before lock.`,
        entityId: session.id,
        expectedVersion: session.version,
      });
    }

    for (const item of openKitchenTickets) {
      const seat =
        item.tableSession?.table.displayName ??
        (item.roomSession
          ? `Room ${item.roomSession.hotelRoom.roomNumber}`
          : 'Unknown seat');
      blockers.push({
        code: 'OPEN_KITCHEN_TICKET',
        message: `${item.quantity}× ${item.itemNameSnapshot} on ${seat} is still ${item.state}.`,
        entityId: item.id,
        expectedVersion: item.version,
      });
    }

    for (const payment of dayPayments) {
      if (
        payment.method === 'TRANSFER' &&
        ['VERIFICATION_PENDING', 'PENDING', 'SUBMITTED'].includes(
          payment.status,
        )
      ) {
        const tableName =
          payment.bill.tableSession?.table.displayName ??
          (payment.bill.roomSession
            ? `Room ${payment.bill.roomSession.hotelRoom.roomNumber}`
            : 'a table');
        blockers.push({
          code: 'PENDING_TRANSFER',
          message: `${tableName} has a pending transfer of ${money(payment.amount)}.`,
          entityId: payment.id,
        });
      }
    }

    for (const drop of openDrops) {
      blockers.push({
        code:
          drop.status === 'DISPUTED' ? 'DISPUTED_CASH_DROP' : 'OPEN_CASH_DROP',
        message: `${drop.waiter.employeeDisplayName} has a ${drop.status.toLowerCase()} cash drop.`,
        entityId: drop.id,
      });
    }

    const flaggedReconIds = new Set<string>();
    for (const session of cashierSessions) {
      if (!session.reconciliation) {
        const expected =
          expectedBySessionId.get(session.id) ?? new Prisma.Decimal(0);
        if (session.status === 'CLOSED' && expected.lte(0)) {
          continue;
        }
        blockers.push({
          code: 'CASHIER_RECONCILIATION_MISSING',
          message: `${session.cashier.employeeDisplayName} has not submitted reconciliation.`,
          entityId: session.id,
        });
      } else if (session.reconciliation.status === 'FLAGGED') {
        flaggedReconIds.add(session.reconciliation.id);
        blockers.push({
          code: 'CASHIER_RECONCILIATION_FLAGGED',
          message: `${session.cashier.employeeDisplayName} reconciliation is flagged.`,
          entityId: session.reconciliation.id,
        });
      }
    }

    // Catch orphan FLAGGED rows once (avoid duplicate generic "A cashier…" blocker).
    for (const recon of reconciliations) {
      if (recon.status !== 'FLAGGED' || flaggedReconIds.has(recon.id)) continue;
      blockers.push({
        code: 'CASHIER_RECONCILIATION_FLAGGED',
        message: 'Cashier reconciliation is flagged.',
        entityId: recon.id,
      });
    }

    for (const waiter of waiters) {
      if (new Prisma.Decimal(waiter.undroppedCash).gt(0)) {
        blockers.push({
          code: 'UNDROPPED_WAITER_CASH',
          message: `${waiter.waiterName} still holds ${waiter.undroppedCash} ETB.`,
          entityId: waiter.shiftSessionId,
        });
      }
    }

    const raw = {
      grossOrderValue,
      cancelledValue,
      netBilledSales,
      cashSales,
      verifiedTransferSales,
      pendingTransferAmount,
      suspiciousTransferAmount,
      cashierExpectedCash,
      cashierCountedCash,
      cashierVariance,
      undroppedWaiterCash,
      kitchenTicketValue,
    };

    return {
      summary: {
        grossOrderValue: money(grossOrderValue),
        cancelledValue: money(cancelledValue),
        netBilledSales: money(netBilledSales),
        cashSales: money(cashSales),
        verifiedTransferSales: money(verifiedTransferSales),
        pendingTransferAmount: money(pendingTransferAmount),
        suspiciousTransferAmount: money(suspiciousTransferAmount),
        cashierExpectedCash: money(cashierExpectedCash),
        cashierCountedCash: money(cashierCountedCash),
        cashierVariance: money(cashierVariance),
        undroppedWaiterCash: money(undroppedWaiterCash),
        kitchenTicketValue: money(kitchenTicketValue),
      },
      waiters,
      stations: stationsOut,
      blockers,
      tableCount: await db.tableSession.count({
        where: {
          branchId,
          businessDate,
          sessionKind: { notIn: ['CALL_PICKUP', 'COUNTER'] },
        },
      }),
      orderCount: await db.order.count({
        where: {
          branchId,
          businessDate,
        },
      }),
      itemCount: dayItems.length,
      managerOverrideCount: 0,
      raw,
    };
  }

  private async sessionExpected(
    session: {
      id: string;
      shiftSessionId: string;
      openingFloatAmount: Prisma.Decimal;
    },
    db: Prisma.TransactionClient,
  ) {
    const [entries, directCashPayments] = await Promise.all([
      db.cashLedgerEntry.findMany({
        where: {
          cashierFinancialSessionId: session.id,
          holderType: 'CASHIER_SESSION',
        },
      }),
      db.payment.findMany({
        where: {
          collectorShiftSessionId: session.shiftSessionId,
          method: 'CASH',
          status: 'SETTLED',
        },
        select: { amount: true },
      }),
    ]);
    let drops = new Prisma.Decimal(0);
    let other = new Prisma.Decimal(0);
    for (const entry of entries) {
      if (entry.entryType === 'CASH_DROP_IN') {
        drops = drops.plus(entry.amountDelta);
      } else if (entry.entryType !== 'OPENING_FLOAT') {
        other = other.plus(entry.amountDelta);
      }
    }
    const directCash = directCashPayments.reduce(
      (sum, p) => sum.plus(p.amount),
      new Prisma.Decimal(0),
    );
    if (drops.equals(0)) {
      const received = await db.cashDrop.findMany({
        where: {
          cashierFinancialSessionId: session.id,
          status: { in: ['RECEIVED', 'RESOLVED'] },
        },
      });
      drops = received.reduce(
        (sum, drop) =>
          sum.plus(
            drop.resolutionAmount ?? drop.countedAmount ?? drop.declaredAmount,
          ),
        new Prisma.Decimal(0),
      );
    }
    return new Prisma.Decimal(session.openingFloatAmount)
      .plus(drops)
      .plus(directCash)
      .plus(other);
  }

  private async waiterLineForShift(
    branchId: string,
    shiftSessionId: string,
    waiterMembershipId: string,
    waiterName: string,
    businessDate: Date,
    db: Prisma.TransactionClient,
  ): Promise<DailyCloseWaiterLineDto> {
    const [orders, payments, drops, tables] = await Promise.all([
      db.order.findMany({
        where: {
          waiterShiftSessionId: shiftSessionId,
          businessDate,
        },
        include: { items: { include: { modifiers: true } } },
      }),
      db.payment.findMany({
        where: {
          branchId,
          collectorShiftSessionId: shiftSessionId,
          businessDate,
        },
      }),
      db.cashDrop.findMany({
        where: {
          waiterShiftSessionId: shiftSessionId,
          businessDate,
        },
      }),
      db.tableSession.findMany({
        where: { primaryWaiterShiftSessionId: shiftSessionId, businessDate },
      }),
    ]);

    let netAttributedSales = new Prisma.Decimal(0);
    for (const order of orders) {
      for (const item of order.items) {
        if (
          item.cancelledAt ||
          ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(item.state)
        )
          continue;
        netAttributedSales = netAttributedSales.plus(
          item.modifiers
            .reduce(
              (v, m) => v.plus(m.priceDeltaSnapshot),
              item.unitPriceSnapshot,
            )
            .mul(item.quantity),
        );
      }
    }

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
    const pending = drops
      .filter((d) => d.status === 'INITIATED' || d.status === 'DISPUTED')
      .reduce((sum, d) => sum.plus(d.declaredAmount), new Prisma.Decimal(0));
    const undroppedCash = Prisma.Decimal.max(
      cashCollected.minus(cashDropped).minus(pending),
      0,
    );

    return {
      waiterMembershipId,
      waiterName,
      shiftSessionId,
      ordersCreatedCount: orders.length,
      tablesServedCount: tables.length,
      netAttributedSales: money(netAttributedSales),
      cashCollected: money(cashCollected),
      cashDropped: money(cashDropped),
      undroppedCash: money(undroppedCash),
      verifiedTransferAmount: money(verifiedTransferAmount),
    };
  }

  private totalsData(snapshot: Snapshot) {
    return {
      grossOrderValue: snapshot.raw.grossOrderValue,
      cancelledValue: snapshot.raw.cancelledValue,
      netBilledSales: snapshot.raw.netBilledSales,
      cashSales: snapshot.raw.cashSales,
      verifiedTransferSales: snapshot.raw.verifiedTransferSales,
      pendingTransferAmount: snapshot.raw.pendingTransferAmount,
      suspiciousTransferAmount: snapshot.raw.suspiciousTransferAmount,
      cashierExpectedCash: snapshot.raw.cashierExpectedCash,
      cashierCountedCash: snapshot.raw.cashierCountedCash,
      cashierVariance: snapshot.raw.cashierVariance,
      undroppedWaiterCash: snapshot.raw.undroppedWaiterCash,
    };
  }

  private async replaceLines(
    tx: Prisma.TransactionClient,
    context: AuthContextDto,
    dailyCloseId: string,
    snapshot: Snapshot,
  ) {
    await tx.dailyCloseWaiterLine.deleteMany({ where: { dailyCloseId } });
    await tx.dailyCloseStationLine.deleteMany({ where: { dailyCloseId } });

    for (const waiter of snapshot.waiters) {
      await tx.dailyCloseWaiterLine.create({
        data: {
          tenantId: context.tenantId!,
          dailyCloseId,
          waiterMembershipId: waiter.waiterMembershipId,
          shiftSessionId: waiter.shiftSessionId,
          ordersCreatedCount: waiter.ordersCreatedCount,
          tablesServedCount: waiter.tablesServedCount,
          grossAttributedSales: waiter.netAttributedSales,
          cancelledAttributedValue: 0,
          netAttributedSales: waiter.netAttributedSales,
          cashCollected: waiter.cashCollected,
          cashDropped: waiter.cashDropped,
          undroppedCash: waiter.undroppedCash,
          verifiedTransferAmount: waiter.verifiedTransferAmount,
          rejectedOrSuspiciousTransferCount: 0,
          paymentExceptionCount: 0,
        },
      });
    }

    for (const station of snapshot.stations) {
      await tx.dailyCloseStationLine.create({
        data: {
          tenantId: context.tenantId!,
          dailyCloseId,
          stationId: station.stationId,
          stationNameSnapshot: station.stationName,
          itemsHandledCount: station.itemsHandledCount,
          delayedItemCount: station.delayedItemCount,
          cannotPrepareCount: station.cannotPrepareCount,
        },
      });
    }
  }

  private async toDtoFromId(
    db: Prisma.TransactionClient | PrismaService,
    id: string,
  ): Promise<DailyCloseDto> {
    const row = await db.operationalDailyClose.findUnique({
      where: { id },
      include: {
        waiterLines: { include: { waiter: true } },
        stationLines: true,
      },
    });
    if (!row) throw new NotFoundException('Daily close not found.');
    return this.mapClose(row);
  }

  private mapClose(row: {
    id: string;
    businessDate: Date;
    status: string;
    currencyCode: string;
    grossOrderValue: Prisma.Decimal;
    cancelledValue: Prisma.Decimal;
    netBilledSales: Prisma.Decimal;
    cashSales: Prisma.Decimal;
    verifiedTransferSales: Prisma.Decimal;
    pendingTransferAmount: Prisma.Decimal;
    suspiciousTransferAmount: Prisma.Decimal;
    cashierExpectedCash: Prisma.Decimal;
    cashierCountedCash: Prisma.Decimal;
    cashierVariance: Prisma.Decimal;
    undroppedWaiterCash: Prisma.Decimal;
    blockingIssuesJson: Prisma.JsonValue | null;
    approvedAt: Date | null;
    lockedAt: Date | null;
    version: number;
    waiterLines: Array<{
      waiterMembershipId: string;
      shiftSessionId: string;
      ordersCreatedCount: number;
      tablesServedCount: number;
      netAttributedSales: Prisma.Decimal;
      cashCollected: Prisma.Decimal;
      cashDropped: Prisma.Decimal;
      undroppedCash: Prisma.Decimal;
      verifiedTransferAmount: Prisma.Decimal;
      waiter: { employeeDisplayName: string };
    }>;
    stationLines: Array<{
      stationId: string;
      stationNameSnapshot: string;
      itemsHandledCount: number;
      delayedItemCount: number;
      cannotPrepareCount: number;
    }>;
  }): DailyCloseDto {
    const saved = row.blockingIssuesJson;
    const details =
      saved && typeof saved === 'object' && !Array.isArray(saved)
        ? saved
        : null;
    const blockers = parseBlockers(details?.issues ?? saved);
    return {
      dailyCloseId: row.id,
      businessDate: ymd(row.businessDate),
      status: row.status,
      currencyCode: row.currencyCode,
      summary: {
        grossOrderValue: money(row.grossOrderValue),
        cancelledValue: money(row.cancelledValue),
        netBilledSales: money(row.netBilledSales),
        cashSales: money(row.cashSales),
        verifiedTransferSales: money(row.verifiedTransferSales),
        pendingTransferAmount: money(row.pendingTransferAmount),
        suspiciousTransferAmount: money(row.suspiciousTransferAmount),
        cashierExpectedCash: money(row.cashierExpectedCash),
        cashierCountedCash: money(row.cashierCountedCash),
        cashierVariance: money(row.cashierVariance),
        undroppedWaiterCash: money(row.undroppedWaiterCash),
        kitchenTicketValue:
          typeof details?.kitchenTicketValue === 'string'
            ? details.kitchenTicketValue
            : money(row.grossOrderValue.minus(row.cancelledValue)),
      },
      waiters: row.waiterLines.map((line) => ({
        waiterMembershipId: line.waiterMembershipId,
        waiterName: line.waiter.employeeDisplayName,
        shiftSessionId: line.shiftSessionId,
        ordersCreatedCount: line.ordersCreatedCount,
        tablesServedCount: line.tablesServedCount,
        netAttributedSales: money(line.netAttributedSales),
        cashCollected: money(line.cashCollected),
        cashDropped: money(line.cashDropped),
        undroppedCash: money(line.undroppedCash),
        verifiedTransferAmount: money(line.verifiedTransferAmount),
      })),
      stations: row.stationLines.map((line) => ({
        stationId: line.stationId,
        stationName: line.stationNameSnapshot,
        itemsHandledCount: line.itemsHandledCount,
        delayedItemCount: line.delayedItemCount,
        cannotPrepareCount: line.cannotPrepareCount,
      })),
      readiness: {
        ready: hardBlockers(blockers).length === 0,
        blockers,
      },
      approvedAt: row.approvedAt,
      lockedAt: row.lockedAt,
      version: row.version,
    };
  }

  /**
   * Cancels leftover station tickets on day lock so they leave the live queue.
   * History is kept (CANCELLED + reason); inventory decrements are reversed.
   */
  private async abandonOpenKitchenTickets(
    context: AuthContextDto,
    tx: Prisma.TransactionClient,
    businessDate: Date,
  ): Promise<number> {
    if (!context.branchId || !context.staffMembershipId) return 0;

    const openItems = await tx.orderItem.findMany({
      where: {
        branchId: context.branchId,
        businessDate,
        cancelledAt: null,
        state: { in: [...OPEN_KITCHEN_STATES] },
      },
      select: {
        id: true,
        tenantId: true,
        branchId: true,
        tableSessionId: true,
        tableSession: { select: { bill: { select: { id: true } } } },
        roomSession: { select: { bill: { select: { id: true } } } },
        outsideOrder: { select: { bills: { select: { id: true }, take: 1 } } },
      },
    });
    if (openItems.length === 0) return 0;

    const now = new Date();
    const touchedSessions = new Set<string>();

    for (const item of openItems) {
      const isBilled = Boolean(
        item.tableSession?.bill ||
        item.roomSession?.bill ||
        (item.outsideOrder?.bills?.length ?? 0) > 0,
      );
      if (isBilled) {
        await tx.orderItem.update({
          where: { id: item.id },
          data: {
            state: 'SERVED',
            servedAt: now,
            version: { increment: 1 },
          },
        });
        continue;
      }

      await tx.orderItem.update({
        where: { id: item.id },
        data: {
          state: 'CANCELLED',
          cancelledAt: now,
          cancelledByMembershipId: context.staffMembershipId!,
          cancellationReason: DAY_CLOSE_ABANDON_REASON,
          version: { increment: 1 },
        },
      });
      await this.inventory.reverseForOrderItem(
        tx,
        {
          id: item.id,
          tenantId: item.tenantId,
          branchId: item.branchId,
        },
        context.staffMembershipId,
      );
      if (item.tableSessionId) {
        touchedSessions.add(item.tableSessionId);
      }
    }

    for (const tableSessionId of touchedSessions) {
      const remaining = await tx.orderItem.count({
        where: {
          tableSessionId,
          cancelledAt: null,
          state: { not: 'CANCELLED' },
        },
      });
      if (remaining === 0) {
        await tx.tableSession.updateMany({
          where: {
            id: tableSessionId,
            status: 'ACTIVE_ORDER',
          },
          data: { status: 'OPEN', version: { increment: 1 } },
        });
      }
    }
    return openItems.length;
  }

  /**
   * Blocks new orders, payments, and cash drops once the business day is locked.
   */
  async assertBusinessDayNotLocked(
    branchId: string,
    businessDate: Date,
  ): Promise<void> {
    const close = await this.prisma.operationalDailyClose.findUnique({
      where: {
        branchId_businessDate: {
          branchId,
          businessDate,
        },
      },
      select: { status: true },
    });
    if (close?.status === 'LOCKED') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BUSINESS_DAY_LOCKED',
        errors: { businessDate: 'BUSINESS_DAY_LOCKED' },
      });
    }
  }

  private async requireClose(context: AuthContextDto, dailyCloseId: string) {
    const close = await this.prisma.operationalDailyClose.findFirst({
      where: { id: dailyCloseId, branchId: context.branchId! },
    });
    if (!close) throw new NotFoundException('Daily close not found.');
    return close;
  }

  private parseBusinessDate(raw: string): Date {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { businessDate: 'invalid' },
      });
    }
    const date = new Date(`${raw}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { businessDate: 'invalid' },
      });
    }
    return date;
  }

  private async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId || !context.staffMembershipId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  private async requirePrepare(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'prepare',
      'DailyClose',
      'Daily close is for managers/cashiers.',
    );
    return context;
  }

  private async requireApprove(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'approve',
      'DailyClose',
      'Approve daily close is for managers.',
    );
    return context;
  }

  private async requireLock(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'lock',
      'DailyClose',
      'Lock daily close is for managers.',
    );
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

  private requestHash(body: unknown): string {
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
    response: unknown,
    resourceId: string,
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
        resourceType: 'operational_daily_close',
        resourceId,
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
}

function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

function ymd(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function parseBlockers(json: Prisma.JsonValue | null): DailyCloseBlockerDto[] {
  if (!json || !Array.isArray(json)) return [];
  return json.map((item) => {
    const row = item as Record<string, unknown>;
    const versionRaw = row.expectedVersion;
    return {
      code: String(row.code ?? 'UNKNOWN'),
      message: String(
        row.message ?? row.tableName ?? row.code ?? 'Blocking issue',
      ),
      entityId:
        (row.entityId as string) ??
        (row.tableId as string) ??
        (row.cashierSessionId as string) ??
        null,
      expectedVersion:
        typeof versionRaw === 'number'
          ? versionRaw
          : versionRaw != null
            ? Number(versionRaw)
            : null,
    };
  });
}
