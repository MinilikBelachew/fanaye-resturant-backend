import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import {
  businessDateUtc,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../common/business-date';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import {
  ActNowInsightDto,
  LatePrepItemDetailDto,
  ReadyTooLongItemDetailDto,
  PendingActionItemDetailDto,
  StaffOfflineItemDetailDto,
  LowStockItemDetailDto,
  UnpaidBillItemDetailDto,
  StationBacklogItemDetailDto,
  HourlySalesPointDto,
  ManagerDashboardDataDto,
  ManagerDashboardResponseDto,
  ManagerKpiDto,
  OrderVolumePointDto,
  PaymentChannelBreakdownItemDto,
  PaymentMixPointDto,
  PrepDurationBucketDto,
  RevenueVsCollectionsPointDto,
  StationPrepPointDto,
  StationThroughputPointDto,
  TopSellingDishDto,
  WaiterPerformancePointDto,
  WeeklyCashMovementPointDto,
  BranchRevenueResponseDto,
} from './dto/manager-dashboard-response.dto';

/** READY tickets older than this count as "sitting too long". */
const READY_STALE_MS = 5 * 60 * 1000;
/** Floor for late-prep threshold when avg prep is missing/very low. */
// const LATE_PREP_FLOOR_MIN = 8;

export type BranchRevenuePeriod = 'month' | 'quarter' | 'year';

/** Local calendar day — matches floor/shifts businessDate storage. */
function startOfLocalDay(
  date = new Date(),
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  return businessDateUtc(date, timeZone);
}

function localYmd(date: Date, timeZone = DEFAULT_BRANCH_TIMEZONE): string {
  if (date instanceof Date && !isNaN(date.getTime())) {
    return date.toISOString().slice(0, 10);
  }
  return calendarYmd(new Date(), timeZone);
}

function parseBusinessDate(
  raw?: string,
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  if (!raw) return businessDateUtc(new Date(), timeZone);
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(trimmed);
  if (!match) return businessDateUtc(new Date(), timeZone);
  const y = match[1];
  const m = match[2].padStart(2, '0');
  const d = match[3].padStart(2, '0');
  return new Date(`${y}-${m}-${d}T00:00:00.000Z`);
}

function formatK(val: number): string {
  if (val >= 1_000_000) {
    return `ETB ${(val / 1_000_000).toFixed(1)}M`;
  }
  if (val >= 1_000) {
    return `ETB ${(val / 1_000).toFixed(1)}k`;
  }
  return `ETB ${Math.round(val).toLocaleString()}`;
}

function pctDelta(current: number, previous: number): string {
  if (previous <= 0) {
    return current > 0 ? '+100%' : '0%';
  }
  const diff = ((current - previous) / previous) * 100;
  return `${diff >= 0 ? '+' : ''}${diff.toFixed(0)}%`;
}

function prepSeconds(item: {
  readyAt: Date | null;
  preparationStartedAt: Date | null;
  queuedAt: Date | null;
}): number | null {
  if (item.readyAt && item.preparationStartedAt) {
    const sec = Math.round(
      (item.readyAt.getTime() - item.preparationStartedAt.getTime()) / 1000,
    );
    return sec > 0 && sec < 7200 ? sec : null;
  }
  if (item.readyAt && item.queuedAt) {
    const sec = Math.round(
      (item.readyAt.getTime() - item.queuedAt.getTime()) / 1000,
    );
    return sec > 0 && sec < 7200 ? sec : null;
  }
  return null;
}

function avgMinutes(seconds: number[]): number {
  if (seconds.length === 0) return 0;
  return Number(
    (seconds.reduce((a, b) => a + b, 0) / seconds.length / 60).toFixed(1),
  );
}

const SETTLED_STATUSES = new Set(['SETTLED', 'VERIFIED']);
const VOID_STATUSES = new Set(['CANCELLED', 'FAILED', 'VOID']);

/** Cash: any non-void recorded payment. Digital: SETTLED/VERIFIED only. */
function countsAsCollection(p: { method: string; status: string }): boolean {
  if (VOID_STATUSES.has(p.status)) return false;
  if (p.method === 'CASH') return true;
  return SETTLED_STATUSES.has(p.status);
}

function hourInTimezone(date: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      hour12: false,
    }).formatToParts(date);
    const raw = parts.find((part) => part.type === 'hour')?.value ?? '0';
    const n = Number(raw);
    return Number.isFinite(n) ? (n === 24 ? 0 : n) : date.getHours();
  } catch {
    return date.getHours();
  }
}

export type DashboardPeriod =
  | 'today'
  | 'week'
  | 'month'
  | 'quarter'
  | 'year'
  | 'custom';

function addLocalDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

function resolveDashboardRange(
  periodRaw?: string,
  fromRaw?: string,
  toRaw?: string,
  businessDateRaw?: string,
): {
  period: DashboardPeriod;
  rangeStart: Date;
  rangeEnd: Date;
  periodLabel: string;
  isSingleDay: boolean;
} {
  const today = businessDateUtc();
  const anchor = businessDateRaw ? parseBusinessDate(businessDateRaw) : today;
  const period = (periodRaw || 'today').toLowerCase() as DashboardPeriod;

  if (period === 'custom' && fromRaw && toRaw) {
    const from = parseBusinessDate(fromRaw);
    const to = parseBusinessDate(toRaw);
    const rangeStart = from <= to ? from : to;
    const rangeEnd = from <= to ? to : from;
    return {
      period: 'custom',
      rangeStart,
      rangeEnd,
      periodLabel: `${localYmd(rangeStart)} → ${localYmd(rangeEnd)}`,
      isSingleDay: localYmd(rangeStart) === localYmd(rangeEnd),
    };
  }

  if (period === 'week') {
    const rangeEnd = anchor;
    const rangeStart = addLocalDays(rangeEnd, -6);
    return {
      period: 'week',
      rangeStart,
      rangeEnd,
      periodLabel: 'Last 7 days',
      isSingleDay: false,
    };
  }

  if (period === 'month') {
    // Rolling last 30 days ending today (includes current week).
    const rangeEnd = anchor;
    const rangeStart = addLocalDays(rangeEnd, -29);
    return {
      period: 'month',
      rangeStart,
      rangeEnd,
      periodLabel: 'Last 30 days',
      isSingleDay: false,
    };
  }

  if (period === 'quarter') {
    // Rolling last 90 days ending today.
    const rangeEnd = anchor;
    const rangeStart = addLocalDays(rangeEnd, -89);
    return {
      period: 'quarter',
      rangeStart,
      rangeEnd,
      periodLabel: 'Last 90 days',
      isSingleDay: false,
    };
  }

  if (period === 'year') {
    // Rolling last 12 months ending today (not prior calendar year).
    const rangeEnd = anchor;
    const rangeStart = addLocalDays(rangeEnd, -364);
    return {
      period: 'year',
      rangeStart,
      rangeEnd,
      periodLabel: 'Last 12 months',
      isSingleDay: false,
    };
  }

  return {
    period: 'today',
    rangeStart: anchor,
    rangeEnd: anchor,
    periodLabel: localYmd(anchor),
    isSingleDay: true,
  };
}

function eachLocalDay(from: Date, to: Date): Date[] {
  const days: Date[] = [];
  const cursor = new Date(from);
  const end = new Date(to);
  while (cursor.getTime() <= end.getTime()) {
    days.push(new Date(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (days.length > 400) break;
  }
  return days;
}

@Injectable()
export class ManagerDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async getDashboard(
    userId: string,
    opts?: {
      businessDate?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
      /** Owner-only: aggregate every active branch in the tenant. */
      scope?: string;
    },
  ): Promise<ManagerDashboardResponseDto> {
    const businessDateRaw = opts?.businessDate;
    const context = await this.identity.getByUserId(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Dashboard',
      'Manager dashboard requires manager access.',
    );
    if (!context.tenantId) {
      throw new ForbiddenException(
        'No restaurant tenant on this account. Dashboard is tenant-scoped.',
      );
    }

    let branchId = context.branchId;
    let branchName = context.branchName ?? 'Main Branch';
    let branchTimezone = 'Africa/Addis_Ababa';

    if (!branchId) {
      const branch = await this.prisma.branch.findFirst({
        where: { tenantId: context.tenantId, status: 'ACTIVE' },
      });
      if (branch) {
        branchId = branch.id;
        branchName = branch.name;
        branchTimezone = branch.timezone || branchTimezone;
      }
    } else {
      const branch = await this.prisma.branch.findUnique({
        where: { id: branchId },
        select: { name: true, timezone: true },
      });
      if (branch) {
        branchName = branch.name;
        branchTimezone = branch.timezone || branchTimezone;
      }
    }

    if (!branchId) {
      throw new NotFoundException(
        'No active branch found for this restaurant.',
      );
    }

    const scopeAll =
      String(opts?.scope || '').toLowerCase() === 'all' &&
      context.roleCode === 'OWNER_ADMIN';

    const tenantBranches = await this.prisma.branch.findMany({
      where: { tenantId: context.tenantId!, status: 'ACTIVE' },
      select: { id: true, name: true, timezone: true },
    });

    const branchIds = scopeAll
      ? tenantBranches.map((b) => b.id)
      : branchId
        ? [branchId]
        : [];

    if (!branchIds.length) {
      throw new NotFoundException(
        'No active branch found for this restaurant.',
      );
    }

    if (scopeAll) {
      branchName = 'All branches';
      branchTimezone =
        tenantBranches[0]?.timezone || branchTimezone || 'Africa/Addis_Ababa';
    }

    const bid = { in: branchIds } as const;

    const { period, rangeStart, rangeEnd, periodLabel, isSingleDay } =
      resolveDashboardRange(
        opts?.period,
        opts?.fromDate,
        opts?.toDate,
        businessDateRaw,
      );

    // Live floor / attention always uses today (open sessions / pending work).
    const liveDate = startOfLocalDay();
    const periodDays = eachLocalDay(rangeStart, rangeEnd);
    const priorStart = addLocalDays(rangeStart, -(periodDays.length || 1));
    const priorEnd = addLocalDays(rangeStart, -1);

    const now = new Date();
    const [
      tables,
      activeSessions,
      periodSessions,
      periodBills,
      periodPayments,
      priorPayments,
      priorBills,
      liveOrderItems,
      periodOrderItems,
      priorOrderItems,
      periodCashDrops,
      periodOrders,
      pendingBillRequestList,
      pendingCashDropList,
      pendingCancellationList,
      pendingOrderChangeList,
      openProductionExceptionList,
      todayBills,
      inventoryIngredients,
      dueShiftAssignments,
      openShiftSessions,
      prepStations,
    ] = await Promise.all([
      this.prisma.diningTable.findMany({
        // Floor tables use AVAILABLE / OCCUPIED / etc. — not ACTIVE.
        where: { branchId: bid, NOT: { status: 'ARCHIVED' } },
        select: { id: true },
      }),
      this.prisma.tableSession.findMany({
        where: {
          branchId: bid,
          status: { not: 'CLOSED' },
        },
        select: { id: true, tableId: true },
      }),
      this.prisma.tableSession.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: rangeStart, lte: rangeEnd },
        },
        select: {
          id: true,
          guestCount: true,
          status: true,
          businessDate: true,
          primaryWaiterMembershipId: true,
        },
      }),
      this.prisma.bill.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: rangeStart, lte: rangeEnd },
        },
        select: {
          totalAmount: true,
          subtotalAmount: true,
          cancelledAmount: true,
          amountPaid: true,
          generatedAt: true,
          businessDate: true,
          tableSessionId: true,
        },
      }),
      this.prisma.payment.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: rangeStart, lte: rangeEnd },
          status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] },
        },
        select: {
          id: true,
          amount: true,
          method: true,
          status: true,
          transferChannel: true,
          bankProvider: true,
          initiatedAt: true,
          collectedAt: true,
          settledAt: true,
          verifiedAt: true,
          businessDate: true,
        },
      }),
      this.prisma.payment.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: priorStart, lte: priorEnd },
          status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] },
        },
        select: {
          amount: true,
          method: true,
          status: true,
        },
      }),
      this.prisma.bill.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: priorStart, lte: priorEnd },
        },
        select: { totalAmount: true, amountPaid: true },
      }),
      this.prisma.orderItem.findMany({
        where: {
          branchId: bid,
          OR: [
            { businessDate: liveDate },
            {
              state: {
                in: ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION', 'READY'],
              },
            },
          ],
        },
        include: {
          currentStation: true,
          tableSession: {
            include: {
              table: true,
              primaryWaiter: true,
            },
          },
          modifiers: true,
        },
      }),
      this.prisma.orderItem.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: rangeStart, lte: rangeEnd },
        },
        include: { currentStation: true },
        take: 5000,
      }),
      this.prisma.orderItem.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: priorStart, lte: priorEnd },
        },
        select: {
          readyAt: true,
          preparationStartedAt: true,
          queuedAt: true,
        },
        take: 5000,
      }),
      this.prisma.cashDrop.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: rangeStart, lte: rangeEnd },
          status: { in: ['CONFIRMED', 'COLLECTED', 'RECEIVED'] },
        },
        select: {
          countedAmount: true,
          declaredAmount: true,
          businessDate: true,
        },
        take: 5000,
      }),
      this.prisma.order.findMany({
        where: {
          branchId: bid,
          businessDate: { gte: rangeStart, lte: rangeEnd },
        },
        select: { id: true, businessDate: true },
      }),
      this.prisma.billRequest.findMany({
        where: { branchId: bid, status: 'PENDING' },
        include: {
          tableSession: {
            include: { table: true, primaryWaiter: true },
          },
        },
        orderBy: { requestedAt: 'asc' },
        take: 10,
      }),
      this.prisma.cashDrop.findMany({
        where: {
          branchId: bid,
          status: { in: ['INITIATED', 'DISPUTED'] },
        },
        include: {
          waiter: true,
        },
        orderBy: { initiatedAt: 'asc' },
        take: 25,
      }),
      this.prisma.cancellationRequest.findMany({
        where: { branchId: bid, status: 'PENDING' },
        include: {
          orderItem: {
            include: {
              tableSession: { include: { table: true } },
            },
          },
          requestedBy: true,
        },
        orderBy: { requestedAt: 'asc' },
        take: 10,
      }),
      this.prisma.orderChangeRequest.findMany({
        where: { branchId: bid, status: 'PENDING' },
        include: {
          orderItem: {
            include: {
              tableSession: { include: { table: true } },
            },
          },
          requestedBy: true,
        },
        orderBy: { requestedAt: 'asc' },
        take: 10,
      }),
      this.prisma.productionException.findMany({
        where: { branchId: bid, status: 'OPEN' },
        include: {
          orderItem: {
            include: {
              tableSession: { include: { table: true } },
            },
          },
          station: true,
        },
        orderBy: { createdAt: 'asc' },
        take: 10,
      }),
      this.prisma.bill.findMany({
        where: {
          branchId: bid,
          businessDate: liveDate,
          status: { notIn: ['CANCELLED', 'VOID'] },
        },
        select: {
          id: true,
          totalAmount: true,
          amountPaid: true,
          createdAt: true,
          tableSession: {
            include: { table: true, primaryWaiter: true },
          },
        },
      }),
      this.prisma.inventoryIngredient.findMany({
        where: { branchId: bid, status: 'ACTIVE' },
        select: {
          id: true,
          name: true,
          unit: true,
          parLevel: true,
          balances: {
            where: { branchId: bid },
            select: { onHandQty: true },
          },
        },
      }),
      this.prisma.shiftAssignment.findMany({
        where: {
          branchId: bid,
          status: { in: ['SCHEDULED', 'ACTIVE'] },
          scheduledStartAt: { lte: now },
          scheduledEndAt: { gte: now },
          membership: {
            status: 'ACTIVE',
            roleAssignments: {
              some: {
                status: 'ACTIVE',
                role: { code: { in: ['WAITER', 'CASHIER'] } },
              },
            },
          },
        },
        select: {
          staffMembershipId: true,
          scheduledStartAt: true,
          scheduledEndAt: true,
          membership: {
            select: {
              employeeDisplayName: true,
              roleAssignments: {
                where: { status: 'ACTIVE' },
                include: { role: true },
              },
            },
          },
        },
      }),
      this.prisma.shiftSession.findMany({
        where: {
          branchId: bid,
          businessDate: liveDate,
          state: 'OPEN',
        },
        select: { staffMembershipId: true },
      }),
      this.prisma.preparationStation.findMany({
        where: { branchId: bid, status: 'ACTIVE' },
        select: { id: true, name: true, sortOrder: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
    ]);

    let periodGross = 0;
    let periodNetRevenue = 0;
    let periodPaidOnBills = 0;
    for (const b of periodBills) {
      periodGross += Number(b.subtotalAmount);
      periodNetRevenue += Number(b.totalAmount);
      periodPaidOnBills += Number(b.amountPaid);
    }

    let cashSales = 0;
    let verifiedTransferSales = 0;
    const channelTotals: Record<string, number> = {
      cash: 0,
    };

    const legacyBankPaymentIds = periodPayments
      .filter(
        (p) =>
          countsAsCollection(p) &&
          p.method !== 'CASH' &&
          !(p as { bankProvider?: string | null }).bankProvider &&
          (p.transferChannel ?? '').toUpperCase() === 'BANK',
      )
      .map((p) => p.id);

    const bankByPaymentId = new Map<string, string>();
    if (legacyBankPaymentIds.length > 0) {
      const bankEvents = await this.prisma.auditEvent.findMany({
        where: {
          branchId: bid,
          entityType: 'PAYMENT',
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityId: { in: legacyBankPaymentIds },
        },
        select: { entityId: true, metadataJson: true },
      });
      for (const ev of bankEvents) {
        const meta = ev.metadataJson as Record<string, unknown> | null;
        const bank = typeof meta?.bank === 'string' ? meta.bank.toLowerCase() : '';
        if (ev.entityId && bank) bankByPaymentId.set(ev.entityId, bank);
      }
    }

    const catalogBanks = await this.prisma.paymentBank.findMany({
      select: { key: true, label: true },
    });
    const bankLabelByKey = new Map(
      catalogBanks.map((b) => [b.key.toLowerCase(), b.label]),
    );

    for (const p of periodPayments) {
      if (!countsAsCollection(p)) continue;
      const amt = Number(p.amount);

      if (p.method === 'CASH') {
        cashSales += amt;
        channelTotals.cash = (channelTotals.cash ?? 0) + amt;
        continue;
      }

      verifiedTransferSales += amt;
      const provider = (
        (p as { bankProvider?: string | null }).bankProvider ||
        bankByPaymentId.get(p.id) ||
        ''
      )
        .toString()
        .trim()
        .toLowerCase();
      let key = provider;
      if (!key) {
        const rawCh = (p.transferChannel ?? '').toUpperCase();
        if (rawCh.includes('TELEBIRR')) key = 'telebirr';
        else if (rawCh === 'CBE' || rawCh === 'COMMERCIAL_BANK') key = 'cbe';
        else key = 'other';
      }
      channelTotals[key] = (channelTotals[key] ?? 0) + amt;
    }

    let orderedTotal = 0;
    for (const item of periodOrderItems) {
      if (item.state !== 'CANCELLED' && !item.cancelledAt) {
        orderedTotal +=
          Number(item.unitPriceSnapshot || 0) * Math.max(1, item.quantity);
      }
    }

    const totalCollections = cashSales + verifiedTransferSales;
    const billedTotal =
      periodNetRevenue > 0
        ? periodNetRevenue
        : periodPaidOnBills > 0
          ? periodPaidOnBills
          : orderedTotal;
    const finalRevenue =
      billedTotal > 0
        ? billedTotal
        : totalCollections > 0
          ? totalCollections
          : orderedTotal;
    const collectionGap = Math.max(0, billedTotal - totalCollections);

    const priorCollections = priorPayments
      .filter((p) => countsAsCollection(p))
      .reduce((acc, p) => acc + Number(p.amount), 0);

    let priorBilled = 0;
    for (const b of priorBills) {
      priorBilled += Number(b.totalAmount);
    }
    if (priorBilled <= 0) {
      priorBilled = priorBills.reduce(
        (acc, b) => acc + Number(b.amountPaid),
        0,
      );
    }

    let collectionsTrend = '0%';
    let collectionsTrendLabel =
      period === 'today' ? 'vs collected yesterday' : 'vs prior period';
    if (priorCollections > 0) {
      collectionsTrend = pctDelta(totalCollections, priorCollections);
    } else if (totalCollections > 0) {
      collectionsTrend = '+100%';
      collectionsTrendLabel =
        period === 'today' ? 'first collections of day' : 'first collections';
    }

    let revTrend = '0%';
    let revTrendLabel =
      period === 'today' ? 'vs billed yesterday' : 'vs prior period billed';
    if (priorBilled > 0) {
      revTrend = pctDelta(billedTotal, priorBilled);
    } else if (billedTotal > 0) {
      revTrend = '+100%';
      revTrendLabel =
        period === 'today' ? 'first sales of day' : 'first sales in period';
    }

    const prepDurationsSec: number[] = [];
    for (const item of periodOrderItems) {
      const sec = prepSeconds(item);
      if (sec != null) prepDurationsSec.push(sec);
    }
    const avgPrepMinutes = avgMinutes(prepDurationsSec);

    const priorPrepSec: number[] = [];
    for (const item of priorOrderItems) {
      const sec = prepSeconds(item);
      if (sec != null) priorPrepSec.push(sec);
    }
    const priorAvgPrep = avgMinutes(priorPrepSec);

    let prepTrend = '0%';
    let prepTrendLabel =
      period === 'today'
        ? 'no tickets completed today'
        : 'no tickets completed in period';
    if (prepDurationsSec.length > 0 && priorAvgPrep > 0) {
      const raw = ((avgPrepMinutes - priorAvgPrep) / priorAvgPrep) * 100;
      prepTrend = `${-raw >= 0 ? '+' : ''}${(-raw).toFixed(0)}%`;
      prepTrendLabel =
        raw <= 0
          ? period === 'today'
            ? 'faster vs yesterday'
            : 'faster vs prior period'
          : period === 'today'
            ? 'slower vs yesterday'
            : 'slower vs prior period';
    } else if (prepDurationsSec.length > 0) {
      prepTrend = 'Live';
      prepTrendLabel = `${prepDurationsSec.length} tickets completed`;
    }

    const totalTablesCount = tables.length;
    const activeTablesCount = activeSessions.length;
    const occupancyPercent =
      totalTablesCount > 0
        ? Math.round((activeTablesCount / totalTablesCount) * 100)
        : 0;

    const tinaMixPercent =
      totalCollections > 0
        ? Number(((verifiedTransferSales / totalCollections) * 100).toFixed(1))
        : 0;

    const priorDigital = priorPayments
      .filter((p) => countsAsCollection(p) && p.method !== 'CASH')
      .reduce((acc, p) => acc + Number(p.amount), 0);
    const priorDigitalShare =
      priorCollections > 0 ? (priorDigital / priorCollections) * 100 : 0;

    let tinaTrend = tinaMixPercent > 0 ? `+${tinaMixPercent}%` : '0%';
    let tinaTrendLabel =
      totalCollections > 0 ? 'digital transfer share' : 'no collections yet';
    if (priorDigitalShare > 0 && totalCollections > 0) {
      tinaTrend = pctDelta(tinaMixPercent, priorDigitalShare);
      tinaTrendLabel =
        period === 'today' ? 'vs yesterday mix' : 'vs prior period mix';
    }

    const stationBacklogCount = liveOrderItems.filter((item) =>
      ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'].includes(item.state),
    ).length;
    const readyItemCount = liveOrderItems.filter(
      (item) => item.state === 'READY',
    ).length;

    const readyTooLongCount = liveOrderItems.filter((item) => {
      if (item.state !== 'READY' || !item.readyAt) return false;
      return now.getTime() - item.readyAt.getTime() >= READY_STALE_MS;
    }).length;
    const overdueOrderItems = liveOrderItems.filter((item) => {
      if (!['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'].includes(item.state)) {
        return false;
      }
      if (item.cancelledAt || item.servedAt) return false;
      const start = item.preparationStartedAt ?? item.queuedAt;
      if (!start) return false;
      const targetMin = item.expectedPrepMinutesSnapshot ?? 15;
      const elapsedMs = now.getTime() - start.getTime();
      return item.delayAlertSentAt !== null || elapsedMs >= targetMin * 60_000;
    });

    const latePrepCount = overdueOrderItems.length;

    const latePrepItems: LatePrepItemDetailDto[] = overdueOrderItems
      .map((item) => {
        const start = item.preparationStartedAt ?? item.queuedAt ?? now;
        const elapsedMs = now.getTime() - start.getTime();
        const elapsedMinutes = Math.floor(elapsedMs / 60_000);
        const targetMinutes = item.expectedPrepMinutesSnapshot ?? 15;
        const overdueMinutes = Math.max(1, elapsedMinutes - targetMinutes);

        let tableDisplayName = 'Counter';
        if (item.tableSession?.sessionKind === 'CALL_PICKUP') {
          const name = item.tableSession.customerName?.trim();
          tableDisplayName = name ? `Call · ${name}` : 'Call pickup';
        } else if (item.tableSession?.table) {
          const num =
            item.tableSession.table.displayNumber ??
            item.tableSession.table.displayName.replace(/^Table\s+/i, '');
          tableDisplayName = `Table ${num}`;
        }

        return {
          orderItemId: item.id,
          itemName: item.itemNameSnapshot,
          quantity: item.quantity,
          tableDisplayName,
          stationName:
            item.stationNameSnapshot || item.currentStation?.name || 'Kitchen',
          waiterName:
            item.tableSession?.primaryWaiter?.employeeDisplayName ?? 'Staff',
          elapsedMinutes,
          targetMinutes,
          overdueMinutes,
          specialInstruction: item.specialInstruction ?? null,
          modifiersSummary:
            item.modifiers.map((m) => m.optionNameSnapshot).join(' · ') || null,
          state: item.state,
          queuedAt: start.toISOString(),
        };
      })
      .sort((a, b) => b.overdueMinutes - a.overdueMinutes);

    const pendingBillRequests = pendingBillRequestList.length;
    const pendingCashDrops = pendingCashDropList.length;
    const pendingCancellations = pendingCancellationList.length;
    const pendingOrderChanges = pendingOrderChangeList.length;
    const openProductionExceptions = openProductionExceptionList.length;

    const readyTooLongItems: ReadyTooLongItemDetailDto[] = liveOrderItems
      .filter((item) => {
        if (item.state !== 'READY' || !item.readyAt) return false;
        return now.getTime() - item.readyAt.getTime() >= READY_STALE_MS;
      })
      .map((item) => {
        const readyMinutes = Math.floor(
          (now.getTime() - item.readyAt!.getTime()) / 60_000,
        );
        let tableDisplayName = 'Counter';
        if (item.tableSession?.sessionKind === 'CALL_PICKUP') {
          const name = item.tableSession.customerName?.trim();
          tableDisplayName = name ? `Call · ${name}` : 'Call pickup';
        } else if (item.tableSession?.table) {
          const num =
            item.tableSession.table.displayNumber ??
            item.tableSession.table.displayName.replace(/^Table\s+/i, '');
          tableDisplayName = `Table ${num}`;
        }
        return {
          orderItemId: item.id,
          itemName: item.itemNameSnapshot,
          quantity: item.quantity,
          tableDisplayName,
          stationName:
            item.stationNameSnapshot || item.currentStation?.name || 'Kitchen',
          waiterName:
            item.tableSession?.primaryWaiter?.employeeDisplayName ?? 'Staff',
          readyMinutes,
          readyAt: item.readyAt!.toISOString(),
        };
      })
      .sort((a, b) => b.readyMinutes - a.readyMinutes);

    const pendingActionItems: PendingActionItemDetailDto[] = [
      ...pendingBillRequestList.map((req) => ({
        id: req.id,
        kind: 'BILL_REQUEST',
        title: 'Bill Request',
        description: `Guest requested bill at ${req.tableSession?.table ? `Table ${req.tableSession.table.displayNumber ?? req.tableSession.table.displayName.replace(/^Table\s+/i, '')}` : 'Counter'}`,
        tableDisplayName: req.tableSession?.table
          ? `Table ${req.tableSession.table.displayNumber ?? req.tableSession.table.displayName.replace(/^Table\s+/i, '')}`
          : 'Counter',
        staffName: req.tableSession?.primaryWaiter?.employeeDisplayName ?? null,
        amountFormatted: null,
        createdAt: req.requestedAt.toISOString(),
      })),
      ...pendingCashDropList.map((drop) => ({
        id: drop.id,
        kind: 'CASH_DROP',
        title: 'Cash Drop Handover',
        description: `Declared ${drop.declaredAmount ? `ETB ${Number(drop.declaredAmount).toLocaleString()}` : 'Cash handover'} waiting verification`,
        tableDisplayName: null,
        staffName: drop.waiter?.employeeDisplayName ?? 'Waiter',
        amountFormatted: drop.declaredAmount
          ? `ETB ${Number(drop.declaredAmount).toLocaleString()}`
          : null,
        createdAt: (drop.initiatedAt ?? now).toISOString(),
      })),
      ...pendingCancellationList.map((c) => ({
        id: c.id,
        kind: 'CANCELLATION',
        title: 'Void Request',
        description: `${c.orderItem?.quantity ?? 1}× ${c.orderItem?.itemNameSnapshot ?? 'Item'} · Reason: ${c.reason || 'Not specified'}`,
        tableDisplayName: c.orderItem?.tableSession?.table
          ? `Table ${c.orderItem.tableSession.table.displayNumber ?? c.orderItem.tableSession.table.displayName.replace(/^Table\s+/i, '')}`
          : 'Table',
        staffName: c.requestedBy?.employeeDisplayName ?? 'Server',
        amountFormatted: c.orderItem?.unitPriceSnapshot
          ? `ETB ${(Number(c.orderItem.unitPriceSnapshot) * (c.orderItem.quantity ?? 1)).toLocaleString()}`
          : null,
        createdAt: c.requestedAt.toISOString(),
      })),
      ...pendingOrderChangeList.map((ch) => ({
        id: ch.id,
        kind: 'ORDER_CHANGE',
        title: 'Order Change',
        description: `Change on ${ch.orderItem?.itemNameSnapshot ?? 'Item'} · ${ch.reason || 'Table update'}`,
        tableDisplayName: ch.orderItem?.tableSession?.table
          ? `Table ${ch.orderItem.tableSession.table.displayNumber ?? ch.orderItem.tableSession.table.displayName.replace(/^Table\s+/i, '')}`
          : 'Table',
        staffName: ch.requestedBy?.employeeDisplayName ?? 'Server',
        amountFormatted: null,
        createdAt: ch.requestedAt.toISOString(),
      })),
      ...openProductionExceptionList.map((ex) => ({
        id: ex.id,
        kind: 'PRODUCTION_EXCEPTION',
        title: 'Cannot Prepare (86)',
        description: `${ex.orderItem?.itemNameSnapshot ?? 'Dish'} cannot be prepared: ${ex.reasonDetail || ex.reasonCode || 'Out of ingredients'}`,
        tableDisplayName: ex.orderItem?.tableSession?.table
          ? `Table ${ex.orderItem.tableSession.table.displayNumber ?? ex.orderItem.tableSession.table.displayName.replace(/^Table\s+/i, '')}`
          : 'Kitchen',
        staffName: ex.station?.name ?? 'Kitchen',
        amountFormatted: null,
        createdAt: ex.createdAt.toISOString(),
      })),
    ].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const stationItemsMap = new Map<
      string,
      {
        queued: number;
        inPrep: number;
        oldestMs: number;
        tickets: Array<{
          orderItemId: string;
          itemName: string;
          quantity: number;
          tableDisplayName: string;
          waiterName: string;
          state: string;
          waitMinutes: number;
        }>;
      }
    >();
    for (const item of liveOrderItems) {
      if (!['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'].includes(item.state))
        continue;
      const stName =
        item.stationNameSnapshot || item.currentStation?.name || 'Kitchen';
      const entry = stationItemsMap.get(stName) ?? {
        queued: 0,
        inPrep: 0,
        oldestMs: 0,
        tickets: [],
      };
      if (item.state === 'IN_PREPARATION') {
        entry.inPrep += item.quantity;
      } else {
        entry.queued += item.quantity;
      }
      const start = item.preparationStartedAt ?? item.queuedAt ?? now;
      const wait = now.getTime() - start.getTime();
      if (wait > entry.oldestMs) entry.oldestMs = wait;

      let tableDisplayName = 'Counter';
      if (item.tableSession?.sessionKind === 'CALL_PICKUP') {
        const name = item.tableSession.customerName?.trim();
        tableDisplayName = name ? `Call · ${name}` : 'Call pickup';
      } else if (item.tableSession?.table) {
        const num =
          item.tableSession.table.displayNumber ??
          item.tableSession.table.displayName.replace(/^Table\s+/i, '');
        tableDisplayName = `Table ${num}`;
      }

      entry.tickets.push({
        orderItemId: item.id,
        itemName: item.itemNameSnapshot,
        quantity: item.quantity,
        tableDisplayName,
        waiterName:
          item.tableSession?.primaryWaiter?.employeeDisplayName ?? 'Staff',
        state: item.state,
        waitMinutes: Math.max(0, Math.floor(wait / 60_000)),
      });
      stationItemsMap.set(stName, entry);
    }
    const stationBacklogItems: StationBacklogItemDetailDto[] = Array.from(
      stationItemsMap.entries(),
    )
      .map(([stationName, val]) => ({
        stationName,
        queuedCount: val.queued,
        inPrepCount: val.inPrep,
        oldestWaitMinutes: Math.floor(val.oldestMs / 60_000),
        tickets: val.tickets
          .sort((a, b) => b.waitMinutes - a.waitMinutes)
          .slice(0, 12),
      }))
      .sort(
        (a, b) =>
          b.queuedCount + b.inPrepCount - (a.queuedCount + a.inPrepCount),
      );

    const clockedInIds = new Set(
      openShiftSessions.map((s) => s.staffMembershipId),
    );
    const staffOfflineItems: StaffOfflineItemDetailDto[] = dueShiftAssignments
      .filter((a) => !clockedInIds.has(a.staffMembershipId))
      .map((a) => {
        const primaryRole =
          a.membership?.roleAssignments?.[0]?.role?.code ?? 'STAFF';
        const shiftStartFormatted = new Date(
          a.scheduledStartAt,
        ).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        });
        const minutesLate = Math.max(
          0,
          Math.floor(
            (now.getTime() - new Date(a.scheduledStartAt).getTime()) / 60_000,
          ),
        );
        return {
          staffMembershipId: a.staffMembershipId,
          staffName: a.membership?.employeeDisplayName ?? 'Scheduled Staff',
          role: primaryRole,
          shiftStartFormatted,
          minutesLate,
        };
      })
      .sort((a, b) => b.minutesLate - a.minutesLate);

    const staffOfflineCount = staffOfflineItems.length;

    const lowStockItems: LowStockItemDetailDto[] = inventoryIngredients
      .filter((ing) => {
        const onHand = (ing.balances ?? []).reduce(
          (sum, row) => sum + Number(row.onHandQty ?? 0),
          0,
        );
        const par = Number(ing.parLevel ?? 0);
        return par > 0 && onHand <= par;
      })
      .map((ing) => ({
        ingredientId: ing.id,
        ingredientName: ing.name,
        onHandQty: (ing.balances ?? []).reduce(
          (sum, row) => sum + Number(row.onHandQty ?? 0),
          0,
        ),
        parLevel: Number(ing.parLevel ?? 0),
        unit: ing.unit || 'units',
      }))
      .sort(
        (a, b) =>
          a.onHandQty / Math.max(0.1, a.parLevel) -
          b.onHandQty / Math.max(0.1, b.parLevel),
      );

    const lowStockCount = lowStockItems.length;

    let unpaidGapValue = 0;
    let unpaidBillsCount = 0;
    const unpaidBillItems: UnpaidBillItemDetailDto[] = [];
    for (const bill of todayBills) {
      const total = Number(bill.totalAmount);
      const paid = Number(bill.amountPaid);
      const due = total - paid;
      if (due > 0.009) {
        unpaidGapValue += due;
        unpaidBillsCount += 1;
        let tableDisplayName = 'Counter';
        if (bill.tableSession?.table) {
          const num =
            bill.tableSession.table.displayNumber ??
            bill.tableSession.table.displayName.replace(/^Table\s+/i, '');
          tableDisplayName = `Table ${num}`;
        }
        unpaidBillItems.push({
          billId: bill.id,
          tableDisplayName,
          totalAmountFormatted: `ETB ${total.toLocaleString()}`,
          unpaidAmountFormatted: `ETB ${due.toLocaleString()}`,
          billedAt: (bill.createdAt ?? now).toISOString(),
        });
      }
    }
    unpaidBillItems.sort(
      (a, b) => new Date(b.billedAt).getTime() - new Date(a.billedAt).getTime(),
    );

    const actNow: ActNowInsightDto = {
      readyTooLongCount,
      readyTooLongHint:
        readyTooLongCount > 0
          ? `${readyTooLongCount} ready > 5 min`
          : 'no stale ready tickets',
      readyTooLongItems,
      latePrepCount,
      latePrepHint:
        latePrepCount > 0
          ? `${latePrepCount} overdue kitchen ticket${latePrepCount === 1 ? '' : 's'}`
          : 'prep on pace',
      latePrepItems,
      pendingActionItems,
      staffOfflineCount,
      staffOfflineHint:
        staffOfflineCount > 0
          ? `${staffOfflineCount} scheduled not clocked in`
          : 'scheduled staff clocked in',
      staffOfflineItems,
      lowStockCount,
      lowStockHint:
        lowStockCount > 0 ? `${lowStockCount} at/below par` : 'stock levels ok',
      lowStockItems,
      unpaidBillsCount,
      unpaidGapValue,
      unpaidGapFormatted: formatK(unpaidGapValue),
      unpaidGapHint:
        unpaidBillsCount > 0
          ? `${unpaidBillsCount} unpaid bill${unpaidBillsCount === 1 ? '' : 's'} today`
          : 'no unpaid bills today',
      unpaidBillItems,
      stationBacklogItems,
    };
    const cancelledItemsCount = periodOrderItems.filter(
      (item) => item.state === 'CANCELLED' || item.cancelledAt,
    ).length;
    // Do not fold latePrep into pending actions — Late prep is its own Act Now card.
    const pendingActionsCount =
      pendingBillRequests +
      pendingCashDrops +
      pendingCancellations +
      pendingOrderChanges +
      openProductionExceptions;

    const coversCount = periodSessions.reduce(
      (sum, s) => sum + (s.guestCount ?? 0),
      0,
    );
    const ordersCount =
      periodOrders.length > 0
        ? periodOrders.length
        : new Set(periodOrderItems.map((i) => i.orderId)).size;
    const closedOrBilledSessions = periodSessions.filter(
      (s) => s.status === 'CLOSED' || s.status === 'BILL_REQUESTED',
    ).length;
    const checkBase =
      periodBills.length > 0 ? periodBills.length : closedOrBilledSessions || 1;
    const avgCheckValue =
      billedTotal > 0 && periodBills.length > 0
        ? billedTotal / periodBills.length
        : billedTotal / checkBase;

    const kpis: ManagerKpiDto = {
      dailyRevenueFormatted: formatK(finalRevenue),
      dailyRevenueValue: finalRevenue,
      dailyRevenueTrend: revTrend,
      dailyRevenueTrendLabel: revTrendLabel,
      avgPrepTimeFormatted: `${avgPrepMinutes} min`,
      avgPrepTimeMinutes: avgPrepMinutes,
      avgPrepTimeTrend: prepTrend,
      avgPrepTimeTrendLabel: prepTrendLabel,
      activeTablesFormatted: `${activeTablesCount} / ${totalTablesCount}`,
      activeTablesCount,
      totalTablesCount,
      floorCapacityPercentage: `${occupancyPercent}%`,
      tinaVerifyMixPercentage: `${tinaMixPercent}%`,
      tinaVerifyMixValue: tinaMixPercent,
      tinaVerifyTrend: tinaTrend,
      tinaVerifyTrendLabel: tinaTrendLabel,
      collectionsFormatted: formatK(totalCollections),
      collectionsValue: totalCollections,
      collectionsTrend,
      collectionsTrendLabel,
      stationBacklogFormatted: String(stationBacklogCount),
      stationBacklogCount,
      stationBacklogHint:
        readyItemCount > 0
          ? `${readyItemCount} ready to run`
          : stationBacklogCount > 0
            ? 'in kitchen / bar'
            : 'stations clear',
      pendingActionsFormatted: String(pendingActionsCount),
      pendingBillRequests,
      pendingCashDrops,
      pendingCancellations,
      pendingOrderChanges,
      openProductionExceptions,
      pendingActionsHint:
        pendingActionsCount === 0
          ? 'nothing waiting'
          : [
              pendingBillRequests > 0 ? `${pendingBillRequests} bill` : null,
              pendingCashDrops > 0 ? `${pendingCashDrops} cash` : null,
              pendingCancellations > 0
                ? `${pendingCancellations} cancel`
                : null,
              pendingOrderChanges > 0 ? `${pendingOrderChanges} change` : null,
              openProductionExceptions > 0
                ? `${openProductionExceptions} kitchen`
                : null,
            ]
              .filter(Boolean)
              .join(' · ') || 'actions waiting',
      billedFormatted: formatK(billedTotal),
      billedValue: billedTotal,
      collectionGapFormatted: formatK(collectionGap),
      collectionGapValue: collectionGap,
      avgCheckFormatted: formatK(avgCheckValue),
      avgCheckValue,
      coversFormatted: String(coversCount),
      coversCount,
      ordersFormatted: String(ordersCount),
      ordersCount,
      cancelledItemsFormatted: String(cancelledItemsCount),
      cancelledItemsCount,
    };

    const totalChannelVolume = Object.values(channelTotals).reduce(
      (a, b) => a + b,
      0,
    );
    const channelColors = [
      '#e85d04',
      '#ea580c',
      '#f97316',
      '#fb923c',
      '#fdba74',
      '#c2410c',
      '#9a3412',
    ];
    const preferredChannelOrder = [
      'cash',
      'cbe',
      'telebirr',
      'dashen',
      'awash',
      'boa',
      'cbebirr',
      'other',
    ];
    const fallbackChannelNames: Record<string, string> = {
      cash: 'Cash',
      cbe: 'CBE',
      telebirr: 'Telebirr',
      dashen: 'Dashen',
      awash: 'Awash',
      boa: 'Bank of Abyssinia',
      cbebirr: 'CBE Birr',
      other: 'Other Bank / Card',
      transfer: 'Bank transfer',
    };
    const paymentChannels: PaymentChannelBreakdownItemDto[] = Object.entries(
      channelTotals,
    )
      .filter(([, amountValue]) => amountValue > 0)
      .sort(([a], [b]) => {
        const ia = preferredChannelOrder.indexOf(a);
        const ib = preferredChannelOrder.indexOf(b);
        if (ia === -1 && ib === -1) return a.localeCompare(b);
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      })
      .map(([id, amountValue], index) => {
        const ch = {
          id,
          name:
            id === 'cash'
              ? 'Cash'
              : bankLabelByKey.get(id) ??
                fallbackChannelNames[id] ??
                id,
          color: channelColors[index % channelColors.length],
          amountValue,
        };
        return {
          ...ch,
          sharePercentage:
            totalChannelVolume > 0
              ? Math.round((ch.amountValue / totalChannelVolume) * 100)
              : 0,
          amountFormatted: formatK(ch.amountValue),
        };
      });

    const prepBuckets: PrepDurationBucketDto[] = [
      { bucket: '< 5m', tickets: 0, label: 'Instant & Drinks' },
      { bucket: '5–10m', tickets: 0, label: 'Fast Kitchen' },
      { bucket: '10–15m', tickets: 0, label: 'Standard Mains' },
      { bucket: '15–20m', tickets: 0, label: 'Oven & Grills' },
      { bucket: '20m+', tickets: 0, label: 'Special Orders' },
    ];
    for (const sec of prepDurationsSec) {
      const min = sec / 60;
      if (min < 5) prepBuckets[0].tickets++;
      else if (min < 10) prepBuckets[1].tickets++;
      else if (min < 15) prepBuckets[2].tickets++;
      else if (min < 20) prepBuckets[3].tickets++;
      else prepBuckets[4].tickets++;
    }

    const stationPrepSecs = new Map<string, number[]>();
    for (const station of prepStations) {
      stationPrepSecs.set(station.name, []);
    }
    for (const item of periodOrderItems) {
      const sec = prepSeconds(item);
      if (sec == null) continue;
      const name =
        item.currentStation?.name || item.stationNameSnapshot || 'Station';
      const arr = stationPrepSecs.get(name) ?? [];
      arr.push(sec);
      stationPrepSecs.set(name, arr);
    }
    const stationPrepAvg: StationPrepPointDto[] = Array.from(
      stationPrepSecs.entries(),
    ).map(([station, secs]) => ({
      station,
      avgMinutes: avgMinutes(secs),
      tickets: secs.length,
    }));

    const dishMap = new Map<
      string,
      { name: string; category: string; revenue: number; orders: number }
    >();
    for (const item of periodOrderItems) {
      if (item.state === 'CANCELLED' || item.cancelledAt) continue;
      const name = item.itemNameSnapshot || 'Dish';
      const category =
        item.currentStation?.name || item.stationNameSnapshot || 'Kitchen';
      const line =
        Number(item.unitPriceSnapshot || 0) * Math.max(1, item.quantity);
      const existing = dishMap.get(name) || {
        name,
        category,
        revenue: 0,
        orders: 0,
      };
      existing.revenue += line;
      existing.orders += Math.max(1, item.quantity);
      dishMap.set(name, existing);
    }
    const topDishes: TopSellingDishDto[] = Array.from(dishMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 8)
      .map((d, _i, arr) => {
        const topRev = arr[0]?.revenue || 1;
        return {
          ...d,
          percent: Math.round((d.revenue / topRev) * 100),
        };
      });

    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const salesTrend: RevenueVsCollectionsPointDto[] = [];
    const weeklyCashMovement: WeeklyCashMovementPointDto[] = [];
    const orderVolumeTrend: OrderVolumePointDto[] = [];
    const paymentMixTrend: PaymentMixPointDto[] = [];

    const useWeeklyBuckets = periodDays.length > 45;
    if (useWeeklyBuckets) {
      const weeks: Date[][] = [];
      for (let i = 0; i < periodDays.length; i += 7) {
        weeks.push(periodDays.slice(i, i + 7));
      }
      for (const week of weeks) {
        const start = week[0];
        const end = week[week.length - 1];
        const label = `${start.getMonth() + 1}/${start.getDate()}`;
        const inWeek = (d: Date) => {
          const ymd = localYmd(d);
          return ymd >= localYmd(start) && ymd <= localYmd(end);
        };
        const dayBills = periodBills.filter((b) => inWeek(b.businessDate));
        const dayOrderRev = periodOrderItems
          .filter((item) => {
            if (item.state === 'CANCELLED' || item.cancelledAt) return false;
            return inWeek(item.businessDate);
          })
          .reduce(
            (sum, item) =>
              sum +
              Number(item.unitPriceSnapshot || 0) * Math.max(1, item.quantity),
            0,
          );
        const dayGross =
          dayBills.length > 0
            ? dayBills.reduce(
                (acc, b) => acc + Number(b.subtotalAmount ?? b.totalAmount),
                0,
              )
            : dayOrderRev;
        const dayNet =
          dayBills.length > 0
            ? dayBills.reduce((acc, b) => acc + Number(b.totalAmount), 0)
            : dayOrderRev;
        const dayPayments = periodPayments.filter(
          (p) => inWeek(p.businessDate) && countsAsCollection(p),
        );
        const dayCollections = dayPayments.reduce(
          (acc, p) => acc + Number(p.amount),
          0,
        );
        const dayDigital = dayPayments
          .filter((p) => p.method !== 'CASH')
          .reduce((acc, p) => acc + Number(p.amount), 0);
        const dayCash = dayPayments
          .filter((p) => p.method === 'CASH')
          .reduce((acc, p) => acc + Number(p.amount), 0);
        const dayDropAmt = periodCashDrops
          .filter((c) => inWeek(c.businessDate))
          .reduce(
            (acc, c) => acc + Number(c.countedAmount ?? c.declaredAmount),
            0,
          );
        const dayOrders = periodOrders.filter((o) =>
          inWeek(o.businessDate),
        ).length;
        const dayCovers = periodSessions
          .filter((s) => inWeek(s.businessDate))
          .reduce((acc, s) => acc + (s.guestCount ?? 0), 0);
        const dayAvgCheck = dayBills.length > 0 ? dayNet / dayBills.length : 0;

        salesTrend.push({
          period: label,
          grossSales: dayGross,
          netRevenue: dayNet,
          collections: dayCollections,
        });
        weeklyCashMovement.push({
          day: label,
          digitalInflow: dayDigital / 1000,
          cashDrop: dayDropAmt / 1000,
        });
        orderVolumeTrend.push({
          period: label,
          orders: dayOrders,
          covers: dayCovers,
          avgCheck: Math.round(dayAvgCheck),
        });
        paymentMixTrend.push({
          period: label,
          cash: dayCash,
          digital: dayDigital,
        });
      }
    } else {
      for (const targetDate of periodDays) {
        const targetYmd = localYmd(targetDate);
        const dayLabel =
          periodDays.length <= 7
            ? dayNames[targetDate.getDay()]
            : `${targetDate.getMonth() + 1}/${targetDate.getDate()}`;

        const dayBills = periodBills.filter(
          (b) => localYmd(b.businessDate) === targetYmd,
        );
        const dayGross = dayBills.reduce(
          (acc, b) => acc + Number(b.subtotalAmount ?? b.totalAmount),
          0,
        );
        const dayNet = dayBills.reduce(
          (acc, b) => acc + Number(b.totalAmount),
          0,
        );

        const dayPayments = periodPayments.filter(
          (p) =>
            localYmd(p.businessDate) === targetYmd && countsAsCollection(p),
        );
        const dayCollections = dayPayments.reduce(
          (acc, p) => acc + Number(p.amount),
          0,
        );
        const dayDigital = dayPayments
          .filter((p) => p.method !== 'CASH')
          .reduce((acc, p) => acc + Number(p.amount), 0);
        const dayCash = dayPayments
          .filter((p) => p.method === 'CASH')
          .reduce((acc, p) => acc + Number(p.amount), 0);

        const dayDropAmt = periodCashDrops
          .filter((c) => localYmd(c.businessDate) === targetYmd)
          .reduce(
            (acc, c) => acc + Number(c.countedAmount ?? c.declaredAmount),
            0,
          );

        const dayOrders = periodOrders.filter(
          (o) => localYmd(o.businessDate) === targetYmd,
        ).length;
        const dayCovers = periodSessions
          .filter((s) => localYmd(s.businessDate) === targetYmd)
          .reduce((acc, s) => acc + (s.guestCount ?? 0), 0);
        const dayAvgCheck = dayBills.length > 0 ? dayNet / dayBills.length : 0;

        salesTrend.push({
          period: dayLabel,
          grossSales: dayGross,
          netRevenue: dayNet,
          collections: dayCollections,
        });
        weeklyCashMovement.push({
          day: dayLabel,
          digitalInflow: dayDigital / 1000,
          cashDrop: dayDropAmt / 1000,
        });
        orderVolumeTrend.push({
          period: dayLabel,
          orders: dayOrders,
          covers: dayCovers,
          avgCheck: Math.round(dayAvgCheck),
        });
        paymentMixTrend.push({
          period: dayLabel,
          cash: dayCash,
          digital: dayDigital,
        });
      }
    }

    // Hourly billed + collected in branch timezone (single-day periods only)
    const hourlySales: HourlySalesPointDto[] = [];
    if (isSingleDay) {
      const hourlyMap = new Map<
        number,
        { billed: number; collected: number }
      >();
      for (let h = 0; h < 24; h++) {
        hourlyMap.set(h, { billed: 0, collected: 0 });
      }
      for (const b of periodBills) {
        const h = hourInTimezone(new Date(b.generatedAt), branchTimezone);
        const slot = hourlyMap.get(h)!;
        slot.billed += Number(b.totalAmount);
      }
      if (periodBills.length === 0 && periodOrderItems.length > 0) {
        for (const item of periodOrderItems) {
          if (item.state === 'CANCELLED' || item.cancelledAt) continue;
          const when = item.confirmedAt ?? item.queuedAt ?? item.createdAt;
          if (when) {
            const h = hourInTimezone(new Date(when), branchTimezone);
            const slot = hourlyMap.get(h);
            if (slot) {
              slot.billed +=
                Number(item.unitPriceSnapshot || 0) * Math.max(1, item.quantity);
            }
          }
        }
      }
      for (const p of periodPayments) {
        if (!countsAsCollection(p)) continue;
        const when =
          p.collectedAt ?? p.settledAt ?? p.verifiedAt ?? p.initiatedAt;
        const h = hourInTimezone(new Date(when), branchTimezone);
        const slot = hourlyMap.get(h)!;
        slot.collected += Number(p.amount);
      }
      const activeHours = [...hourlyMap.entries()].filter(
        ([, v]) => v.billed > 0 || v.collected > 0,
      );
      const hourStart =
        activeHours.length > 0 ? Math.min(...activeHours.map(([h]) => h)) : 10;
      const hourEnd =
        activeHours.length > 0 ? Math.max(...activeHours.map(([h]) => h)) : 22;
      for (let h = Math.min(hourStart, 8); h <= Math.max(hourEnd, 21); h++) {
        const slot = hourlyMap.get(h)!;
        hourlySales.push({
          hour: `${String(h).padStart(2, '0')}:00`,
          billed: Math.round(slot.billed),
          collected: Math.round(slot.collected),
        });
      }
    }

    // Live station ticket states (all active stations in branch)
    const stationMap = new Map<string, StationThroughputPointDto>();
    for (const station of prepStations) {
      stationMap.set(station.name, {
        station: station.name,
        queued: 0,
        inPrep: 0,
        ready: 0,
        served: 0,
        cancelled: 0,
      });
    }
    for (const item of liveOrderItems) {
      const station =
        item.currentStation?.name || item.stationNameSnapshot || 'Station';
      const row =
        stationMap.get(station) ??
        ({
          station,
          queued: 0,
          inPrep: 0,
          ready: 0,
          served: 0,
          cancelled: 0,
        } satisfies StationThroughputPointDto);
      const qty = item.quantity || 1;
      if (item.state === 'CANCELLED' || item.cancelledAt) {
        row.cancelled += qty;
      } else if (['QUEUED', 'ACKNOWLEDGED'].includes(item.state)) {
        row.queued += qty;
      } else if (item.state === 'IN_PREPARATION') {
        row.inPrep += qty;
      } else if (item.state === 'READY') {
        row.ready += qty;
      } else if (item.state === 'SERVED' || item.servedAt) {
        row.served += qty;
      }
      stationMap.set(station, row);
    }
    const stationThroughput = Array.from(stationMap.values()).sort(
      (a, b) =>
        b.queued +
        b.inPrep +
        b.ready +
        b.served -
        (a.queued + a.inPrep + a.ready + a.served),
    );

    void periodGross;

    const billBySession = new Map(
      periodBills.map((b) => [b.tableSessionId, Number(b.totalAmount)]),
    );
    const waiterAgg = new Map<
      string,
      { covers: number; tables: number; revenue: number }
    >();
    for (const session of periodSessions) {
      const waiterId = session.primaryWaiterMembershipId;
      if (!waiterId) continue;
      const row = waiterAgg.get(waiterId) ?? {
        covers: 0,
        tables: 0,
        revenue: 0,
      };
      row.covers += session.guestCount ?? 0;
      row.tables += 1;
      row.revenue += billBySession.get(session.id) ?? 0;
      waiterAgg.set(waiterId, row);
    }
    const waiterIds = Array.from(waiterAgg.keys());
    const waiterMemberships =
      waiterIds.length > 0
        ? await this.prisma.tenantStaffMembership.findMany({
            where: { id: { in: waiterIds } },
            select: { id: true, employeeDisplayName: true },
          })
        : [];
    const waiterNameById = new Map(
      waiterMemberships.map((m) => [m.id, m.employeeDisplayName]),
    );
    const waiterPerformance: WaiterPerformancePointDto[] = Array.from(
      waiterAgg.entries(),
    )
      .map(([id, row]) => ({
        name: waiterNameById.get(id) ?? 'Waiter',
        covers: row.covers,
        tables: row.tables,
        revenue: row.revenue,
        revenueFormatted: formatK(row.revenue),
        avgCheck: row.tables > 0 ? row.revenue / row.tables : 0,
      }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 8);

    const data: ManagerDashboardDataDto = {
      kpis,
      actNow,
      salesTrend,
      paymentChannels,
      prepBuckets,
      stationPrepAvg,
      weeklyCashMovement,
      topDishes,
      hourlySales,
      stationThroughput,
      orderVolumeTrend,
      paymentMixTrend,
      waiterPerformance,
      businessDate: localYmd(rangeEnd),
      fromDate: localYmd(rangeStart),
      toDate: localYmd(rangeEnd),
      period,
      periodLabel,
      timezone: branchTimezone,
      branchName,
    };

    return { data };
  }

  async getBranchRevenue(
    userId: string,
    periodRaw?: string,
  ): Promise<BranchRevenueResponseDto> {
    const context = await this.identity.getByUserId(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Dashboard',
      'Branch revenue requires manager access.',
    );
    if (!context.tenantId) {
      throw new ForbiddenException(
        'No restaurant tenant on this account. Revenue is tenant-scoped.',
      );
    }

    let branchId = context.branchId;
    let branchName = context.branchName ?? 'Main Branch';

    if (!branchId) {
      const branch = await this.prisma.branch.findFirst({
        where: { tenantId: context.tenantId, status: 'ACTIVE' },
      });
      if (branch) {
        branchId = branch.id;
        branchName = branch.name;
      }
    }

    if (!branchId) {
      throw new NotFoundException(
        'No active branch found for this restaurant.',
      );
    }

    const period = normalizePeriod(periodRaw);
    const { from, to, label, bucket } = resolvePeriodRange(period);
    const prior = resolvePriorPeriodRange(from, to);

    const [bills, payments, sessions, priorBills, priorPayments] =
      await Promise.all([
        this.prisma.bill.findMany({
          where: {
            branchId,
            businessDate: { gte: from, lte: to },
          },
          select: {
            totalAmount: true,
            subtotalAmount: true,
            cancelledAmount: true,
            amountPaid: true,
            businessDate: true,
          },
        }),
        this.prisma.payment.findMany({
          where: {
            branchId,
            businessDate: { gte: from, lte: to },
          },
          select: {
            amount: true,
            method: true,
            status: true,
            businessDate: true,
          },
        }),
        this.prisma.tableSession.findMany({
          where: {
            branchId,
            businessDate: { gte: from, lte: to },
          },
          select: { guestCount: true, id: true },
        }),
        this.prisma.bill.findMany({
          where: {
            branchId,
            businessDate: { gte: prior.from, lte: prior.to },
          },
          select: {
            totalAmount: true,
            subtotalAmount: true,
            cancelledAmount: true,
            amountPaid: true,
          },
        }),
        this.prisma.payment.findMany({
          where: {
            branchId,
            businessDate: { gte: prior.from, lte: prior.to },
          },
          select: {
            amount: true,
            method: true,
            status: true,
          },
        }),
      ]);

    const billedValue = sumBilled(bills);
    const collectionsValue = sumCollections(payments);
    const revenueValue = billedValue > 0 ? billedValue : collectionsValue;
    const priorBilled = sumBilled(priorBills);
    const priorCollections = sumCollections(priorPayments);
    const priorRevenue = priorBilled > 0 ? priorBilled : priorCollections;

    const coversCount = sessions.reduce(
      (sum, s) => sum + (s.guestCount ?? 0),
      0,
    );
    const ordersCount = bills.length;
    const avgCheckValue =
      ordersCount > 0 ? billedValue / ordersCount : revenueValue;

    const seriesMap = new Map<
      string,
      { grossSales: number; netRevenue: number; collections: number }
    >();

    for (const bill of bills) {
      const key = seriesKey(bill.businessDate, bucket);
      const row = seriesMap.get(key) ?? {
        grossSales: 0,
        netRevenue: 0,
        collections: 0,
      };
      const gross = Number(bill.subtotalAmount ?? bill.totalAmount ?? 0);
      const cancelled = Number(bill.cancelledAmount ?? 0);
      const net =
        Number(bill.totalAmount ?? 0) || Math.max(0, gross - cancelled);
      row.grossSales += gross;
      row.netRevenue += net;
      seriesMap.set(key, row);
    }

    for (const payment of payments) {
      const collected = paymentCollectionAmount(payment);
      if (collected <= 0) continue;
      const key = seriesKey(payment.businessDate, bucket);
      const row = seriesMap.get(key) ?? {
        grossSales: 0,
        netRevenue: 0,
        collections: 0,
      };
      row.collections += collected;
      seriesMap.set(key, row);
    }

    const seriesKeys = enumerateSeriesKeys(from, to, bucket);
    const series = seriesKeys.map((key) => {
      const row = seriesMap.get(key) ?? {
        grossSales: 0,
        netRevenue: 0,
        collections: 0,
      };
      return {
        period: key,
        grossSales: Math.round(row.grossSales),
        netRevenue: Math.round(row.netRevenue),
        collections: Math.round(row.collections),
      };
    });

    return {
      data: {
        branchName,
        period,
        periodLabel: label,
        fromDate: localYmd(from),
        toDate: localYmd(to),
        revenueFormatted: formatK(revenueValue),
        revenueValue: Math.round(revenueValue),
        collectionsFormatted: formatK(collectionsValue),
        collectionsValue: Math.round(collectionsValue),
        billedFormatted: formatK(billedValue),
        billedValue: Math.round(billedValue),
        revenueTrend: pctDelta(revenueValue, priorRevenue),
        revenueTrendLabel: 'vs prior period',
        coversCount,
        coversFormatted: String(coversCount),
        ordersCount,
        ordersFormatted: String(ordersCount),
        avgCheckFormatted: formatK(avgCheckValue),
        series,
      },
    };
  }
}

function normalizePeriod(raw?: string): BranchRevenuePeriod {
  const value = (raw ?? 'month').toLowerCase();
  if (value === 'quarter' || value === 'year') return value;
  return 'month';
}

function resolvePeriodRange(period: BranchRevenuePeriod): {
  from: Date;
  to: Date;
  label: string;
  bucket: 'day' | 'week' | 'month';
} {
  const today = startOfLocalDay();
  if (period === 'year') {
    const from = new Date(today.getFullYear(), 0, 1);
    return {
      from,
      to: today,
      label: `${today.getFullYear()} year to date`,
      bucket: 'month',
    };
  }
  if (period === 'quarter') {
    const q = Math.floor(today.getMonth() / 3);
    const from = new Date(today.getFullYear(), q * 3, 1);
    return {
      from,
      to: today,
      label: `Q${q + 1} ${today.getFullYear()} to date`,
      bucket: 'week',
    };
  }
  // Last calendar month
  const from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const to = new Date(today.getFullYear(), today.getMonth(), 0);
  to.setHours(0, 0, 0, 0);
  return {
    from,
    to,
    label: from.toLocaleString('en', { month: 'long', year: 'numeric' }),
    bucket: 'day',
  };
}

function resolvePriorPeriodRange(
  from: Date,
  to: Date,
): { from: Date; to: Date } {
  const lengthMs = to.getTime() - from.getTime();
  const priorTo = startOfLocalDay(from);
  priorTo.setDate(priorTo.getDate() - 1);
  const priorFrom = startOfLocalDay(priorTo);
  priorFrom.setTime(priorFrom.getTime() - lengthMs);
  return { from: priorFrom, to: priorTo };
}

function sumBilled(
  bills: Array<{
    totalAmount: unknown;
    subtotalAmount: unknown;
    cancelledAmount: unknown;
    amountPaid: unknown;
  }>,
): number {
  return bills.reduce((sum, bill) => {
    const total = Number(bill.totalAmount ?? 0);
    if (total > 0) return sum + total;
    const gross = Number(bill.subtotalAmount ?? 0);
    const cancelled = Number(bill.cancelledAmount ?? 0);
    const paid = Number(bill.amountPaid ?? 0);
    return sum + (gross > 0 ? Math.max(0, gross - cancelled) : paid);
  }, 0);
}

function paymentCollectionAmount(payment: {
  amount: unknown;
  method: string | null;
  status: string | null;
}): number {
  const amt = Number(payment.amount ?? 0);
  if (!amt || amt <= 0) return 0;
  const status = (payment.status ?? '').toUpperCase();
  if (['CANCELLED', 'FAILED', 'VOID'].includes(status)) return 0;
  if (payment.method === 'CASH') return amt;
  if (
    payment.method === 'TRANSFER' &&
    ['VERIFIED', 'RECORDED', 'CAPTURED', 'SETTLED'].includes(status)
  ) {
    return amt;
  }
  return 0;
}

function sumCollections(
  payments: Array<{
    amount: unknown;
    method: string | null;
    status: string | null;
  }>,
): number {
  return payments.reduce(
    (sum, payment) => sum + paymentCollectionAmount(payment),
    0,
  );
}

function seriesKey(date: Date, bucket: 'day' | 'week' | 'month'): string {
  if (bucket === 'month') {
    return date.toLocaleString('en', { month: 'short', year: '2-digit' });
  }
  if (bucket === 'week') {
    const start = startOfLocalDay(date);
    const day = start.getDay();
    const mondayOffset = day === 0 ? -6 : 1 - day;
    start.setDate(start.getDate() + mondayOffset);
    return `W ${start.toLocaleString('en', { month: 'short', day: 'numeric' })}`;
  }
  return date.toLocaleString('en', { month: 'short', day: 'numeric' });
}

function enumerateSeriesKeys(
  from: Date,
  to: Date,
  bucket: 'day' | 'week' | 'month',
): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const cursor = startOfLocalDay(from);
  const end = startOfLocalDay(to);
  while (cursor.getTime() <= end.getTime()) {
    const key = seriesKey(cursor, bucket);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
    if (bucket === 'month') {
      cursor.setMonth(cursor.getMonth() + 1, 1);
    } else if (bucket === 'week') {
      cursor.setDate(cursor.getDate() + 7);
    } else {
      cursor.setDate(cursor.getDate() + 1);
    }
  }
  return keys;
}
