import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { businessYmd } from '../../common/business-date';
import { auditRange } from '../../billing/reconciliation';
import {
  DailyCloseDto,
  DailyCloseListResponseDto,
  DailyClosePreviewResponseDto,
  DailyCloseResponseDto,
} from '../dto/daily-close-response.dto';
import { DailyCloseAccessService } from '../access/daily-close-access.service';
import { DailyCloseSnapshotService } from '../snapshot/daily-close-snapshot.service';
import { hardBlockers } from '../shared/daily-close-constants';
import { money, parseBlockers, ymd } from '../shared/daily-close-format';

@Injectable()
export class DailyCloseReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: DailyCloseAccessService,
    private readonly snapshot: DailyCloseSnapshotService,
  ) {}

  async financialAudit(
    userId: string,
    from: string,
    to: string,
    page?: string,
  ) {
    const context = await this.access.requirePrepare(userId);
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
    const context = await this.access.requirePrepare(userId);
    const businessDate = this.access.parseBusinessDate(
      businessDateRaw ?? businessYmd(),
    );
    const snapshot = await this.snapshot.buildSnapshot(context.branchId!, businessDate);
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

  async list(
    userId: string,
    query: { from?: string; to?: string; status?: string },
  ): Promise<DailyCloseListResponseDto> {
    const context = await this.access.requirePrepare(userId);
    const where: Prisma.OperationalDailyCloseWhereInput = {
      branchId: context.branchId!,
    };
    if (query.from || query.to) {
      where.businessDate = {};
      if (query.from)
        where.businessDate.gte = this.access.parseBusinessDate(query.from);
      if (query.to) where.businessDate.lte = this.access.parseBusinessDate(query.to);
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
    const context = await this.access.requirePrepare(userId);
    await this.access.requireClose(context, dailyCloseId);
    return { data: await this.toDtoFromId(this.prisma, dailyCloseId) };
  }

  async toDtoFromId(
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
}
