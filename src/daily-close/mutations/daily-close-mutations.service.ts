import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { InventoryService } from '../../inventory/inventory.service';
import { lockBranch } from '../../billing/financial-guard';
import {
  CreateDailyCloseDto,
  VersionedDailyCloseDto,
} from '../dto/daily-close.dto';
import {
  DailyCloseLockResponseDto,
  DailyCloseResponseDto,
} from '../dto/daily-close-response.dto';
import { DailyCloseAccessService } from '../access/daily-close-access.service';
import { DailyCloseReadsService } from '../reads/daily-close-reads.service';
import { DailyCloseSnapshotService } from '../snapshot/daily-close-snapshot.service';
import { DailyCloseIdempotencyService } from '../shared/daily-close-idempotency.service';
import {
  CREATE_COMMAND,
  DAY_CLOSE_ABANDON_REASON,
  LOCK_COMMAND,
  OPEN_KITCHEN_STATES,
  hardBlockers,
} from '../shared/daily-close-constants';
import { ymd } from '../shared/daily-close-format';

@Injectable()
export class DailyCloseMutationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly access: DailyCloseAccessService,
    private readonly idempotency: DailyCloseIdempotencyService,
    private readonly snapshot: DailyCloseSnapshotService,
    private readonly reads: DailyCloseReadsService,
  ) {}

  async create(
    userId: string,
    dto: CreateDailyCloseDto,
    idempotencyKey?: string,
  ): Promise<DailyCloseResponseDto> {
    const context = await this.access.requirePrepare(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existingIdempotent = await this.idempotency.findIdempotent(
      context,
      CREATE_COMMAND,
      key,
      dto,
    );
    if (existingIdempotent) {
      return existingIdempotent as unknown as DailyCloseResponseDto;
    }

    const businessDate = this.access.parseBusinessDate(dto.businessDate);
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

    const snapshot = await this.snapshot.buildSnapshot(context.branchId!, businessDate);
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
          ...this.snapshot.totalsData(snapshot),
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
      await this.snapshot.replaceLines(tx, context, close.id, snapshot);
      const dtoOut = await this.reads.toDtoFromId(tx, close.id);
      const wrapped = { data: dtoOut };
      await this.idempotency.storeIdempotent(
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
    const context = await this.access.requirePrepare(userId);
    const close = await this.access.requireClose(context, dailyCloseId);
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

    const snapshot = await this.snapshot.buildSnapshot(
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
          ...this.snapshot.totalsData(snapshot),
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
      await this.snapshot.replaceLines(tx, context, close.id, snapshot);
    });

    return { data: await this.reads.toDtoFromId(this.prisma, close.id) };
  }

  async approve(
    userId: string,
    dailyCloseId: string,
    dto: VersionedDailyCloseDto,
  ): Promise<DailyCloseResponseDto> {
    const context = await this.access.requireApprove(userId);
    const close = await this.access.requireClose(context, dailyCloseId);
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

    return { data: await this.reads.toDtoFromId(this.prisma, close.id) };
  }

  async lock(
    userId: string,
    dailyCloseId: string,
    dto: VersionedDailyCloseDto,
    idempotencyKey?: string,
  ): Promise<DailyCloseLockResponseDto> {
    const context = await this.access.requireLock(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existingIdempotent = await this.idempotency.findIdempotent(
      context,
      LOCK_COMMAND,
      key,
      { dailyCloseId, ...dto },
    );
    if (existingIdempotent) {
      return existingIdempotent as unknown as DailyCloseLockResponseDto;
    }

    const close = await this.access.requireClose(context, dailyCloseId);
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
        const snapshot = await this.snapshot.buildSnapshot(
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
            ...this.snapshot.totalsData(snapshot),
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
        await this.snapshot.replaceLines(tx, context, close.id, snapshot);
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
        await this.idempotency.storeIdempotent(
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
}
