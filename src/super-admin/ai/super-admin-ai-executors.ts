import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  PAYMENT_BANK_LABELS,
  PAYMENT_MIX_ORDER,
  paymentChannelKey,
} from '../shared/super-admin-payments';
import { resolveAiDateWindow, round2 } from './super-admin-ai-tools';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function optUuid(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return UUID_RE.test(trimmed) ? trimmed : undefined;
}

function clampLimit(val: unknown, fallback = 25, max = 50): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * Strictly read-only Prisma query executors used by SuperAdminAiService.
 * Every query excludes credentials, PINs, auth tokens, and biometrics.
 */
@Injectable()
export class SuperAdminAiExecutors {
  constructor(private readonly prisma: PrismaService) {}

  async executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'find_restaurants':
        return this.findRestaurants(args);
      case 'get_platform_daily_summary':
        return this.getPlatformDailySummary(args);
      case 'get_restaurant_daily_sales':
        return this.getRestaurantDailySales(args);
      case 'get_payment_and_mismatch_audit':
        return this.getPaymentAndMismatchAudit(args);
      case 'get_audit_and_creation_logs':
        return this.getAuditAndCreationLogs(args);
      case 'get_cash_and_inventory_ledger_logs':
        return this.getCashAndInventoryLedgerLogs(args);
      case 'get_restaurant_inventory_and_transfers':
        return this.getRestaurantInventoryAndTransfers(args);
      case 'get_staff_orders_and_cancellations':
        return this.getStaffOrdersAndCancellations(args);
      case 'get_staff_and_hr_summary':
        return this.getStaffAndHrSummary(args);
      case 'get_system_errors_and_sync':
        return this.getSystemErrorsAndSync(args);
      default:
        return { error: `Unknown read-only tool: ${name}` };
    }
  }

  /** Accepts either a tenant UUID or a partial restaurant name. */
  private async resolveTenant(
    rawTenant?: unknown,
  ): Promise<{ id: string; displayName: string; legalName: string | null } | { error: string; candidates?: unknown[] }> {
    const raw = typeof rawTenant === 'string' ? rawTenant.trim() : '';
    if (!raw) return { error: 'tenantId or restaurant name is required.' };

    if (UUID_RE.test(raw)) {
      const t = await this.prisma.tenant.findUnique({
        where: { id: raw },
        select: { id: true, displayName: true, legalName: true },
      });
      return t ?? { error: `No restaurant found with id ${raw}.` };
    }

    const matches = await this.prisma.tenant.findMany({
      where: {
        OR: [
          { displayName: { contains: raw, mode: 'insensitive' } },
          { legalName: { contains: raw, mode: 'insensitive' } },
        ],
      },
      select: { id: true, displayName: true, legalName: true, status: true },
      take: 10,
    });

    if (matches.length === 1) return matches[0];
    const exact = matches.filter(
      (m) => m.displayName.trim().toLowerCase() === raw.toLowerCase(),
    );
    if (exact.length === 1) return exact[0];
    if (matches.length === 0) {
      return { error: `No restaurant matched "${raw}".` };
    }
    return {
      error: `Multiple restaurants match "${raw}". Ask or clarify which one.`,
      candidates: matches,
    };
  }

  private summarizePaymentChannels(
    payments: Array<{
      method: string;
      bankProvider: string | null;
      transferChannel: string | null;
      status: string;
      amount: Prisma.Decimal | number;
    }>,
  ) {
    const totals: Record<
      string,
      { amount: number; count: number; verifiedAmount: number; pendingAmount: number }
    > = {};
    let totalCollected = 0;

    for (const p of payments) {
      const key = paymentChannelKey(p);
      const amt = Number(p.amount || 0);
      totalCollected += amt;
      if (!totals[key]) {
        totals[key] = { amount: 0, count: 0, verifiedAmount: 0, pendingAmount: 0 };
      }
      totals[key].amount += amt;
      totals[key].count += 1;
      if (p.method === 'CASH' || p.status === 'VERIFIED' || p.status === 'COMPLETED' || p.status === 'SETTLED') {
        totals[key].verifiedAmount += amt;
      } else {
        totals[key].pendingAmount += amt;
      }
    }

    const orderedKeys = [
      ...PAYMENT_MIX_ORDER.filter((k) => totals[k]),
      ...Object.keys(totals).filter((k) => !PAYMENT_MIX_ORDER.includes(k)),
    ];

    return {
      totalCollectedETB: round2(totalCollected),
      channels: orderedKeys.map((key) => ({
        key,
        label: PAYMENT_BANK_LABELS[key] || key.toUpperCase(),
        amountETB: round2(totals[key].amount),
        transactions: totals[key].count,
        settledOrVerifiedETB: round2(totals[key].verifiedAmount),
        pendingVerificationETB: round2(totals[key].pendingAmount),
        sharePct: totalCollected > 0 ? round2((totals[key].amount / totalCollected) * 100) : 0,
      })),
    };
  }

  async findRestaurants(args: Record<string, unknown>) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const statusRaw = typeof args.status === 'string' ? args.status.trim().toUpperCase() : 'ALL';

    const tenants = await this.prisma.tenant.findMany({
      where: {
        ...(statusRaw === 'ACTIVE' || statusRaw === 'SUSPENDED' ? { status: statusRaw } : {}),
        ...(query
          ? {
              OR: [
                { displayName: { contains: query, mode: 'insensitive' } },
                { legalName: { contains: query, mode: 'insensitive' } },
                { branches: { some: { name: { contains: query, mode: 'insensitive' } } } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        displayName: true,
        legalName: true,
        status: true,
        defaultTimezone: true,
        createdAt: true,
        branches: {
          select: {
            id: true,
            name: true,
            displayCode: true,
            status: true,
            serviceMode: true,
          },
          orderBy: { name: 'asc' },
        },
        subscriptions: {
          where: { subscriptionStatus: 'ACTIVE' },
          select: { plan: { select: { code: true, name: true } } },
          take: 1,
        },
      },
      orderBy: [{ displayName: 'asc' }],
      take: 50,
    });

    return {
      count: tenants.length,
      restaurants: tenants.map((t) => ({
        tenantId: t.id,
        name: t.displayName,
        legalName: t.legalName,
        status: t.status,
        plan: t.subscriptions[0]?.plan?.name ?? null,
        createdAt: t.createdAt.toISOString(),
        branches: t.branches.map((b) => ({
          branchId: b.id,
          name: b.name,
          code: b.displayCode,
          status: b.status,
          serviceMode: b.serviceMode,
        })),
      })),
    };
  }

  async getPlatformDailySummary(args: Record<string, unknown>) {
    const win = resolveAiDateWindow(
      args.date as string | undefined,
      args.endDate as string | undefined,
      true,
    )!;
    const bRange = { gte: win.startBusinessDate, lte: win.endBusinessDate };

    const [tenants, bills, payments, closes, reconciliations, butchery, openErrors] =
      await Promise.all([
        this.prisma.tenant.findMany({
          select: { id: true, displayName: true, status: true },
          orderBy: { displayName: 'asc' },
        }),
        this.prisma.bill.findMany({
          where: { businessDate: bRange },
          select: { tenantId: true, status: true, totalAmount: true },
        }),
        this.prisma.payment.findMany({
          where: {
            businessDate: bRange,
            status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] },
          },
          select: {
            tenantId: true,
            method: true,
            bankProvider: true,
            transferChannel: true,
            status: true,
            amount: true,
          },
        }),
        this.prisma.operationalDailyClose.findMany({
          where: { businessDate: bRange },
          select: {
            tenantId: true,
            branch: { select: { name: true } },
            businessDate: true,
            status: true,
            netBilledSales: true,
            cashSales: true,
            verifiedTransferSales: true,
            pendingTransferAmount: true,
            suspiciousTransferAmount: true,
            cashierVariance: true,
            undroppedWaiterCash: true,
          },
        }),
        this.prisma.cashierReconciliation.findMany({
          where: { businessDate: bRange },
          select: {
            tenantId: true,
            varianceAmount: true,
            status: true,
          },
        }),
        this.prisma.butcherySale.findMany({
          where: { businessDate: bRange, status: 'APPROVED' },
          select: { tenantId: true, totalAmount: true },
        }),
        this.prisma.systemErrorEvent.count({ where: { status: 'OPEN' } }),
      ]);

    const tenantMap = new Map(tenants.map((t) => [t.id, t]));
    const byTenant = new Map<
      string,
      {
        paidSales: number;
        pendingSales: number;
        butcherySales: number;
        paidBillsCount: number;
        payments: typeof payments;
        variances: number;
      }
    >();

    for (const t of tenants) {
      byTenant.set(t.id, {
        paidSales: 0,
        pendingSales: 0,
        butcherySales: 0,
        paidBillsCount: 0,
        payments: [],
        variances: 0,
      });
    }

    for (const b of bills) {
      const bucket = byTenant.get(b.tenantId);
      if (!bucket) continue;
      const amt = Number(b.totalAmount || 0);
      if (b.status === 'PAID' || b.status === 'CLOSED') {
        bucket.paidSales += amt;
        bucket.paidBillsCount += 1;
      } else if (b.status === 'GENERATED' || b.status === 'PAYMENT_PENDING') {
        bucket.pendingSales += amt;
      }
    }

    for (const s of butchery) {
      const bucket = byTenant.get(s.tenantId);
      if (bucket) bucket.butcherySales += Number(s.totalAmount || 0);
    }

    for (const p of payments) {
      const bucket = byTenant.get(p.tenantId);
      if (bucket) bucket.payments.push(p);
    }

    for (const r of reconciliations) {
      const bucket = byTenant.get(r.tenantId);
      if (bucket) bucket.variances += Number(r.varianceAmount || 0);
    }

    const platformPayments = this.summarizePaymentChannels(payments);
    const flaggedCloses = closes.filter(
      (c) =>
        Math.abs(Number(c.cashierVariance || 0)) > 0.01 ||
        Number(c.undroppedWaiterCash || 0) > 0.01 ||
        Number(c.pendingTransferAmount || 0) > 0.01 ||
        Number(c.suspiciousTransferAmount || 0) > 0.01,
    );

    return {
      dateRange: { from: win.startYmd, to: win.endYmd },
      platformPaymentMix: platformPayments,
      openSystemErrorsCount: openErrors,
      restaurants: tenants.map((t) => {
        const b = byTenant.get(t.id)!;
        const mix = this.summarizePaymentChannels(b.payments);
        const telebirr =
          mix.channels.find((c) => c.key === 'telebirr')?.amountETB ?? 0;
        const cash = mix.channels.find((c) => c.key === 'cash')?.amountETB ?? 0;
        return {
          tenantId: t.id,
          name: t.displayName,
          status: t.status,
          paidBillSalesETB: round2(b.paidSales),
          butcherySalesETB: round2(b.butcherySales),
          pendingBillsETB: round2(b.pendingSales),
          paidBillsCount: b.paidBillsCount,
          collectedCashETB: cash,
          collectedTelebirrETB: telebirr,
          totalCollectedETB: mix.totalCollectedETB,
          cashierVarianceTotalETB: round2(b.variances),
        };
      }),
      dailyCloseMismatches: flaggedCloses.map((c) => ({
        tenantName: tenantMap.get(c.tenantId)?.displayName ?? c.tenantId,
        branchName: c.branch.name,
        businessDate: c.businessDate.toISOString().slice(0, 10),
        status: c.status,
        cashSalesETB: round2(c.cashSales),
        verifiedTransferSalesETB: round2(c.verifiedTransferSales),
        pendingTransferETB: round2(c.pendingTransferAmount),
        suspiciousTransferETB: round2(c.suspiciousTransferAmount),
        cashierVarianceETB: round2(c.cashierVariance),
        undroppedWaiterCashETB: round2(c.undroppedWaiterCash),
      })),
    };
  }

  async getRestaurantDailySales(args: Record<string, unknown>) {
    const resolved = await this.resolveTenant(args.tenantId);
    if ('error' in resolved) return resolved;

    const branchId = optUuid(args.branchId);
    const win = resolveAiDateWindow(
      args.date as string | undefined,
      args.endDate as string | undefined,
      true,
    )!;
    const bRange = { gte: win.startBusinessDate, lte: win.endBusinessDate };
    const scope = { tenantId: resolved.id, ...(branchId ? { branchId } : {}) };

    const [branches, bills, outsideOrders, butcherySales, roomCharges, topBillLines] =
      await Promise.all([
        this.prisma.branch.findMany({
          where: { tenantId: resolved.id, ...(branchId ? { id: branchId } : {}) },
          select: { id: true, name: true, displayCode: true },
        }),
        this.prisma.bill.findMany({
          where: { ...scope, businessDate: bRange },
          select: {
            branchId: true,
            billNumber: true,
            status: true,
            subtotalAmount: true,
            cancelledAmount: true,
            totalAmount: true,
            amountPaid: true,
          },
        }),
        this.prisma.outsideOrder.findMany({
          where: { ...scope, businessDate: bRange },
          select: { id: true, branchId: true, status: true, destinationType: true },
        }),
        this.prisma.butcherySale.findMany({
          where: { ...scope, businessDate: bRange },
          select: {
            branchId: true,
            status: true,
            totalAmount: true,
            paymentMethod: true,
            transferChannel: true,
          },
        }),
        this.prisma.roomFolioCharge.findMany({
          where: { ...scope, businessDate: bRange, voidedAt: null },
          select: { branchId: true, chargeType: true, totalAmount: true },
        }),
        this.prisma.billLine.groupBy({
          by: ['itemNameSnapshot'],
          where: {
            tenantId: resolved.id,
            chargeStatus: 'CHARGED',
            bill: {
              ...scope,
              businessDate: bRange,
              status: { in: ['PAID', 'CLOSED', 'GENERATED', 'PAYMENT_PENDING'] },
            },
          },
          _sum: { quantity: true, lineTotal: true },
          orderBy: { _sum: { lineTotal: 'desc' } },
          take: 15,
        }),
      ]);

    const branchMap = new Map(branches.map((b) => [b.id, b.name]));
    const perBranch = new Map<
      string,
      {
        paidSales: number;
        amountCollectedOnBills: number;
        pendingSales: number;
        cancelledValue: number;
        paidCount: number;
        pendingCount: number;
        butcheryApproved: number;
        roomFolioCharges: number;
      }
    >();

    for (const b of branches) {
      perBranch.set(b.id, {
        paidSales: 0,
        amountCollectedOnBills: 0,
        pendingSales: 0,
        cancelledValue: 0,
        paidCount: 0,
        pendingCount: 0,
        butcheryApproved: 0,
        roomFolioCharges: 0,
      });
    }

    for (const bill of bills) {
      const row = perBranch.get(bill.branchId);
      if (!row) continue;
      const total = Number(bill.totalAmount || 0);
      row.cancelledValue += Number(bill.cancelledAmount || 0);
      row.amountCollectedOnBills += Number(bill.amountPaid || 0);
      if (bill.status === 'PAID' || bill.status === 'CLOSED') {
        row.paidSales += total;
        row.paidCount += 1;
      } else if (bill.status === 'GENERATED' || bill.status === 'PAYMENT_PENDING') {
        row.pendingSales += total;
        row.pendingCount += 1;
      }
    }

    for (const sale of butcherySales) {
      const row = perBranch.get(sale.branchId);
      if (row && sale.status === 'APPROVED') {
        row.butcheryApproved += Number(sale.totalAmount || 0);
      }
    }

    for (const charge of roomCharges) {
      const row = perBranch.get(charge.branchId);
      if (row) row.roomFolioCharges += Number(charge.totalAmount || 0);
    }

    let totalPaid = 0;
    let totalPending = 0;
    let totalCancelled = 0;
    let totalButchery = 0;
    let totalRoomCharges = 0;

    const branchBreakdown = branches.map((br) => {
      const row = perBranch.get(br.id)!;
      totalPaid += row.paidSales;
      totalPending += row.pendingSales;
      totalCancelled += row.cancelledValue;
      totalButchery += row.butcheryApproved;
      totalRoomCharges += row.roomFolioCharges;
      return {
        branchId: br.id,
        branchName: br.name,
        paidBillsRevenueETB: round2(row.paidSales),
        paidBillsCount: row.paidCount,
        pendingAwaitingPaymentETB: round2(row.pendingSales),
        pendingBillsCount: row.pendingCount,
        cancelledAmountETB: round2(row.cancelledValue),
        butcherySalesETB: round2(row.butcheryApproved),
        roomFolioChargesETB: round2(row.roomFolioCharges),
      };
    });

    return {
      restaurant: { tenantId: resolved.id, name: resolved.displayName },
      dateRange: { from: win.startYmd, to: win.endYmd },
      totals: {
        paidBillsRevenueETB: round2(totalPaid),
        butcherySalesETB: round2(totalButchery),
        roomFolioChargesETB: round2(totalRoomCharges),
        combinedCompletedSalesETB: round2(totalPaid + totalButchery),
        pendingUnpaidBillsETB: round2(totalPending),
        cancelledItemsValueETB: round2(totalCancelled),
        outsideOrdersCount: outsideOrders.length,
      },
      branches: branchBreakdown,
      topItemsSold: topBillLines.map((l) => ({
        itemName: l.itemNameSnapshot,
        quantitySold: l._sum.quantity || 0,
        revenueETB: round2(l._sum.lineTotal),
      })),
      pendingBillNumbers: bills
        .filter((b) => b.status === 'GENERATED' || b.status === 'PAYMENT_PENDING')
        .slice(0, 20)
        .map((b) => ({
          branch: branchMap.get(b.branchId) ?? b.branchId,
          billNumber: b.billNumber,
          totalAmountETB: round2(b.totalAmount),
          amountPaidETB: round2(b.amountPaid),
          status: b.status,
        })),
    };
  }

  async getPaymentAndMismatchAudit(args: Record<string, unknown>) {
    const resolved = await this.resolveTenant(args.tenantId);
    if ('error' in resolved) return resolved;

    const branchId = optUuid(args.branchId);
    const win = resolveAiDateWindow(
      args.date as string | undefined,
      args.endDate as string | undefined,
      true,
    )!;
    const bRange = { gte: win.startBusinessDate, lte: win.endBusinessDate };
    const scope = { tenantId: resolved.id, ...(branchId ? { branchId } : {}) };

    const [
      payments,
      roomPayments,
      butcherySales,
      dailyCloses,
      reconciliations,
      cashDrops,
      cashDisputes,
      expenses,
      billReopens,
    ] = await Promise.all([
      this.prisma.payment.findMany({
        where: {
          ...scope,
          businessDate: bRange,
          status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] },
        },
        select: {
          id: true,
          businessDate: true,
          method: true,
          bankProvider: true,
          transferChannel: true,
          status: true,
          amount: true,
          branch: { select: { name: true } },
          bill: { select: { billNumber: true } },
          collector: { select: { employeeDisplayName: true } },
          receipt: { select: { id: true, capturedAt: true } },
        },
      }),
      this.prisma.roomStayPayment.findMany({
        where: { ...scope, businessDate: bRange, voidedAt: null },
        select: {
          method: true,
          bankProvider: true,
          amount: true,
          paymentStage: true,
        },
      }),
      this.prisma.butcherySale.findMany({
        where: { ...scope, businessDate: bRange, status: 'APPROVED' },
        select: { paymentMethod: true, transferChannel: true, totalAmount: true },
      }),
      this.prisma.operationalDailyClose.findMany({
        where: { ...scope, businessDate: bRange },
        select: {
          businessDate: true,
          status: true,
          branch: { select: { name: true } },
          grossOrderValue: true,
          cancelledValue: true,
          netBilledSales: true,
          cashSales: true,
          verifiedTransferSales: true,
          pendingTransferAmount: true,
          suspiciousTransferAmount: true,
          cashierExpectedCash: true,
          cashierCountedCash: true,
          cashierVariance: true,
          undroppedWaiterCash: true,
          blockingIssuesJson: true,
        },
        orderBy: { businessDate: 'desc' },
      }),
      this.prisma.cashierReconciliation.findMany({
        where: { ...scope, businessDate: bRange },
        select: {
          businessDate: true,
          branch: { select: { name: true } },
          expectedCashAmount: true,
          countedCashAmount: true,
          varianceAmount: true,
          cashierComment: true,
          status: true,
        },
        orderBy: { submittedAt: 'desc' },
      }),
      this.prisma.cashDrop.findMany({
        where: { ...scope, businessDate: bRange },
        select: {
          businessDate: true,
          declaredAmount: true,
          countedAmount: true,
          status: true,
          waiter: { select: { employeeDisplayName: true } },
        },
        take: 30,
      }),
      this.prisma.cashDropDispute.findMany({
        where: {
          ...scope,
          cashDrop: { businessDate: bRange },
        },
        select: {
          declaredAmount: true,
          countedAmount: true,
          variance: true,
          waiterComment: true,
          cashierComment: true,
          status: true,
          resolutionAmount: true,
          resolutionNote: true,
        },
      }),
      this.prisma.manualFinanceEntry.findMany({
        where: { ...scope, businessDate: bRange, status: 'POSTED' },
        select: {
          direction: true,
          label: true,
          amount: true,
          settledVia: true,
          counterparty: true,
        },
      }),
      this.prisma.billReopenRequest.findMany({
        where: {
          ...scope,
          requestedAt: { gte: win.startInstant, lte: win.endInstant },
        },
        select: {
          reason: true,
          status: true,
          bill: { select: { billNumber: true, totalAmount: true } },
        },
        take: 20,
      }),
    ]);

    const billPaymentSummary = this.summarizePaymentChannels(payments);

    const roomMapped = roomPayments.map((r) => ({
      method: r.method,
      bankProvider: r.bankProvider,
      transferChannel: r.bankProvider,
      status: 'COMPLETED',
      amount: r.amount,
    }));
    const butcheryMapped = butcherySales.map((b) => ({
      method: b.paymentMethod,
      bankProvider: b.transferChannel,
      transferChannel: b.transferChannel,
      status: 'COMPLETED',
      amount: b.totalAmount,
    }));
    const combinedPaymentSummary = this.summarizePaymentChannels([
      ...payments,
      ...roomMapped,
      ...butcheryMapped,
    ]);

    const unverifiedTransfers = payments.filter(
      (p) => p.method !== 'CASH' && p.status !== 'VERIFIED' && p.status !== 'COMPLETED' && p.status !== 'SETTLED',
    );

    const cashDropsExpected = cashDrops.reduce((s, d) => s + Number(d.declaredAmount || 0), 0);
    const cashDropsCounted = cashDrops.reduce((s, d) => s + Number(d.countedAmount || 0), 0);

    return {
      restaurant: { tenantId: resolved.id, name: resolved.displayName },
      dateRange: { from: win.startYmd, to: win.endYmd },
      billPaymentsByChannel: billPaymentSummary,
      allSourcesPaymentsByChannel: combinedPaymentSummary,
      dailyCloses: dailyCloses.map((c) => ({
        branch: c.branch.name,
        businessDate: c.businessDate.toISOString().slice(0, 10),
        status: c.status,
        netBilledSalesETB: round2(c.netBilledSales),
        cashSalesETB: round2(c.cashSales),
        verifiedTransferSalesETB: round2(c.verifiedTransferSales),
        pendingTransferETB: round2(c.pendingTransferAmount),
        suspiciousTransferETB: round2(c.suspiciousTransferAmount),
        cashierExpectedCashETB: round2(c.cashierExpectedCash),
        cashierCountedCashETB: round2(c.cashierCountedCash),
        cashierVarianceETB: round2(c.cashierVariance),
        undroppedWaiterCashETB: round2(c.undroppedWaiterCash),
        blockingIssues: c.blockingIssuesJson,
      })),
      cashierReconciliations: reconciliations.map((r) => ({
        branch: r.branch.name,
        businessDate: r.businessDate.toISOString().slice(0, 10),
        expectedCashETB: round2(r.expectedCashAmount),
        countedCashETB: round2(r.countedCashAmount),
        varianceETB: round2(r.varianceAmount),
        discrepancyType:
          Number(r.varianceAmount || 0) < 0
            ? 'SHORTAGE'
            : Number(r.varianceAmount || 0) > 0
              ? 'OVERAGE'
              : 'BALANCED',
        comment: r.cashierComment,
        status: r.status,
      })),
      cashDropsSummary: {
        dropCount: cashDrops.length,
        declaredTotalETB: round2(cashDropsExpected),
        countedTotalETB: round2(cashDropsCounted),
        openOrResolvedDisputes: cashDisputes.map((d) => ({
          declaredETB: round2(d.declaredAmount),
          countedETB: round2(d.countedAmount),
          varianceETB: round2(d.variance),
          status: d.status,
          waiterComment: d.waiterComment,
          cashierComment: d.cashierComment,
          resolutionNote: d.resolutionNote,
        })),
      },
      unverifiedOrPendingTransfers: unverifiedTransfers.slice(0, 20).map((p) => ({
        channel: PAYMENT_BANK_LABELS[paymentChannelKey(p)] || p.bankProvider || p.method,
        amountETB: round2(p.amount),
        status: p.status,
        hasReceiptPhoto: Boolean(p.receipt),
        billNumber: p.bill.billNumber,
        branch: p.branch.name,
        collector: p.collector.employeeDisplayName,
      })),
      manualFinanceEntries: expenses.map((e) => ({
        direction: e.direction,
        label: e.label,
        amountETB: round2(e.amount),
        settledVia: e.settledVia,
        counterparty: e.counterparty,
      })),
      billReopenRequests: billReopens.map((r) => ({
        billNumber: r.bill.billNumber,
        billTotalETB: round2(r.bill.totalAmount),
        reason: r.reason,
        status: r.status,
      })),
    };
  }

  async getAuditAndCreationLogs(args: Record<string, unknown>) {
    let tenantId: string | undefined;
    if (args.tenantId) {
      const resolved = await this.resolveTenant(args.tenantId);
      if ('error' in resolved) return resolved;
      tenantId = resolved.id;
    }

    const win = resolveAiDateWindow(
      args.date as string | undefined,
      args.endDate as string | undefined,
      false,
    );
    const limit = clampLimit(args.limit, 25, 50);
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const entityType = typeof args.entityType === 'string' ? args.entityType.trim() : '';
    const search = typeof args.search === 'string' ? args.search.trim() : '';

    const instantRange = win
      ? { gte: win.startInstant, lte: win.endInstant }
      : undefined;

    const auditWhere: Prisma.AuditEventWhereInput = {
      ...(tenantId ? { tenantId } : {}),
      ...(action ? { action: { contains: action, mode: 'insensitive' } } : {}),
      ...(entityType
        ? { entityType: { contains: entityType, mode: 'insensitive' } }
        : {}),
      ...(instantRange ? { occurredAt: instantRange } : {}),
      ...(search
        ? {
            OR: [
              { action: { contains: search, mode: 'insensitive' } },
              { entityType: { contains: search, mode: 'insensitive' } },
              { reason: { contains: search, mode: 'insensitive' } },
              { actorUser: { displayName: { contains: search, mode: 'insensitive' } } },
              { actorStaff: { employeeDisplayName: { contains: search, mode: 'insensitive' } } },
              { tenant: { displayName: { contains: search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const [auditEvents, recentMenuItems, recentIngredients, recentStaff, recentTenants] =
      await Promise.all([
        this.prisma.auditEvent.findMany({
          where: auditWhere,
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          take: limit,
          select: {
            occurredAt: true,
            action: true,
            entityType: true,
            entityId: true,
            reason: true,
            actorPlatformRole: true,
            actorRestaurantRole: true,
            previousStateJson: true,
            newStateJson: true,
            metadataJson: true,
            tenant: { select: { displayName: true } },
            branch: { select: { name: true } },
            actorUser: { select: { displayName: true, email: true } },
            actorStaff: { select: { employeeDisplayName: true } },
          },
        }),
        this.prisma.menuItem.findMany({
          where: {
            ...(tenantId ? { tenantId } : {}),
            ...(instantRange ? { createdAt: instantRange } : {}),
            ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: {
            name: true,
            currentPrice: true,
            status: true,
            createdAt: true,
            tenant: { select: { displayName: true } },
            station: { select: { name: true } },
          },
        }),
        this.prisma.inventoryIngredient.findMany({
          where: {
            ...(tenantId ? { tenantId } : {}),
            ...(instantRange ? { createdAt: instantRange } : {}),
            ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: {
            name: true,
            unit: true,
            itemKind: true,
            createdAt: true,
            tenant: { select: { displayName: true } },
            branch: { select: { name: true } },
          },
        }),
        this.prisma.tenantStaffMembership.findMany({
          where: {
            ...(tenantId ? { tenantId } : {}),
            ...(instantRange ? { createdAt: instantRange } : {}),
            ...(search
              ? { employeeDisplayName: { contains: search, mode: 'insensitive' } }
              : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: {
            employeeDisplayName: true,
            status: true,
            createdAt: true,
            tenant: { select: { displayName: true } },
            roleAssignments: {
              where: { status: 'ACTIVE' },
              select: { role: { select: { code: true } } },
            },
          },
        }),
        !tenantId
          ? this.prisma.tenant.findMany({
              where: {
                ...(instantRange ? { createdAt: instantRange } : {}),
                ...(search
                  ? { displayName: { contains: search, mode: 'insensitive' } }
                  : {}),
              },
              orderBy: { createdAt: 'desc' },
              take: 10,
              select: {
                id: true,
                displayName: true,
                status: true,
                createdAt: true,
              },
            })
          : Promise.resolve([]),
      ]);

    return {
      dateRange: win ? { from: win.startYmd, to: win.endYmd } : 'recent',
      auditEvents: auditEvents.map((e) => ({
        occurredAt: e.occurredAt.toISOString(),
        restaurant: e.tenant?.displayName ?? 'Platform',
        branch: e.branch?.name ?? null,
        actor:
          e.actorStaff?.employeeDisplayName ||
          e.actorUser?.displayName ||
          e.actorUser?.email ||
          'System',
        actorRole: e.actorPlatformRole || e.actorRestaurantRole || null,
        action: e.action,
        entityType: e.entityType,
        entityId: e.entityId,
        reason: e.reason,
        metadata: e.metadataJson ?? null,
      })),
      recentEntityCreations: {
        menuItemsCreated: recentMenuItems.map((m) => ({
          restaurant: m.tenant.displayName,
          name: m.name,
          priceETB: round2(m.currentPrice),
          station: m.station?.name ?? 'Packaging',
          status: m.status,
          createdAt: m.createdAt.toISOString(),
        })),
        ingredientsCreated: recentIngredients.map((i) => ({
          restaurant: i.tenant.displayName,
          branch: i.branch?.name ?? 'Tenant Catalog',
          name: i.name,
          unit: i.unit,
          kind: i.itemKind,
          createdAt: i.createdAt.toISOString(),
        })),
        staffAdded: recentStaff.map((s) => ({
          restaurant: s.tenant.displayName,
          name: s.employeeDisplayName,
          roles: s.roleAssignments.map((r) => r.role.code),
          status: s.status,
          createdAt: s.createdAt.toISOString(),
        })),
        restaurantsCreated: recentTenants.map((t) => ({
          tenantId: t.id,
          name: t.displayName,
          status: t.status,
          createdAt: t.createdAt.toISOString(),
        })),
      },
    };
  }

  async getCashAndInventoryLedgerLogs(args: Record<string, unknown>) {
    const resolved = await this.resolveTenant(args.tenantId);
    if ('error' in resolved) return resolved;

    const ledgerType =
      typeof args.ledgerType === 'string' ? args.ledgerType.toLowerCase() : 'both';
    const limit = clampLimit(args.limit, 25, 50);
    const win = resolveAiDateWindow(
      args.date as string | undefined,
      args.endDate as string | undefined,
      false,
    );

    const [inventoryEntries, cashEntries] = await Promise.all([
      ledgerType === 'both' || ledgerType === 'inventory'
        ? this.prisma.inventoryLedgerEntry.findMany({
            where: {
              tenantId: resolved.id,
              ...(win
                ? { createdAt: { gte: win.startInstant, lte: win.endInstant } }
                : {}),
            },
            orderBy: { createdAt: 'desc' },
            take: limit,
            select: {
              createdAt: true,
              entryType: true,
              quantityDelta: true,
              unitCostSnapshot: true,
              note: true,
              supplierNote: true,
              invoiceRef: true,
              ingredient: { select: { name: true, unit: true } },
              location: { select: { name: true } },
              branch: { select: { name: true } },
              createdBy: { select: { employeeDisplayName: true } },
            },
          })
        : Promise.resolve([]),
      ledgerType === 'both' || ledgerType === 'cash'
        ? this.prisma.cashLedgerEntry.findMany({
            where: {
              tenantId: resolved.id,
              ...(win
                ? {
                    businessDate: {
                      gte: win.startBusinessDate,
                      lte: win.endBusinessDate,
                    },
                  }
                : {}),
            },
            orderBy: { createdAt: 'desc' },
            take: limit,
            select: {
              createdAt: true,
              businessDate: true,
              holderType: true,
              entryType: true,
              amountDelta: true,
              sourceType: true,
              branch: { select: { name: true } },
              createdBy: { select: { employeeDisplayName: true } },
            },
          })
        : Promise.resolve([]),
    ]);

    return {
      restaurant: { tenantId: resolved.id, name: resolved.displayName },
      inventoryLedger: inventoryEntries.map((e) => ({
        createdAt: e.createdAt.toISOString(),
        branch: e.branch?.name ?? null,
        location: e.location?.name ?? null,
        ingredient: e.ingredient.name,
        unit: e.ingredient.unit,
        entryType: e.entryType,
        quantityDelta: Number(e.quantityDelta),
        unitCostETB: e.unitCostSnapshot != null ? round2(e.unitCostSnapshot) : null,
        note: e.note || e.supplierNote || null,
        invoiceRef: e.invoiceRef,
        createdBy: e.createdBy?.employeeDisplayName ?? 'System',
      })),
      cashLedger: cashEntries.map((c) => ({
        createdAt: c.createdAt.toISOString(),
        businessDate: c.businessDate.toISOString().slice(0, 10),
        branch: c.branch.name,
        holderType: c.holderType,
        entryType: c.entryType,
        amountDeltaETB: round2(c.amountDelta),
        sourceType: c.sourceType,
        createdBy: c.createdBy?.employeeDisplayName ?? 'System',
      })),
    };
  }

  async getRestaurantInventoryAndTransfers(args: Record<string, unknown>) {
    const resolved = await this.resolveTenant(args.tenantId);
    if ('error' in resolved) return resolved;

    const branchId = optUuid(args.branchId);
    const lowStockOnly = Boolean(args.lowStockOnly);
    const negativeOnly = Boolean(args.negativeOnly);

    const [balances, pendingTransfers, pendingSupplyRequests, countSessions] =
      await Promise.all([
        this.prisma.inventoryStockBalance.findMany({
          where: {
            tenantId: resolved.id,
            ...(branchId ? { branchId } : {}),
            ...(negativeOnly ? { onHandQty: { lt: 0 } } : {}),
          },
          select: {
            onHandQty: true,
            branch: { select: { name: true } },
            location: { select: { name: true, type: true } },
            ingredient: { select: { name: true, unit: true, parLevel: true } },
          },
          orderBy: { onHandQty: 'asc' },
          take: 100,
        }),
        this.prisma.inventoryTransfer.findMany({
          where: {
            tenantId: resolved.id,
            status: { in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'IN_TRANSIT', 'ARRIVED'] },
          },
          select: {
            id: true,
            status: true,
            createdAt: true,
            fromLocation: { select: { name: true } },
            toLocation: { select: { name: true } },
            lines: { select: { ingredient: { select: { name: true, unit: true } }, quantitySent: true, unitSent: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 15,
        }),
        this.prisma.inventorySupplyRequest.findMany({
          where: {
            tenantId: resolved.id,
            status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED'] },
          },
          select: {
            status: true,
            createdAt: true,
            fromLocation: { select: { name: true } },
            toLocation: { select: { name: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 15,
        }),
        this.prisma.inventoryCountSession.findMany({
          where: { tenantId: resolved.id, ...(branchId ? { branchId } : {}) },
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: {
            status: true,
            createdAt: true,
            branch: { select: { name: true } },
            location: { select: { name: true } },
          },
        }),
      ]);

    const mapped = balances
      .map((b) => {
        const qty = Number(b.onHandQty || 0);
        const par = Number(b.ingredient.parLevel || 0);
        return {
          ingredient: b.ingredient.name,
          unit: b.ingredient.unit,
          location: b.location?.name || b.branch?.name || 'Store',
          locationType: b.location?.type ?? null,
          onHandQty: qty,
          parLevel: par,
          isNegative: qty < 0,
          isLowStock: par > 0 && qty <= par,
        };
      })
      .filter((row) => (!lowStockOnly || row.isLowStock));

    return {
      restaurant: { tenantId: resolved.id, name: resolved.displayName },
      negativeBalancesCount: mapped.filter((m) => m.isNegative).length,
      lowStockCount: mapped.filter((m) => m.isLowStock).length,
      stockRows: mapped.slice(0, 50),
      pendingTransfers: pendingTransfers.map((tr) => ({
        status: tr.status,
        from: tr.fromLocation.name,
        to: tr.toLocation.name,
        createdAt: tr.createdAt.toISOString(),
        items: tr.lines.map(
          (l) => `${l.ingredient.name} (${Number(l.quantitySent)} ${l.unitSent || l.ingredient.unit})`,
        ),
      })),
      pendingSupplyRequests: pendingSupplyRequests.map((sr) => ({
        status: sr.status,
        from: sr.fromLocation.name,
        to: sr.toLocation.name,
        createdAt: sr.createdAt.toISOString(),
      })),
      recentCountSessions: countSessions.map((cs) => ({
        branch: cs.branch.name,
        location: cs.location?.name ?? null,
        status: cs.status,
        createdAt: cs.createdAt.toISOString(),
      })),
    };
  }

  async getStaffOrdersAndCancellations(args: Record<string, unknown>) {
    const resolved = await this.resolveTenant(args.tenantId);
    if ('error' in resolved) return resolved;

    const branchId = optUuid(args.branchId);
    const win = resolveAiDateWindow(
      args.date as string | undefined,
      args.endDate as string | undefined,
      true,
    )!;
    const scope = { tenantId: resolved.id, ...(branchId ? { branchId } : {}) };
    const tRange = { gte: win.startInstant, lte: win.endInstant };

    const [cancellations, orderChanges, exceptions, feedback] = await Promise.all([
      this.prisma.cancellationRequest.findMany({
        where: { ...scope, requestedAt: tRange },
        orderBy: { requestedAt: 'desc' },
        take: 25,
        select: {
          status: true,
          reason: true,
          decisionReason: true,
          requestedAt: true,
          requestedBy: { select: { employeeDisplayName: true } },
          decidedBy: { select: { employeeDisplayName: true } },
          orderItem: {
            select: { itemNameSnapshot: true, quantity: true, unitPriceSnapshot: true },
          },
        },
      }),
      this.prisma.orderChangeRequest.findMany({
        where: { ...scope, requestedAt: tRange },
        orderBy: { requestedAt: 'desc' },
        take: 20,
        select: {
          status: true,
          reason: true,
          requestedAt: true,
          requestedBy: { select: { employeeDisplayName: true } },
          orderItem: { select: { itemNameSnapshot: true } },
        },
      }),
      this.prisma.productionException.findMany({
        where: { ...scope, createdAt: tRange },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          reasonCode: true,
          reasonDetail: true,
          status: true,
          station: { select: { name: true } },
          orderItem: { select: { itemNameSnapshot: true, quantity: true } },
        },
      }),
      this.prisma.customerFeedback.findMany({
        where: { ...scope },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: {
          rating: true,
          comment: true,
          customerName: true,
          source: true,
          createdAt: true,
        },
      }),
    ]);

    return {
      restaurant: { tenantId: resolved.id, name: resolved.displayName },
      dateRange: { from: win.startYmd, to: win.endYmd },
      cancellations: cancellations.map((c) => ({
        dish: c.orderItem.itemNameSnapshot,
        qty: c.orderItem.quantity,
        estimatedValueETB: round2(Number(c.orderItem.unitPriceSnapshot || 0) * c.orderItem.quantity),
        status: c.status,
        reason: c.reason,
        requestedBy: c.requestedBy.employeeDisplayName,
        decidedBy: c.decidedBy?.employeeDisplayName ?? null,
        at: c.requestedAt.toISOString(),
      })),
      orderChanges: orderChanges.map((oc) => ({
        item: oc.orderItem.itemNameSnapshot,
        status: oc.status,
        reason: oc.reason,
        requestedBy: oc.requestedBy.employeeDisplayName,
        at: oc.requestedAt.toISOString(),
      })),
      productionExceptions: exceptions.map((ex) => ({
        station: ex.station.name,
        item: ex.orderItem.itemNameSnapshot,
        qty: ex.orderItem.quantity,
        code: ex.reasonCode,
        detail: ex.reasonDetail,
        status: ex.status,
      })),
      recentFeedback: feedback.map((f) => ({
        rating: f.rating,
        comment: f.comment,
        guest: f.customerName,
        source: f.source,
        date: f.createdAt.toISOString().slice(0, 10),
      })),
    };
  }

  async getStaffAndHrSummary(args: Record<string, unknown>) {
    const resolved = await this.resolveTenant(args.tenantId);
    if ('error' in resolved) return resolved;

    const branchId = optUuid(args.branchId);

    const [memberships, shifts, leaveRequests, advances, payrollRuns] =
      await Promise.all([
        this.prisma.tenantStaffMembership.findMany({
          where: {
            tenantId: resolved.id,
            status: 'ACTIVE',
            ...(branchId
              ? { branchAssignments: { some: { branchId, status: 'ACTIVE' } } }
              : {}),
          },
          select: {
            employeeDisplayName: true,
            jobTitle: true,
            roleAssignments: {
              where: { status: 'ACTIVE' },
              select: { role: { select: { code: true } } },
            },
            branchAssignments: {
              where: { status: 'ACTIVE' },
              select: { branch: { select: { name: true } } },
            },
          },
          orderBy: { employeeDisplayName: 'asc' },
          take: 60,
        }),
        this.prisma.shiftSession.findMany({
          where: {
            tenantId: resolved.id,
            ...(branchId ? { branchId } : {}),
          },
          orderBy: { clockInAt: 'desc' },
          take: 20,
          select: {
            state: true,
            clockInAt: true,
            clockOutAt: true,
            lateByMinutes: true,
            branch: { select: { name: true } },
            membership: { select: { employeeDisplayName: true } },
          },
        }),
        this.prisma.staffLeaveRequest.findMany({
          where: { tenantId: resolved.id, ...(branchId ? { branchId } : {}) },
          orderBy: { createdAt: 'desc' },
          take: 15,
          select: {
            status: true,
            days: true,
            startDate: true,
            endDate: true,
            reason: true,
            membership: { select: { employeeDisplayName: true } },
          },
        }),
        this.prisma.staffAdvance.findMany({
          where: {
            tenantId: resolved.id,
            status: 'OPEN',
            ...(branchId ? { branchId } : {}),
          },
          select: {
            amount: true,
            payMethod: true,
            givenDate: true,
            membership: { select: { employeeDisplayName: true } },
          },
          take: 20,
        }),
        this.prisma.payrollRun.findMany({
          where: { tenantId: resolved.id, ...(branchId ? { branchId } : {}) },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: {
            label: true,
            status: true,
            periodStart: true,
            periodEnd: true,
            totalNet: true,
          },
        }),
      ]);

    return {
      restaurant: { tenantId: resolved.id, name: resolved.displayName },
      activeStaffCount: memberships.length,
      staff: memberships.map((m) => ({
        name: m.employeeDisplayName,
        jobTitle: m.jobTitle,
        roles: m.roleAssignments.map((r) => r.role.code),
        branches: m.branchAssignments.map((b) => b.branch.name),
      })),
      recentShifts: shifts.map((s) => ({
        staff: s.membership.employeeDisplayName,
        branch: s.branch.name,
        state: s.state,
        lateMinutes: s.lateByMinutes,
        clockInAt: s.clockInAt.toISOString(),
        clockOutAt: s.clockOutAt?.toISOString() ?? null,
      })),
      recentLeaveRequests: leaveRequests.map((l) => ({
        staff: l.membership.employeeDisplayName,
        status: l.status,
        days: Number(l.days),
        from: l.startDate.toISOString().slice(0, 10),
        to: l.endDate.toISOString().slice(0, 10),
        reason: l.reason,
      })),
      openAdvances: advances.map((a) => ({
        staff: a.membership.employeeDisplayName,
        amountETB: round2(a.amount),
        method: a.payMethod,
        date: a.givenDate.toISOString().slice(0, 10),
      })),
      recentPayrollRuns: payrollRuns.map((p) => ({
        label: p.label,
        status: p.status,
        period: `${p.periodStart.toISOString().slice(0, 10)} → ${p.periodEnd.toISOString().slice(0, 10)}`,
        totalNetETB: round2(p.totalNet),
      })),
    };
  }

  async getSystemErrorsAndSync(args: Record<string, unknown>) {
    let tenantId: string | undefined;
    if (args.tenantId) {
      const resolved = await this.resolveTenant(args.tenantId);
      if ('error' in resolved) return resolved;
      tenantId = resolved.id;
    }

    const statusRaw = typeof args.status === 'string' ? args.status.trim().toUpperCase() : 'OPEN';
    const severityRaw = typeof args.severity === 'string' ? args.severity.trim().toUpperCase() : 'ALL';
    const limit = clampLimit(args.limit, 20, 50);

    const [errors, syncPending] = await Promise.all([
      this.prisma.systemErrorEvent.findMany({
        where: {
          ...(tenantId ? { tenantId } : {}),
          ...(statusRaw !== 'ALL' ? { status: statusRaw } : {}),
          ...(severityRaw !== 'ALL' ? { severity: severityRaw } : {}),
        },
        orderBy: { lastSeenAt: 'desc' },
        take: limit,
        select: {
          severity: true,
          source: true,
          status: true,
          statusCode: true,
          method: true,
          path: true,
          errorCode: true,
          message: true,
          occurrenceCount: true,
          lastSeenAt: true,
          tenantId: true,
        },
      }),
      this.prisma.syncOutbox.groupBy({
        by: ['tenantId'],
        where: {
          ...(tenantId ? { tenantId } : {}),
        },
        _count: { seq: true },
      }),
    ]);

    return {
      systemErrors: errors.map((e) => ({
        severity: e.severity,
        source: e.source,
        status: e.status,
        code: e.errorCode,
        httpStatus: e.statusCode,
        endpoint: `${e.method || ''} ${e.path || ''}`.trim(),
        message: e.message.slice(0, 400),
        occurrences: e.occurrenceCount,
        lastSeenAt: e.lastSeenAt.toISOString(),
        tenantId: e.tenantId,
      })),
      syncOutboxCountsByTenant: syncPending.map((s) => ({
        tenantId: s.tenantId,
        pendingCount: s._count.seq,
      })),
    };
  }
}
