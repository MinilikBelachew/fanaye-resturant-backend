import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { BranchRevenueResponseDto } from '../../dto/manager-dashboard-response.dto';
import { ManagerDashboardAccessService } from '../access/manager-dashboard-access.service';
import {
  enumerateSeriesKeys,
  formatK,
  localYmd,
  normalizePeriod,
  paymentCollectionAmount,
  pctDelta,
  resolvePeriodRange,
  resolvePriorPeriodRange,
  seriesKey,
  sumBilled,
  sumCollections,
} from '../shared/manager-dashboard.helpers';

@Injectable()
export class ManagerDashboardRevenueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ManagerDashboardAccessService,
  ) {}

  async getBranchRevenue(
    userId: string,
    periodRaw?: string,
  ): Promise<BranchRevenueResponseDto> {
    const context = await this.access.requireRevenue(userId);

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

    const [bills, payments, sessions, priorBills] =
      await Promise.all([
        this.prisma.bill.findMany({
          where: {
            status: { notIn: ['CANCELLED', 'FAILED', 'VOID', 'VOIDED'] },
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
            status: { notIn: ['CANCELLED', 'FAILED', 'VOID', 'VOIDED'] },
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
      ]);

    const billedValue = sumBilled(bills);
    const collectionsValue = sumCollections(payments);
    const revenueValue = billedValue;
    const priorBilled = sumBilled(priorBills);
    const priorRevenue = priorBilled;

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
