import {
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  BranchSalesItemDto,
  CityDistributionItemDto,
  DailyNetworkPointDto,
  NetworkGmvTrendPointDto,
  PaymentMixItemDto,
  PlanDistributionItemDto,
  PlatformAuditEventDto,
  PlatformHealthRadarPointDto,
  SuperAdminDashboardDataDto,
  SuperAdminDashboardResponseDto,
  SuperAdminKpisDto,
  TenantFleetItemDto,
} from '../dto/super-admin-dashboard.dto';
import {
  addUtcDays,
  hourLabel,
  resolveSuperAdminRange,
  SuperAdminDashboardPeriod,
  utcDayCount,
  ymd,
} from '../shared/super-admin-range';
import {
  PAYMENT_BANK_COLORS,
  PAYMENT_BANK_LABELS,
  PAYMENT_MIX_ORDER,
  paymentChannelKey,
} from '../shared/super-admin-payments';
import {
  formatK,
  PLAN_PRICES,
} from '../shared/super-admin-format';
import {
  readProfile,
  TENANT_PROFILE_KEY,
} from '../shared/super-admin-profile';

@Injectable()
export class SuperAdminDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async getDashboard(
    userId: string,
    query: {
      businessDate?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
    } = {},
  ): Promise<SuperAdminDashboardResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const {
      period,
      rangeStart,
      rangeEnd,
      periodLabel,
      isSingleDay,
    } = resolveSuperAdminRange(
      query.period,
      query.fromDate,
      query.toDate,
      query.businessDate,
    );
    const businessDate = rangeEnd;
    const rangeDays = utcDayCount(rangeStart, rangeEnd);
    const previousEnd = addUtcDays(rangeStart, -1);
    const previousStart = addUtcDays(previousEnd, -(rangeDays - 1));

    const twelveMonthsAgo = new Date(businessDate);
    twelveMonthsAgo.setUTCMonth(twelveMonthsAgo.getUTCMonth() - 11);
    twelveMonthsAgo.setUTCDate(1);

    const [
      tenants,
      branches,
      subscriptions,
      todayPayments,
      todayBills,
      todaySessions,
      auditEvents,
      stations,
      dailyCloses,
      pendingCashDrops,
      openExceptions,
      unpaidBillsCount,
      monthBills,
      weekAgoBills,
      rangePayments,
      rangeOrders,
      staffCount,
      catalogBanks,
    ] = await Promise.all([
      this.prisma.tenant.findMany({
        include: {
          branches: { where: { status: 'ACTIVE' } },
          subscriptions: {
            where: { subscriptionStatus: 'ACTIVE' },
            include: { plan: true },
          },
          entitlements: {
            where: {
              entitlementKey: TENANT_PROFILE_KEY,
              effectiveTo: null,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.branch.findMany({ where: { status: 'ACTIVE' } }),
      this.prisma.tenantSubscription.findMany({
        where: { subscriptionStatus: 'ACTIVE' },
        include: { plan: true },
      }),
      this.prisma.payment.findMany({
        where: { businessDate: { gte: rangeStart, lte: rangeEnd } },
      }),
      this.prisma.bill.findMany({
        where: { businessDate: { gte: rangeStart, lte: rangeEnd } },
      }),
      this.prisma.tableSession.findMany({
        where: {
          businessDate,
          status: { not: 'CLOSED' },
        },
      }),
      this.prisma.auditEvent.findMany({
        orderBy: { occurredAt: 'desc' },
        take: 8,
        include: { tenant: true },
      }),
      this.prisma.preparationStation.findMany({
        select: { id: true, status: true },
      }),
      this.prisma.operationalDailyClose.findMany({
        where: { businessDate },
        select: {
          branchId: true,
          status: true,
          cashierVariance: true,
          lockedAt: true,
        },
      }),
      this.prisma.cashDrop.count({
        where: {
          businessDate,
          status: { in: ['INITIATED', 'PENDING', 'DECLARED'] },
        },
      }),
      this.prisma.productionException.count({
        where: { status: 'OPEN' },
      }),
      this.prisma.bill.count({
        where: {
          paidAt: null,
          status: { notIn: ['SETTLED', 'CLOSED', 'CANCELLED'] },
        },
      }),
      this.prisma.bill.findMany({
        where: { businessDate: { gte: twelveMonthsAgo } },
        select: { businessDate: true, totalAmount: true, tenantId: true },
      }),
      this.prisma.bill.findMany({
        where: { businessDate: { gte: previousStart, lte: previousEnd } },
        select: { totalAmount: true },
      }),
      this.prisma.payment.findMany({
        where: {
          businessDate: { gte: twelveMonthsAgo },
        },
        select: {
          id: true,
          businessDate: true,
          amount: true,
          method: true,
          status: true,
          bankProvider: true,
          transferChannel: true,
        },
      }),
      this.prisma.order.findMany({
        where: { businessDate: { gte: rangeStart, lte: rangeEnd } },
        select: { businessDate: true, createdAt: true },
      }),
      this.prisma.tenantStaffMembership.count({
        where: { status: 'ACTIVE' },
      }),
      this.prisma.paymentBank.findMany({
        select: { key: true, label: true },
      }),
    ]);

    const liveTenantsCount = tenants.filter(
      (t) => t.status === 'ACTIVE',
    ).length;
    const provisionedTenantsCount = tenants.length;

    let todayGmv = 0;
    for (const b of todayBills) todayGmv += Number(b.totalAmount);
    if (todayGmv === 0) {
      for (const p of todayPayments) todayGmv += Number(p.amount);
    }

    let weekAgoGmv = 0;
    for (const b of weekAgoBills) weekAgoGmv += Number(b.totalAmount);
    const gmvTrendPct =
      weekAgoGmv > 0
        ? Number((((todayGmv - weekAgoGmv) / weekAgoGmv) * 100).toFixed(1))
        : todayGmv > 0
          ? 100
          : 0;

    const activeBranchesCount = branches.length;
    const citiesSet = new Set<string>();
    for (const t of tenants) {
      const profile = readProfile(t.entitlements);
      if (profile.city?.trim()) citiesSet.add(profile.city.trim());
    }
    const citiesCount = citiesSet.size;

    let digitalVolume = 0;
    let totalPaymentsVolume = 0;
    for (const p of todayPayments) {
      const amt = Number(p.amount);
      totalPaymentsVolume += amt;
      if (p.method === 'TRANSFER') digitalVolume += amt;
    }
    const digitalSettlementPct =
      totalPaymentsVolume > 0
        ? Number(((digitalVolume / totalPaymentsVolume) * 100).toFixed(1))
        : 0;

    let platformMrr = 0;
    for (const s of subscriptions) {
      const code = s.plan?.code?.toUpperCase() || '';
      platformMrr += PLAN_PRICES[code] || 0;
    }

    const kpis: SuperAdminKpisDto = {
      liveTenantsCount,
      provisionedTenantsCount,
      tenantGrowthRate: '',
      networkGmvTodayFormatted: formatK(todayGmv),
      networkGmvTodayValue: todayGmv,
      networkGmvTrend: `${gmvTrendPct >= 0 ? '+' : ''}${gmvTrendPct}%`,
      networkGmvTrendLabel:
        period === 'today' ? 'vs yesterday' : 'vs previous period',
      activeBranchesCount,
      citiesCount,
      branchesLocationSummary:
        citiesCount > 0
          ? `Across ${citiesCount} cities`
          : `${activeBranchesCount} active branches`,
      digitalSettlementPercentage: `${digitalSettlementPct}%`,
      digitalSettlementValue: digitalSettlementPct,
      digitalSettlementTrend: '',
      platformMrrFormatted: formatK(platformMrr),
      platformMrrValue: platformMrr,
      systemUptimePercentage: '',
      ordersTodayCount: rangeOrders.length,
      staffCount,
    };

    const monthBucket = new Map<string, { gmv: number; digital: number }>();
    for (let i = 0; i < 12; i++) {
      const d = new Date(businessDate);
      d.setUTCMonth(d.getUTCMonth() - (11 - i));
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      monthBucket.set(key, { gmv: 0, digital: 0 });
    }
    for (const bill of monthBills) {
      const d = new Date(bill.businessDate);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const bucket = monthBucket.get(key);
      if (bucket) bucket.gmv += Number(bill.totalAmount);
    }
    for (const payment of rangePayments) {
      if (['CANCELLED', 'FAILED', 'VOID'].includes(payment.status)) continue;
      const d = new Date(payment.businessDate);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const bucket = monthBucket.get(key);
      if (bucket && payment.method === 'TRANSFER') {
        bucket.digital += Number(payment.amount);
      }
    }
    const gmvTrend: NetworkGmvTrendPointDto[] = [...monthBucket.entries()].map(
      ([key, vals]) => {
        const [y, m] = key.split('-');
        const label = new Date(
          Date.UTC(Number(y), Number(m) - 1, 1),
        ).toLocaleString('en', { month: 'short' });
        return {
          period: label,
          networkGmv: Number((vals.gmv / 1_000_000).toFixed(2)),
          digitalVolume: Number((vals.digital / 1_000_000).toFixed(2)),
          subscriptionInflow: Number((platformMrr / 1_000_000).toFixed(2)),
        };
      },
    );

    const dailyMap = new Map<
      string,
      { gmv: number; digital: number; cash: number; orders: number }
    >();
    if (isSingleDay) {
      for (let hour = 0; hour < 24; hour++) {
        dailyMap.set(hourLabel(hour), {
          gmv: 0,
          digital: 0,
          cash: 0,
          orders: 0,
        });
      }
      for (const bill of todayBills) {
        const stamp = bill.paidAt ?? bill.generatedAt ?? bill.createdAt;
        const bucket = dailyMap.get(hourLabel(new Date(stamp).getUTCHours()));
        if (bucket) bucket.gmv += Number(bill.totalAmount);
      }
      for (const payment of todayPayments) {
        if (['CANCELLED', 'FAILED', 'VOID'].includes(payment.status)) continue;
        const stamp = payment.collectedAt ?? payment.initiatedAt;
        const bucket = dailyMap.get(hourLabel(new Date(stamp).getUTCHours()));
        if (!bucket) continue;
        if (payment.method === 'TRANSFER') {
          bucket.digital += Number(payment.amount);
        } else if (payment.method === 'CASH') {
          bucket.cash += Number(payment.amount);
        }
      }
      for (const order of rangeOrders) {
        const bucket = dailyMap.get(
          hourLabel(new Date(order.createdAt).getUTCHours()),
        );
        if (bucket) bucket.orders += 1;
      }
    } else {
      for (
        let cursor = new Date(rangeStart);
        cursor <= rangeEnd;
        cursor = addUtcDays(cursor, 1)
      ) {
        dailyMap.set(ymd(cursor), {
          gmv: 0,
          digital: 0,
          cash: 0,
          orders: 0,
        });
      }
      for (const bill of todayBills) {
        const bucket = dailyMap.get(ymd(bill.businessDate));
        if (bucket) bucket.gmv += Number(bill.totalAmount);
      }
      for (const payment of todayPayments) {
        if (['CANCELLED', 'FAILED', 'VOID'].includes(payment.status)) continue;
        const bucket = dailyMap.get(ymd(payment.businessDate));
        if (!bucket) continue;
        if (payment.method === 'TRANSFER') {
          bucket.digital += Number(payment.amount);
        } else if (payment.method === 'CASH') {
          bucket.cash += Number(payment.amount);
        }
      }
      for (const order of rangeOrders) {
        const bucket = dailyMap.get(ymd(order.businessDate));
        if (bucket) bucket.orders += 1;
      }
    }
    const dailyTrend: DailyNetworkPointDto[] = [...dailyMap.entries()].map(
      ([key, vals]) => ({
        period: isSingleDay ? key : key.slice(5).replace('-', '/'),
        gmv: Math.round(vals.gmv),
        digital: Math.round(vals.digital),
        cash: Math.round(vals.cash),
        orders: vals.orders,
      }),
    );

    const bankLabelByKey = new Map(
      catalogBanks.map((bank) => [bank.key.toLowerCase(), bank.label]),
    );
    const mixSource = todayPayments;
    const paymentMixPeriod: SuperAdminDashboardPeriod = period;
    const unresolvedTransferIds = mixSource
      .filter(
        (payment) =>
          payment.method !== 'CASH' &&
          !(payment.bankProvider || '').trim() &&
          !['CANCELLED', 'FAILED', 'VOID'].includes(payment.status),
      )
      .map((payment) => payment.id);
    const auditBankByPaymentId = new Map<string, string>();
    if (unresolvedTransferIds.length > 0) {
      const bankEvents = await this.prisma.auditEvent.findMany({
        where: {
          entityType: 'PAYMENT',
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityId: { in: unresolvedTransferIds },
        },
        select: { entityId: true, metadataJson: true },
      });
      for (const event of bankEvents) {
        const meta = event.metadataJson as Record<string, unknown> | null;
        const bank =
          typeof meta?.bank === 'string' ? meta.bank.trim().toLowerCase() : '';
        if (event.entityId && bank && !auditBankByPaymentId.has(event.entityId)) {
          auditBankByPaymentId.set(event.entityId, bank);
        }
      }
    }
    const mixMap = new Map<string, number>();
    for (const payment of mixSource) {
      if (['CANCELLED', 'FAILED', 'VOID'].includes(payment.status)) continue;
      const id = paymentChannelKey(
        payment,
        auditBankByPaymentId.get(payment.id),
      );
      mixMap.set(id, (mixMap.get(id) || 0) + Number(payment.amount));
    }
    const mixTotal =
      [...mixMap.values()].reduce((sum, amount) => sum + amount, 0) || 1;
    const paymentMix: PaymentMixItemDto[] = [...mixMap.entries()]
      .map(([id, amountValue]) => ({
        id,
        name:
          id === 'cash'
            ? 'Cash'
            : bankLabelByKey.get(id) || PAYMENT_BANK_LABELS[id] || id,
        amountValue,
        sharePercentage: Math.round((amountValue / mixTotal) * 100),
        color: PAYMENT_BANK_COLORS[id] || '#94a3b8',
      }))
      .sort((a, b) => {
        const ia = PAYMENT_MIX_ORDER.indexOf(a.id);
        const ib = PAYMENT_MIX_ORDER.indexOf(b.id);
        if (ia === -1 && ib === -1) return b.amountValue - a.amountValue;
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      });

    const lockedCloses = dailyCloses.filter(
      (c) => c.status === 'LOCKED' || Boolean(c.lockedAt),
    ).length;
    const dailyCloseCompliancePct =
      activeBranchesCount > 0
        ? Number(((lockedCloses / activeBranchesCount) * 100).toFixed(1))
        : 0;
    const varianceAbs = dailyCloses.reduce(
      (sum, c) => sum + Math.abs(Number(c.cashierVariance || 0)),
      0,
    );
    const varianceBranches = dailyCloses.filter(
      (c) => Math.abs(Number(c.cashierVariance || 0)) > 0.01,
    ).length;
    const offlineStations = stations.filter(
      (s) => s.status !== 'ACTIVE',
    ).length;
    const totalStations = stations.length;
    const stationAvailabilityPct =
      totalStations > 0
        ? Number(
          (((totalStations - offlineStations) / totalStations) * 100).toFixed(
            1,
          ),
        )
        : 100;
    const cashHealthPct =
      dailyCloses.length === 0
        ? 100
        : Number(
          (
            ((dailyCloses.length - varianceBranches) / dailyCloses.length) *
            100
          ).toFixed(1),
        );

    const opsHealth = {
      dailyCloseCompliancePct,
      branchesClosedToday: lockedCloses,
      activeBranches: activeBranchesCount,
      offlineStations,
      totalStations,
      stationAvailabilityPct,
      pendingCashDrops,
      openProductionExceptions: openExceptions,
      unpaidBills: unpaidBillsCount,
      openSessions: todaySessions.length,
      cashVarianceAbsTotal: Number(varianceAbs.toFixed(2)),
      cashVarianceBranches: varianceBranches,
      cashHealthPct,
      digitalSettlementPct,
    };

    const healthRadar: PlatformHealthRadarPointDto[] = [
      {
        dimension: 'Daily Close',
        score: dailyCloseCompliancePct,
        benchmark: 100,
      },
      { dimension: 'Cash Health', score: cashHealthPct, benchmark: 100 },
      {
        dimension: 'Stations Online',
        score: stationAvailabilityPct,
        benchmark: 100,
      },
      { dimension: 'Digital Mix', score: digitalSettlementPct, benchmark: 100 },
      {
        dimension: 'Floor Load',
        score: Math.max(0, 100 - Math.min(100, todaySessions.length * 2)),
        benchmark: 100,
      },
      {
        dimension: 'Exceptions',
        score: Math.max(0, 100 - openExceptions * 5),
        benchmark: 100,
      },
    ];

    const planCounts: Record<string, number> = {};
    for (const t of tenants) {
      const p = t.subscriptions?.[0]?.plan?.code?.toUpperCase() ?? 'NONE';
      planCounts[p] = (planCounts[p] ?? 0) + 1;
    }
    const PLAN_META: Record<string, { name: string; color: string }> = {
      PRO: { name: 'Pro', color: '#e85d04' },
      GROWTH: { name: 'Growth', color: '#ea580c' },
      ENTERPRISE: { name: 'Enterprise', color: '#f97316' },
      STARTER: { name: 'Starter', color: '#fdba74' },
      NONE: { name: 'No plan', color: '#94a3b8' },
    };
    const totalPlans =
      Object.values(planCounts).reduce((a, b) => a + b, 0) || 1;
    const planDistribution: PlanDistributionItemDto[] = Object.entries(
      planCounts,
    )
      .map(([planCode, tenantCount]) => ({
        planCode,
        name: PLAN_META[planCode]?.name || planCode,
        tenantCount,
        percentage: Math.round((tenantCount / totalPlans) * 100),
        color: PLAN_META[planCode]?.color || '#94a3b8',
      }))
      .filter((p) => p.tenantCount > 0);

    const cityCounts: Record<string, number> = {};
    for (const t of tenants) {
      const profile = readProfile(t.entitlements);
      const city = profile.city?.trim() || 'Unspecified';
      cityCounts[city] = (cityCounts[city] ?? 0) + (t.branches?.length || 0);
    }
    const totalBranchCount =
      Object.values(cityCounts).reduce((a, b) => a + b, 0) || 1;
    const cityDistribution: CityDistributionItemDto[] = Object.entries(
      cityCounts,
    )
      .filter(([, count]) => count > 0)
      .map(([city, count]) => ({
        city,
        branchCount: count,
        percentage: Math.round((count / totalBranchCount) * 100),
      }));

    const sessionsByTenant = new Map<string, number>();
    for (const s of todaySessions) {
      sessionsByTenant.set(
        s.tenantId,
        (sessionsByTenant.get(s.tenantId) || 0) + 1,
      );
    }
    const gmvByTenant = new Map<string, number>();
    const gmvByBranch = new Map<string, number>();
    const billedTenantByBranch = new Map<string, string>();
    for (const b of todayBills) {
      gmvByTenant.set(
        b.tenantId,
        (gmvByTenant.get(b.tenantId) || 0) + Number(b.totalAmount),
      );
      if (b.branchId) {
        gmvByBranch.set(
          b.branchId,
          (gmvByBranch.get(b.branchId) || 0) + Number(b.totalAmount),
        );
        billedTenantByBranch.set(b.branchId, b.tenantId);
      }
    }

    const tenantFleet: TenantFleetItemDto[] = tenants.map((t) => {
      const profile = readProfile(t.entitlements);
      const gmv = gmvByTenant.get(t.id) || 0;
      const planCode = t.subscriptions?.[0]?.plan?.name || '—';
      const slug = (t.displayName || t.legalName || 'tenant')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      return {
        id: t.id,
        name: t.displayName || t.legalName || 'Restaurant',
        slug,
        plan: planCode,
        city: profile.city?.trim() || '—',
        branchCount: t.branches?.length || 0,
        gmvTodayValue: gmv,
        gmvTodayFormatted: formatK(gmv),
        activeTablesCount: sessionsByTenant.get(t.id) || 0,
        status: t.status,
        active: t.status === 'ACTIVE',
      };
    });

    const tenantNameById = new Map(
      tenants.map((t) => [
        t.id,
        t.displayName || t.legalName || 'Restaurant',
      ]),
    );
    const branchById = new Map(branches.map((branch) => [branch.id, branch]));
    const branchIds = new Set([
      ...branchById.keys(),
      ...gmvByBranch.keys(),
    ]);
    const branchSales: BranchSalesItemDto[] = [...branchIds].map((id) => {
      const branch = branchById.get(id);
      const tenantId =
        branch?.tenantId || billedTenantByBranch.get(id) || '';
      const gmv = gmvByBranch.get(id) || 0;
      return {
        id,
        name: branch?.name || 'Branch',
        tenantId,
        tenantName: tenantNameById.get(tenantId) || 'Restaurant',
        gmvValue: gmv,
        gmvFormatted: formatK(gmv),
      };
    });

    const recentAuditEvents: PlatformAuditEventDto[] = auditEvents.map((a) => ({
      id: a.id,
      action: a.action,
      entityName: a.tenant?.displayName || a.entityType,
      description: a.reason ?? `${a.action} on ${a.entityType}`,
      occurredAt: a.occurredAt.toISOString(),
      severity:
        a.action.includes('LOCKED') || a.action.includes('PROVISION')
          ? 'info'
          : 'default',
    }));

    const data: SuperAdminDashboardDataDto = {
      kpis,
      gmvTrend,
      dailyTrend,
      paymentMix,
      paymentMixPeriod,
      healthRadar,
      opsHealth,
      planDistribution,
      cityDistribution,
      tenants: tenantFleet,
      branchSales,
      recentAuditEvents,
      businessDate: ymd(businessDate),
      period,
      fromDate: ymd(rangeStart),
      toDate: ymd(rangeEnd),
      periodLabel,
      chartGranularity: isSingleDay ? 'hour' : 'day',
    };

    return { data };
  }
}
