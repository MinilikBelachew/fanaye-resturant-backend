import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { localDayRange } from '../../../common/business-date';
import { ManagerDashboardAccessService } from '../access/manager-dashboard-access.service';
import { ManagerDashboardReadsService } from '../reads/manager-dashboard-reads.service';
import {
  countsAsCollection,
  localYmd,
  resolveDashboardRange,
} from '../shared/manager-dashboard.helpers';
import {
  buildExportOrderRow,
  filterAndSummarizeExportOrders,
  resolvePaymentLabel,
  round2,
} from './manager-dashboard-export.util';

@Injectable()
export class ManagerDashboardExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ManagerDashboardAccessService,
    private readonly reads: ManagerDashboardReadsService,
  ) {}

  async exportReport(
    userId: string,
    opts?: {
      businessDate?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
      scope?: string;
      branchId?: string;
      waiterId?: string;
      source?: string;
      status?: string;
      maxOrderRows?: number | null;
    },
  ) {
    const context = await this.access.requireDashboard(userId);
    const scopeAll =
      String(opts?.scope || '').toLowerCase() === 'all' &&
      context.roleCode === 'OWNER_ADMIN';

    const tenantBranches = await this.prisma.branch.findMany({
      where: { tenantId: context.tenantId, status: 'ACTIVE' },
      select: { id: true, name: true, timezone: true },
      orderBy: { name: 'asc' },
    });

    if (!tenantBranches.length) {
      throw new NotFoundException(
        'No active branch found for this restaurant.',
      );
    }

    let effectiveBranchIds: string[];
    let branchName: string;

    if (scopeAll) {
      const requested = opts?.branchId?.trim();
      const matched = requested
        ? tenantBranches.find((b) => b.id === requested)
        : undefined;
      if (matched) {
        effectiveBranchIds = [matched.id];
        branchName = matched.name;
      } else {
        effectiveBranchIds = tenantBranches.map((b) => b.id);
        branchName = 'All branches';
      }
    } else {
      const fallbackBranch =
        (context.branchId
          ? tenantBranches.find((b) => b.id === context.branchId)
          : undefined) ?? tenantBranches[0];
      effectiveBranchIds = [fallbackBranch.id];
      branchName = fallbackBranch.name;
    }

    const { period, rangeStart, rangeEnd, periodLabel } = resolveDashboardRange(
      opts?.period,
      opts?.fromDate,
      opts?.toDate,
      opts?.businessDate,
    );
    const fromYmd = localYmd(rangeStart);
    const toYmd = localYmd(rangeEnd);
    const ledgerFrom = localDayRange(fromYmd, '+03:00').start;
    const ledgerTo = localDayRange(toYmd, '+03:00').end;

    const [
      tenant,
      site,
      dashboardRes,
      bankCatalog,
      orders,
      bills,
      payments,
      cashDrops,
      manualEntries,
      payrollRuns,
      ledgerEntries,
      stockBalances,
      lowStockItemsRaw,
    ] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: context.tenantId },
        select: { displayName: true, currencyCode: true },
      }),
      this.prisma.tenantSite.findFirst({
        where: { tenantId: context.tenantId, branchId: null },
        select: { themeJson: true },
      }),
      this.reads.getDashboard(userId, {
        businessDate: opts?.businessDate,
        period: opts?.period,
        fromDate: opts?.fromDate,
        toDate: opts?.toDate,
        scope: scopeAll ? 'all' : 'branch',
      }),
      this.prisma.paymentBank.findMany({
        select: { key: true, label: true },
      }),
      this.prisma.order.findMany({
        where: {
          tenantId: context.tenantId,
          branchId: { in: effectiveBranchIds },
          businessDate: { gte: rangeStart, lte: rangeEnd },
        },
        orderBy: { confirmedAt: 'desc' },
        select: {
          id: true,
          branchId: true,
          businessDate: true,
          confirmedAt: true,
          createdByWaiterMembershipId: true,
          createdBy: { select: { id: true, employeeDisplayName: true } },
          branch: { select: { id: true, name: true } },
          tableSession: {
            select: {
              sessionKind: true,
              customerName: true,
              table: { select: { displayName: true, displayNumber: true } },
              bill: {
                select: {
                  id: true,
                  billNumber: true,
                  status: true,
                  totalAmount: true,
                  amountPaid: true,
                  payments: {
                    where: { status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] } },
                    select: {
                      method: true,
                      transferChannel: true,
                      bankProvider: true,
                      status: true,
                      amount: true,
                    },
                  },
                },
              },
            },
          },
          roomSession: {
            select: {
              hotelRoom: { select: { roomNumber: true } },
              bill: {
                select: {
                  id: true,
                  billNumber: true,
                  status: true,
                  totalAmount: true,
                  amountPaid: true,
                  payments: {
                    where: { status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] } },
                    select: {
                      method: true,
                      transferChannel: true,
                      bankProvider: true,
                      status: true,
                      amount: true,
                    },
                  },
                },
              },
            },
          },
          outsideOrder: {
            select: {
              destinationName: true,
              customerName: true,
              bills: {
                take: 1,
                orderBy: { createdAt: 'desc' },
                select: {
                  id: true,
                  billNumber: true,
                  status: true,
                  totalAmount: true,
                  amountPaid: true,
                  payments: {
                    where: { status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] } },
                    select: {
                      method: true,
                      transferChannel: true,
                      bankProvider: true,
                      status: true,
                      amount: true,
                    },
                  },
                },
              },
            },
          },
          items: {
            select: {
              itemNameSnapshot: true,
              quantity: true,
              unitPriceSnapshot: true,
              state: true,
              modifiers: { select: { priceDeltaSnapshot: true } },
            },
          },
        },
      }),
      this.prisma.bill.findMany({
        where: {
          tenantId: context.tenantId,
          branchId: { in: effectiveBranchIds },
          businessDate: { gte: rangeStart, lte: rangeEnd },
          status: { notIn: ['CANCELLED', 'FAILED', 'VOID', 'VOIDED'] },
        },
        select: {
          id: true,
          branchId: true,
          businessDate: true,
          totalAmount: true,
          cancelledAmount: true,
          amountPaid: true,
        },
      }),
      this.prisma.payment.findMany({
        where: {
          tenantId: context.tenantId,
          branchId: { in: effectiveBranchIds },
          businessDate: { gte: rangeStart, lte: rangeEnd },
          status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] },
        },
        select: {
          branchId: true,
          businessDate: true,
          method: true,
          transferChannel: true,
          bankProvider: true,
          status: true,
          amount: true,
          collectorMembershipId: true,
        },
      }),
      this.prisma.cashDrop.findMany({
        where: {
          tenantId: context.tenantId,
          branchId: { in: effectiveBranchIds },
          businessDate: { gte: rangeStart, lte: rangeEnd },
          status: { notIn: ['CANCELLED', 'VOID'] },
        },
        select: {
          waiterMembershipId: true,
          declaredAmount: true,
          countedAmount: true,
        },
      }),
      this.prisma.manualFinanceEntry.findMany({
        where: {
          tenantId: context.tenantId,
          branchId: { in: effectiveBranchIds },
          businessDate: { gte: rangeStart, lte: rangeEnd },
          status: 'POSTED',
        },
        select: {
          branchId: true,
          direction: true,
          amount: true,
          category: { select: { id: true, name: true } },
        },
      }),
      this.prisma.payrollRun.findMany({
        where: {
          tenantId: context.tenantId,
          status: { in: ['APPROVED', 'PAID'] },
          periodEnd: { gte: rangeStart, lte: rangeEnd },
          ...(scopeAll && !opts?.branchId
            ? {
                OR: [
                  { branchId: { in: effectiveBranchIds } },
                  { branchId: null },
                ],
              }
            : { branchId: { in: effectiveBranchIds } }),
        },
        select: {
          branchId: true,
          totalGross: true,
          totalTips: true,
          totalEmployerPension: true,
        },
      }),
      this.prisma.inventoryLedgerEntry.findMany({
        where: {
          tenantId: context.tenantId,
          ...(scopeAll && !opts?.branchId
            ? {
                OR: [
                  { branchId: { in: effectiveBranchIds } },
                  { branchId: null },
                ],
              }
            : { branchId: { in: effectiveBranchIds } }),
          createdAt: { gte: ledgerFrom, lte: ledgerTo },
          entryType: {
            in: [
              'SALE_DEPLETE',
              'SALE_DEPLETE_REVERSAL',
              'WASTE',
              'YIELD_TRIM',
              'WASTE_REVERSAL',
              'RECEIVE',
            ],
          },
        },
        select: {
          branchId: true,
          entryType: true,
          quantityDelta: true,
          unitCostSnapshot: true,
          ingredient: { select: { unitCost: true } },
        },
      }),
      this.prisma.inventoryStockBalance.findMany({
        where: {
          tenantId: context.tenantId,
          ...(scopeAll && !opts?.branchId
            ? {
                OR: [
                  { branchId: { in: effectiveBranchIds } },
                  { branchId: null },
                ],
              }
            : { branchId: { in: effectiveBranchIds } }),
        },
        select: {
          onHandQty: true,
          ingredient: {
            select: { id: true, name: true, unit: true, unitCost: true, parLevel: true },
          },
        },
      }),
      this.prisma.inventoryIngredient.findMany({
        where: {
          tenantId: context.tenantId,
          status: 'ACTIVE',
          parLevel: { gt: 0 },
        },
        select: { id: true, name: true, unit: true, parLevel: true },
      }),
    ]);

    const bankLabels = new Map(
      bankCatalog.map((b) => [b.key.toLowerCase(), b.label]),
    );

    const cashCollectedByWaiter = new Map<string, number>();
    const cashDroppedByWaiter = new Map<string, number>();
    const dailyCollectionsByDate = new Map<string, number>();
    const channelTotals = new Map<string, number>();

    let cashTotal = 0;
    let transferTotal = 0;

    for (const p of payments) {
      if (!countsAsCollection(p)) continue;
      const amt = Number(p.amount) || 0;
      const dayKey = localYmd(p.businessDate);
      dailyCollectionsByDate.set(
        dayKey,
        (dailyCollectionsByDate.get(dayKey) ?? 0) + amt,
      );
      if (p.method === 'CASH') {
        cashTotal += amt;
        cashCollectedByWaiter.set(
          p.collectorMembershipId,
          (cashCollectedByWaiter.get(p.collectorMembershipId) ?? 0) + amt,
        );
      } else {
        transferTotal += amt;
      }
      const chName = resolvePaymentLabel(p, bankLabels);
      channelTotals.set(chName, (channelTotals.get(chName) ?? 0) + amt);
    }

    for (const drop of cashDrops) {
      const amt = Number(drop.countedAmount ?? drop.declaredAmount) || 0;
      cashDroppedByWaiter.set(
        drop.waiterMembershipId,
        (cashDroppedByWaiter.get(drop.waiterMembershipId) ?? 0) + amt,
      );
    }

    const mappedOrders = orders.map((o) =>
      buildExportOrderRow(
        {
          id: o.id,
          branchId: o.branchId,
          branchName: o.branch.name,
          businessDate: o.businessDate,
          confirmedAt: o.confirmedAt,
          waiterId: o.createdByWaiterMembershipId,
          waiterName: o.createdBy?.employeeDisplayName ?? 'Staff',
          roomNumber: o.roomSession?.hotelRoom?.roomNumber ?? null,
          outsideDestination: o.outsideOrder?.destinationName ?? null,
          outsideCustomer: o.outsideOrder?.customerName ?? null,
          tableSessionKind: o.tableSession?.sessionKind ?? null,
          tableCustomerName: o.tableSession?.customerName ?? null,
          tableDisplayName: o.tableSession?.table?.displayName ?? null,
          bill: (() => {
            const b =
              o.tableSession?.bill ??
              o.roomSession?.bill ??
              o.outsideOrder?.bills?.[0] ??
              null;
            if (!b) return null;
            return {
              id: b.id,
              billNumber: b.billNumber,
              status: b.status,
              totalAmount: Number(b.totalAmount) || 0,
              amountPaid: Number(b.amountPaid) || 0,
              payments: b.payments.map((p) => ({
                method: p.method,
                transferChannel: p.transferChannel,
                bankProvider: p.bankProvider,
                status: p.status,
                amount: Number(p.amount) || 0,
              })),
            };
          })(),
          items: o.items.map((it) => ({
            name: it.itemNameSnapshot,
            quantity: it.quantity,
            unitPrice: Number(it.unitPriceSnapshot) || 0,
            modifierDelta: it.modifiers.reduce(
              (mSum, m) => mSum + (Number(m.priceDeltaSnapshot) || 0),
              0,
            ),
            state: it.state,
          })),
        },
        bankLabels,
      ),
    );

    const waiterOptionMap = new Map<string, string>();
    for (const row of mappedOrders) {
      if (row.waiterId) waiterOptionMap.set(row.waiterId, row.waiterName);
    }

    const {
      orders: filteredOrders,
      totalMatchingOrders,
      ordersTruncated,
      ordersSummary,
      waiterSummary,
      dailyBreakdown,
    } = filterAndSummarizeExportOrders({
      allOrders: mappedOrders,
      waiterId: opts?.waiterId,
      source: opts?.source,
      status: opts?.status,
      maxRows: opts?.maxOrderRows,
      cashCollectedByWaiter,
      cashDroppedByWaiter,
      dailyCollectionsByDate,
    });

    // P&L + Per-Branch Financial Breakdown
    const branchAccMap = new Map<
      string,
      {
        branchId: string;
        branchName: string;
        ordersCount: number;
        billedRevenue: number;
        collections: number;
        cancelledAmount: number;
        otherIncome: number;
        cogsCost: number;
        wasteCost: number;
        payrollCost: number;
        manualExpenses: number;
      }
    >();

    for (const b of tenantBranches) {
      if (!effectiveBranchIds.includes(b.id)) continue;
      branchAccMap.set(b.id, {
        branchId: b.id,
        branchName: b.name,
        ordersCount: 0,
        billedRevenue: 0,
        collections: 0,
        cancelledAmount: 0,
        otherIncome: 0,
        cogsCost: 0,
        wasteCost: 0,
        payrollCost: 0,
        manualExpenses: 0,
      });
    }

    for (const ord of mappedOrders) {
      const bRow = branchAccMap.get(ord.branchId);
      if (bRow) bRow.ordersCount += 1;
    }

    let billedTotal = 0;
    let cancelledTotal = 0;
    let paidTotalFromBills = 0;
    for (const b of bills) {
      const amt = Number(b.totalAmount) || 0;
      const can = Number(b.cancelledAmount) || 0;
      const paid = Number(b.amountPaid) || 0;
      billedTotal += amt;
      cancelledTotal += can;
      paidTotalFromBills += paid;
      const row = branchAccMap.get(b.branchId);
      if (row) {
        row.billedRevenue += amt;
        row.cancelledAmount += can;
      }
    }

    for (const p of payments) {
      if (!countsAsCollection(p)) continue;
      const amt = Number(p.amount) || 0;
      const row = branchAccMap.get(p.branchId);
      if (row) row.collections += amt;
    }

    let otherIncomeTotal = 0;
    let manualExpensesTotal = 0;
    const expenseCatTotals = new Map<string, { name: string; amount: number }>();
    for (const entry of manualEntries) {
      const amt = Number(entry.amount) || 0;
      const row = branchAccMap.get(entry.branchId);
      if (entry.direction === 'INCOME') {
        otherIncomeTotal += amt;
        if (row) row.otherIncome += amt;
      } else {
        manualExpensesTotal += amt;
        if (row) row.manualExpenses += amt;
        const catId = entry.category?.id ?? 'UNCATEGORIZED';
        const catName = entry.category?.name ?? 'Uncategorized';
        const prev = expenseCatTotals.get(catId) ?? { name: catName, amount: 0 };
        prev.amount += amt;
        expenseCatTotals.set(catId, prev);
      }
    }

    let payrollTotal = 0;
    for (const run of payrollRuns) {
      const cost =
        (Number(run.totalGross) || 0) +
        (Number(run.totalEmployerPension) || 0);
      payrollTotal += cost;
      if (run.branchId) {
        const row = branchAccMap.get(run.branchId);
        if (row) row.payrollCost += cost;
      }
    }

    let cogsCost = 0;
    let wasteCost = 0;
    let purchasesCost = 0;
    for (const le of ledgerEntries) {
      const unitCost =
        le.unitCostSnapshot != null
          ? Number(le.unitCostSnapshot)
          : Number(le.ingredient?.unitCost ?? 0);
      const signedVal = (Number(le.quantityDelta) || 0) * unitCost;
      const absVal = Math.abs(signedVal);
      const row = le.branchId ? branchAccMap.get(le.branchId) : undefined;
      if (le.entryType === 'SALE_DEPLETE') {
        cogsCost += absVal;
        if (row) row.cogsCost += absVal;
      } else if (le.entryType === 'SALE_DEPLETE_REVERSAL') {
        cogsCost -= absVal;
        if (row) row.cogsCost -= absVal;
      } else if (le.entryType === 'WASTE' || le.entryType === 'YIELD_TRIM') {
        wasteCost += absVal;
        if (row) row.wasteCost += absVal;
      } else if (le.entryType === 'WASTE_REVERSAL') {
        wasteCost -= absVal;
        if (row) row.wasteCost -= absVal;
      } else if (le.entryType === 'RECEIVE') {
        purchasesCost += absVal;
      }
    }
    cogsCost = Math.max(0, cogsCost);
    wasteCost = Math.max(0, wasteCost);

    const materialCost = cogsCost + wasteCost;
    const totalIncome = billedTotal + otherIncomeTotal;
    const grossProfit = totalIncome - materialCost;
    const primeCost = materialCost + payrollTotal;
    const totalExpenses = materialCost + payrollTotal + manualExpensesTotal;
    const netProfit = totalIncome - totalExpenses;

    const pctOf = (num: number, den: number) =>
      den > 0 ? Math.round((num / den) * 1000) / 10 : 0;

    let stockOnHandValue = 0;
    const onHandByIng = new Map<string, number>();
    for (const sb of stockBalances) {
      const qty = Number(sb.onHandQty) || 0;
      const cost = Number(sb.ingredient?.unitCost ?? 0);
      stockOnHandValue += qty * cost;
      if (sb.ingredient?.id) {
        onHandByIng.set(
          sb.ingredient.id,
          (onHandByIng.get(sb.ingredient.id) ?? 0) + qty,
        );
      }
    }
    const lowStockCount = lowStockItemsRaw.filter(
      (ing) => (onHandByIng.get(ing.id) ?? 0) <= Number(ing.parLevel),
    ).length;

    const totalCollected = cashTotal + transferTotal;
    const channels = Array.from(channelTotals.entries())
      .map(([name, amount]) => ({
        name,
        amount: round2(amount),
        sharePct: pctOf(amount, totalCollected),
      }))
      .sort((a, b) => b.amount - a.amount);

    const branchBreakdown = Array.from(branchAccMap.values()).map((b) => {
      const bMaterial = round2(Math.max(0, b.cogsCost) + Math.max(0, b.wasteCost));
      const bIncome = round2(b.billedRevenue + b.otherIncome);
      const bNet = round2(
        bIncome - bMaterial - b.payrollCost - b.manualExpenses,
      );
      return {
        branchId: b.branchId,
        branchName: b.branchName,
        ordersCount: b.ordersCount,
        billedRevenue: round2(b.billedRevenue),
        collections: round2(b.collections),
        cancelledAmount: round2(b.cancelledAmount),
        materialCost: bMaterial,
        payrollCost: round2(b.payrollCost),
        manualExpenses: round2(b.manualExpenses),
        netProfit: bNet,
        netMarginPct: pctOf(bNet, bIncome),
      };
    });

    const themeJson = site?.themeJson as { logoUrl?: unknown } | null | undefined;
    const logoUrl =
      typeof themeJson?.logoUrl === 'string' ? themeJson.logoUrl : null;

    return {
      data: {
        restaurantName: tenant?.displayName ?? 'Restaurant',
        logoUrl,
        currencyCode: tenant?.currencyCode ?? 'ETB',
        scope: scopeAll ? ('all' as const) : ('branch' as const),
        branchName,
        period,
        periodLabel,
        fromDate: fromYmd,
        toDate: toYmd,
        generatedAt: new Date().toISOString(),
        preparedBy: context.roleCode,
        kpis: {
          billedRevenue: round2(billedTotal),
          otherIncome: round2(otherIncomeTotal),
          totalIncome: round2(totalIncome),
          collections: round2(totalCollected),
          cashCollected: round2(cashTotal),
          transferCollected: round2(transferTotal),
          collectionGap: round2(Math.max(0, billedTotal - Math.max(paidTotalFromBills, totalCollected))),
          cancelledAmount: round2(cancelledTotal),
          ordersCount: dashboardRes.data.kpis.ordersCount,
          coversCount: dashboardRes.data.kpis.coversCount,
          avgCheck: round2(dashboardRes.data.kpis.avgCheckValue),
          avgPrepMinutes: dashboardRes.data.kpis.avgPrepTimeMinutes,
          activeTablesFormatted: dashboardRes.data.kpis.activeTablesFormatted,
          pendingActionsCount:
            dashboardRes.data.kpis.pendingBillRequests +
            dashboardRes.data.kpis.pendingCashDrops +
            (dashboardRes.data.kpis.pendingCancellations ?? 0) +
            (dashboardRes.data.kpis.pendingOrderChanges ?? 0) +
            (dashboardRes.data.kpis.openProductionExceptions ?? 0),
          stationBacklogCount: dashboardRes.data.kpis.stationBacklogCount,
        },
        finance: {
          cogsCost: round2(cogsCost),
          wasteCost: round2(wasteCost),
          materialCost: round2(materialCost),
          foodCostPct: pctOf(materialCost, billedTotal),
          payrollCost: round2(payrollTotal),
          payrollRunsCount: payrollRuns.length,
          manualExpenses: round2(manualExpensesTotal),
          grossProfit: round2(grossProfit),
          grossMarginPct: pctOf(grossProfit, totalIncome),
          primeCost: round2(primeCost),
          netProfit: round2(netProfit),
          netMarginPct: pctOf(netProfit, totalIncome),
          purchasesCost: round2(purchasesCost),
          stockOnHandValue: round2(stockOnHandValue),
          lowStockCount,
          expensesByCategory: Array.from(expenseCatTotals.values())
            .map((c) => ({
              name: c.name,
              amount: round2(c.amount),
              sharePct: pctOf(c.amount, manualExpensesTotal),
            }))
            .sort((a, b) => b.amount - a.amount),
        },
        channels,
        branchBreakdown,
        topDishes: dashboardRes.data.topDishes,
        stationThroughput: dashboardRes.data.stationThroughput,
        waiterSummary,
        dailyBreakdown,
        orders: filteredOrders,
        ordersSummary,
        totalMatchingOrders,
        ordersTruncated,
        filterOptions: {
          branches: scopeAll
            ? tenantBranches.map((b) => ({ id: b.id, name: b.name }))
            : [{ id: effectiveBranchIds[0], name: branchName }],
          waiters: Array.from(waiterOptionMap.entries())
            .map(([id, name]) => ({ id, name }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        },
      },
    };
  }
}
