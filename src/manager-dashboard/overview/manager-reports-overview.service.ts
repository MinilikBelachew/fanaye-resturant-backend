import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { WaiterPerformanceService } from '../../floor/waiter-performance.service';
import { ManagerReportsResponseDto } from '../dto/manager-reports-response.dto';
import { ManagerReportsAccessService } from '../access/manager-reports-access.service';
import {
  Period,
  Section,
  parsePeriod,
  parseSection,
  rangeFor,
  resolvePaymentChannel,
  ymd,
} from '../shared/manager-reports-shared';

@Injectable()
export class ManagerReportsOverviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly waiters: WaiterPerformanceService,
    private readonly access: ManagerReportsAccessService,
  ) {}

  async getReports(
    userId: string,
    periodRaw?: string,
    sectionRaw?: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<ManagerReportsResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const period = parsePeriod(periodRaw);
    const section = parseSection(sectionRaw);
    const isFnbManager = context.roleCode === 'FNB_MANAGER';
    if (isFnbManager && (section === 'cash' || section === 'waiters')) {
      throw new ForbiddenException(
        `${section === 'cash' ? 'Cash collection' : 'Waiter'} reports are restricted for F&B Manager.`,
      );
    }
    const { from, to } = rangeFor(period, fromDate, toDate);
    const fromTs = new Date(from);
    const toTs = new Date(to);
    toTs.setUTCHours(23, 59, 59, 999);

    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId! },
      select: { name: true },
    });

    const include = (key: Section) =>
      (section === 'all' || section === key) &&
      !(isFnbManager && (key === 'cash' || key === 'waiters'));

    const [waiters, cancels, inventory, cash, stations] = await Promise.all([
      include('waiters') || include('cash')
        ? this.buildWaiters(userId, period, fromDate, toDate)
        : Promise.resolve(undefined),
      include('cancels')
        ? this.buildCancels(context.branchId!, fromTs, toTs)
        : Promise.resolve(undefined),
      include('inventory')
        ? this.buildInventory(
            context.tenantId!,
            context.branchId!,
            fromTs,
            toTs,
          )
        : Promise.resolve(undefined),
      include('cash')
        ? this.buildCash(context.branchId!, from, to)
        : Promise.resolve(undefined),
      include('stations')
        ? this.buildStations(context.branchId!, from, to)
        : Promise.resolve(undefined),
    ]);

    // cash needs waiter undropped; rebuild cash.byWaiter from waiters if both loaded
    let cashOut = cash;
    if (cash && waiters) {
      const byWaiter = waiters.rows
        .map((w) => ({
          waiterMembershipId: w.waiterMembershipId,
          waiterName: w.waiterName,
          dropped: w.cashDropped,
          undropped: w.undroppedCash,
          collected: w.cashCollected,
        }))
        .filter(
          (w) =>
            Number(w.collected) > 0 ||
            Number(w.dropped) > 0 ||
            Number(w.undropped) > 0,
        )
        .sort(
          (a, b) =>
            Number(b.undropped) - Number(a.undropped) ||
            Number(b.dropped) - Number(a.dropped),
        );
      cashOut = {
        ...cash,
        undroppedCashTotal: waiters.totalUndroppedCash,
        byWaiter,
      };
    }

    return {
      data: {
        period,
        from: ymd(from),
        to: ymd(to),
        currencyCode: 'ETB',
        branchName: branch?.name ?? 'Branch',
        ...(include('waiters') ? { waiters } : {}),
        ...(include('cancels') ? { cancels } : {}),
        ...(include('inventory') ? { inventory } : {}),
        ...(include('cash') ? { cash: cashOut } : {}),
        ...(include('stations') ? { stations } : {}),
      },
    };
  }

  private async buildWaiters(
    userId: string,
    period: Period,
    fromDate?: string,
    toDate?: string,
  ) {
    // Pass the same from/to as cash drops so undropped/chart match the selected dates.
    const res = await this.waiters.list(
      userId,
      fromDate && toDate ? 'custom' : period,
      fromDate,
      toDate,
    );
    const rows = res.data.map((row) => {
      const sales = Number(row.netAttributedSales) || 0;
      const hours = row.hoursWorked || 0;
      const salesPerHour =
        hours > 0 ? (sales / hours).toFixed(2) : sales.toFixed(2);
      return {
        waiterMembershipId: row.waiterMembershipId,
        waiterName: row.waiterName,
        hoursWorked: Number(row.hoursWorked.toFixed(2)),
        ordersCreatedCount: row.ordersCreatedCount,
        tablesServedCount: row.tablesServedCount,
        netAttributedSales: row.netAttributedSales,
        cashCollected: row.cashCollected,
        cashDropped: row.cashDropped,
        undroppedCash: row.undroppedCash,
        salesPerHour,
      };
    });
    rows.sort(
      (a, b) => Number(b.netAttributedSales) - Number(a.netAttributedSales),
    );
    return {
      waiterCount: res.summary.waiterCount,
      totalHoursWorked: Number(res.summary.totalHoursWorked.toFixed(2)),
      totalNetSales: res.summary.totalNetSales,
      totalOrders: rows.reduce((s, r) => s + r.ordersCreatedCount, 0),
      totalUndroppedCash: res.summary.totalUndroppedCash,
      rows,
    };
  }

  private async buildCancels(branchId: string, from: Date, to: Date) {
    const [cancelledItems, cancelReqs, changeReqs] = await Promise.all([
      this.prisma.orderItem.findMany({
        where: {
          branchId,
          state: 'CANCELLED',
          cancelledAt: { gte: from, lte: to },
        },
        select: {
          modifiers: { select: { priceDeltaSnapshot: true } },
          itemNameSnapshot: true,
          quantity: true,
          unitPriceSnapshot: true,
        },
      }),
      this.prisma.cancellationRequest.findMany({
        where: { branchId, requestedAt: { gte: from, lte: to } },
        select: { status: true },
      }),
      this.prisma.orderChangeRequest.findMany({
        where: { branchId, requestedAt: { gte: from, lte: to } },
        select: { status: true },
      }),
    ]);

    let cancelledValue = new Prisma.Decimal(0);
    const itemMap = new Map<string, { count: number; value: Prisma.Decimal }>();
    for (const item of cancelledItems) {
      const line = item.modifiers
        .reduce(
          (sum, m) => sum.plus(m.priceDeltaSnapshot),
          item.unitPriceSnapshot,
        )
        .mul(item.quantity);
      cancelledValue = cancelledValue.plus(line);
      const prev = itemMap.get(item.itemNameSnapshot) ?? {
        count: 0,
        value: new Prisma.Decimal(0),
      };
      prev.count += item.quantity;
      prev.value = prev.value.plus(line);
      itemMap.set(item.itemNameSnapshot, prev);
    }

    const countStatus = (rows: { status: string }[]) => {
      let approved = 0;
      let rejected = 0;
      let pending = 0;
      for (const r of rows) {
        if (r.status === 'PENDING') pending += 1;
        else if (r.status === 'REJECTED') rejected += 1;
        else approved += 1; // APPROVED | APPLIED
      }
      return { approved, rejected, pending };
    };

    const cancelStats = countStatus(cancelReqs);
    const changeStats = countStatus(changeReqs);
    const approvedCount = cancelStats.approved + changeStats.approved;
    const rejectedCount = cancelStats.rejected + changeStats.rejected;
    const pendingCount = cancelStats.pending + changeStats.pending;
    const decided = approvedCount + rejectedCount;

    return {
      cancelledItemsCount: cancelledItems.reduce((s, i) => s + i.quantity, 0),
      cancelledItemsValue: cancelledValue.toFixed(2),
      cancellationRequests: cancelReqs.length,
      changeRequests: changeReqs.length,
      approvedCount,
      rejectedCount,
      pendingCount,
      approveRate: decided ? Math.round((approvedCount / decided) * 100) : 0,
      rejectRate: decided ? Math.round((rejectedCount / decided) * 100) : 0,
      byType: [
        {
          type: 'CANCELLATION' as const,
          approved: cancelStats.approved,
          rejected: cancelStats.rejected,
          pending: cancelStats.pending,
        },
        {
          type: 'CHANGE' as const,
          approved: changeStats.approved,
          rejected: changeStats.rejected,
          pending: changeStats.pending,
        },
      ],
      topCancelledItems: Array.from(itemMap.entries())
        .map(([itemName, v]) => ({
          itemName,
          count: v.count,
          value: v.value.toFixed(2),
        }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 8),
    };
  }

  private async buildInventory(
    tenantId: string,
    branchId: string,
    from: Date,
    to: Date,
  ) {
    const [ingredients, wasteEntries, receiveEntries] = await Promise.all([
      this.prisma.inventoryIngredient.findMany({
        where: { tenantId, status: 'ACTIVE' },
        include: {
          balances: {
            where: {
              OR: [
                { branchId, locationId: null },
                { location: { branchId, status: 'ACTIVE' } },
              ],
            },
          },
        },
      }),
      this.prisma.inventoryLedgerEntry.findMany({
        where: {
          tenantId,
          branchId,
          entryType: 'WASTE',
          createdAt: { gte: from, lte: to },
        },
        include: {
          ingredient: { select: { id: true, name: true, unit: true } },
        },
      }),
      this.prisma.inventoryLedgerEntry.findMany({
        where: {
          tenantId,
          branchId,
          entryType: 'RECEIVE',
          createdAt: { gte: from, lte: to },
        },
        select: { quantityDelta: true, unitCostSnapshot: true },
      }),
    ]);

    let totalStockValue = 0;
    let lowStockCount = 0;
    for (const ing of ingredients) {
      const balances = ing.balances ?? [];
      const onHand = balances.reduce(
        (sum, row) => sum + Number(row.onHandQty ?? 0),
        0,
      );
      const hasNegativeBalance = balances.some(
        (row) => Number(row.onHandQty ?? 0) < 0,
      );
      const par = Number(ing.parLevel ?? 0);
      const unitCost = Number(ing.unitCost ?? 0);
      totalStockValue += onHand * unitCost;
      if (hasNegativeBalance || (par > 0 ? onHand <= par : onHand < 0)) {
        lowStockCount += 1;
      }
    }

    let wasteQty = 0;
    let wasteValue = 0;
    const wasteMap = new Map<
      string,
      { name: string; unit: string; qty: number; value: number }
    >();
    for (const entry of wasteEntries) {
      const qty = Math.abs(Number(entry.quantityDelta));
      const cost = Number(entry.unitCostSnapshot ?? 0);
      const value = qty * cost;
      wasteQty += qty;
      wasteValue += value;
      const prev = wasteMap.get(entry.ingredientId) ?? {
        name: entry.ingredient.name,
        unit: entry.ingredient.unit,
        qty: 0,
        value: 0,
      };
      prev.qty += qty;
      prev.value += value;
      wasteMap.set(entry.ingredientId, prev);
    }

    let receiveValue = 0;
    for (const entry of receiveEntries) {
      receiveValue +=
        Math.abs(Number(entry.quantityDelta)) *
        Number(entry.unitCostSnapshot ?? 0);
    }

    return {
      totalStockValue: totalStockValue.toFixed(2),
      skuCount: ingredients.length,
      lowStockCount,
      wasteQty: Number(wasteQty.toFixed(3)),
      wasteValue: wasteValue.toFixed(2),
      receiveValue: receiveValue.toFixed(2),
      topWaste: Array.from(wasteMap.entries())
        .map(([ingredientId, v]) => ({
          ingredientId,
          name: v.name,
          unit: v.unit,
          qty: Number(v.qty.toFixed(3)),
          value: v.value.toFixed(2),
        }))
        .sort((a, b) => Number(b.value) - Number(a.value))
        .slice(0, 8),
    };
  }

  private async buildCash(branchId: string, from: Date, to: Date) {
    const [drops, payments, catalogBanks] = await Promise.all([
      this.prisma.cashDrop.findMany({
        where: {
          branchId,
          businessDate: { gte: from, lte: to },
        },
        include: {
          dispute: true,
          waiter: { select: { id: true, employeeDisplayName: true } },
        },
      }),
      this.prisma.payment.findMany({
        where: {
          branchId,
          businessDate: { gte: from, lte: to },
          status: { in: ['COLLECTED', 'VERIFIED', 'SETTLED'] },
        },
        select: {
          id: true,
          method: true,
          transferChannel: true,
          bankProvider: true,
          amount: true,
        },
      }),
      this.prisma.paymentBank.findMany({
        select: { key: true, label: true },
      }),
    ]);

    const labelByKey = new Map(
      catalogBanks.map((b) => [b.key.toLowerCase(), b.label]),
    );

    const legacyBankIds = payments
      .filter(
        (p) =>
          p.method !== 'CASH' &&
          !p.bankProvider &&
          (p.transferChannel ?? '').toUpperCase() === 'BANK',
      )
      .map((p) => p.id);

    const bankByPaymentId = new Map<string, string>();
    if (legacyBankIds.length > 0) {
      const bankEvents = await this.prisma.auditEvent.findMany({
        where: {
          branchId,
          entityType: 'PAYMENT',
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityId: { in: legacyBankIds },
        },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
        select: { entityId: true, metadataJson: true },
      });
      for (const ev of bankEvents) {
        const meta = ev.metadataJson as Record<string, unknown> | null;
        const bank = typeof meta?.bank === 'string' ? meta.bank.toUpperCase() : '';
        if (ev.entityId && bank) bankByPaymentId.set(ev.entityId, bank);
      }
    }

    const buckets = new Map<
      string,
      { label: string; amount: Prisma.Decimal; count: number }
    >();
    const bump = (channel: string, label: string, amt: Prisma.Decimal) => {
      const prev = buckets.get(channel) ?? {
        label,
        amount: new Prisma.Decimal(0),
        count: 0,
      };
      prev.amount = prev.amount.plus(amt);
      prev.count += 1;
      buckets.set(channel, prev);
    };

    for (const p of payments) {
      const amt = new Prisma.Decimal(p.amount);
      if (p.method === 'CASH') {
        bump('cash', 'Cash', amt);
        continue;
      }
      const resolved = resolvePaymentChannel(
        p.method,
        p.transferChannel,
        bankByPaymentId.get(p.id),
        p.bankProvider,
        labelByKey,
      );
      bump(resolved.channel, resolved.label, amt);
    }

    const preferredOrder = [
      'cash',
      'cbe',
      'telebirr',
      'dashen',
      'awash',
      'boa',
      'cbebirr',
      'other',
    ];
    const collectionsByChannel = Array.from(buckets.entries())
      .sort(([a], [b]) => {
        const ia = preferredOrder.indexOf(a);
        const ib = preferredOrder.indexOf(b);
        if (ia === -1 && ib === -1) return a.localeCompare(b);
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      })
      .map(([channel, row]) => ({
        channel,
        label: row.label,
        amount: row.amount.toFixed(2),
        count: row.count,
      }));

    let cashDropped = new Prisma.Decimal(0);
    let cashReceived = new Prisma.Decimal(0);
    let pendingDropAmount = new Prisma.Decimal(0);
    let disputedAmount = new Prisma.Decimal(0);
    let varianceTotal = new Prisma.Decimal(0);

    for (const drop of drops) {
      const declared = new Prisma.Decimal(drop.declaredAmount);
      cashDropped = cashDropped.plus(declared);
      if (drop.status === 'RECEIVED' || drop.status === 'RESOLVED') {
        const counted = new Prisma.Decimal(
          drop.countedAmount ?? drop.resolutionAmount ?? drop.declaredAmount,
        );
        cashReceived = cashReceived.plus(counted);
        if (drop.countedAmount != null) {
          varianceTotal = varianceTotal.plus(
            new Prisma.Decimal(drop.countedAmount).minus(declared),
          );
        }
      } else if (drop.status === 'INITIATED') {
        pendingDropAmount = pendingDropAmount.plus(declared);
      } else if (drop.status === 'DISPUTED') {
        disputedAmount = disputedAmount.plus(declared);
        if (drop.dispute) {
          varianceTotal = varianceTotal.plus(drop.dispute.variance);
        }
      }
    }

    return {
      dropCount: drops.length,
      cashDropped: cashDropped.toFixed(2),
      cashReceived: cashReceived.toFixed(2),
      pendingDropAmount: pendingDropAmount.toFixed(2),
      disputedAmount: disputedAmount.toFixed(2),
      varianceTotal: varianceTotal.toFixed(2),
      undroppedCashTotal: '0.00',
      collectionsByChannel,
      byWaiter: [] as Array<{
        waiterMembershipId: string;
        waiterName: string;
        dropped: string;
        undropped: string;
        collected: string;
      }>,
    };
  }

  private async buildStations(branchId: string, from: Date, to: Date) {
    const stations = await this.prisma.preparationStation.findMany({
      where: { branchId, status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        defaultDelayThresholdMinutes: true,
      },
      orderBy: { sortOrder: 'asc' },
    });

    const items = await this.prisma.orderItem.findMany({
      where: {
        branchId,
        businessDate: { gte: from, lte: to },
        currentPreparationStationId: { in: stations.map((s) => s.id) },
        OR: [
          { readyAt: { not: null } },
          { state: { in: ['READY', 'SERVED', 'CANNOT_PREPARE'] } },
        ],
      },
      select: {
        currentPreparationStationId: true,
        state: true,
        queuedAt: true,
        preparationStartedAt: true,
        readyAt: true,
        confirmedAt: true,
      },
    });

    const rows = stations.map((station) => {
      const stationItems = items.filter(
        (i) => i.currentPreparationStationId === station.id,
      );
      const threshold = station.defaultDelayThresholdMinutes ?? 15;
      let prepSum = 0;
      let prepCount = 0;
      let delayedCount = 0;
      let cannotPrepareCount = 0;
      let ticketsCompleted = 0;

      for (const item of stationItems) {
        if (item.state === 'CANNOT_PREPARE') {
          cannotPrepareCount += 1;
          continue;
        }
        const start =
          item.preparationStartedAt ?? item.queuedAt ?? item.confirmedAt;
        const end = item.readyAt;
        if (!end || !start) continue;
        ticketsCompleted += 1;
        const minutes = (end.getTime() - start.getTime()) / 60_000;
        if (minutes >= 0) {
          prepSum += minutes;
          prepCount += 1;
          if (minutes > threshold) delayedCount += 1;
        }
      }

      const avgPrepMinutes =
        prepCount > 0 ? Number((prepSum / prepCount).toFixed(1)) : 0;
      const delayedRate =
        ticketsCompleted > 0
          ? Math.round((delayedCount / ticketsCompleted) * 100)
          : 0;

      return {
        stationId: station.id,
        stationName: station.name,
        ticketsCompleted,
        avgPrepMinutes,
        delayedCount,
        delayedRate,
        cannotPrepareCount,
      };
    });

    const ticketsCompleted = rows.reduce((s, r) => s + r.ticketsCompleted, 0);
    const delayedCount = rows.reduce((s, r) => s + r.delayedCount, 0);
    const cannotPrepareCount = rows.reduce(
      (s, r) => s + r.cannotPrepareCount,
      0,
    );
    const weightedPrep = rows.reduce(
      (s, r) => s + r.avgPrepMinutes * r.ticketsCompleted,
      0,
    );

    return {
      avgPrepMinutes:
        ticketsCompleted > 0
          ? Number((weightedPrep / ticketsCompleted).toFixed(1))
          : 0,
      ticketsCompleted,
      delayedCount,
      delayedRate:
        ticketsCompleted > 0
          ? Math.round((delayedCount / ticketsCompleted) * 100)
          : 0,
      cannotPrepareCount,
      rows: rows.sort((a, b) => b.ticketsCompleted - a.ticketsCompleted),
    };
  }
}
