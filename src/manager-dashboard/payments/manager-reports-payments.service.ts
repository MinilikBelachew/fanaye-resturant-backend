import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { ManagerReportsAccessService } from '../access/manager-reports-access.service';
import {
  parsePeriod,
  rangeFor,
  resolvePaymentChannel,
  ymd,
} from '../shared/manager-reports-shared';

@Injectable()
export class ManagerReportsPaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ManagerReportsAccessService,
  ) {}

  async getPaymentDetails(
    userId: string,
    query: {
      period?: string;
      from?: string;
      to?: string;
      channel?: string;
      waiterId?: string;
      onlyExtra?: boolean;
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const context = await this.access.requireAdmin(userId);
    if (context.roleCode === 'FNB_MANAGER') {
      throw new ForbiddenException('Payment transaction logs are restricted.');
    }
    const branchId = context.branchId!;
    const period = parsePeriod(query.period);
    const { from, to } = rangeFor(period, query.from, query.to);
    const channelFilter = (query.channel || 'all').toLowerCase();
    const waiterFilter = (query.waiterId || '').trim();
    const onlyExtra = Boolean(query.onlyExtra);
    const search = (query.search || '').trim().toLowerCase();
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 15));

    const [payments, lockedCloses] = await Promise.all([
      this.prisma.payment.findMany({
        where: {
          branchId,
          businessDate: { gte: from, lte: to },
          status: { in: ['COLLECTED', 'VERIFIED', 'SETTLED'] },
        },
        orderBy: [{ settledAt: 'desc' }, { collectedAt: 'desc' }, { createdAt: 'desc' }],
        select: {
          id: true,
          billId: true,
          businessDate: true,
          method: true,
          transferChannel: true,
          bankProvider: true,
          amount: true,
          status: true,
          collectedAt: true,
          settledAt: true,
          createdAt: true,
          collectorMembershipId: true,
          collector: {
            select: { id: true, employeeDisplayName: true },
          },
          bill: {
            select: {
              billNumber: true,
              tableSession: {
                select: {
                  table: {
                    select: { displayName: true, displayNumber: true },
                  },
                },
              },
            },
          },
          receipt: {
            select: { file: { select: { path: true } } },
          },
        },
      }),
      this.prisma.operationalDailyClose.findMany({
        where: {
          branchId,
          businessDate: { gte: from, lte: to },
          status: 'LOCKED',
        },
        select: { businessDate: true },
      }),
    ]);

    const lockedYmds = new Set(
      lockedCloses.map((c) => c.businessDate.toISOString().slice(0, 10)),
    );

    const catalogBanks = await this.prisma.paymentBank.findMany({
      select: { key: true, label: true },
    });
    const labelByKey = new Map(
      catalogBanks.map((b) => [b.key.toLowerCase(), b.label]),
    );

    const transferIds = payments
      .filter((p) => p.method !== 'CASH')
      .map((p) => p.id);

    const auditByPaymentId = new Map<
      string,
      {
        bank: string;
        reference: string | null;
        verifiedAmount: string | null;
        extraGap: string;
      }
    >();
    if (transferIds.length > 0) {
      const events = await this.prisma.auditEvent.findMany({
        where: {
          branchId,
          entityType: 'PAYMENT',
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityId: { in: transferIds },
        },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
        select: { entityId: true, metadataJson: true },
      });
      for (const ev of events) {
        if (!ev.entityId) continue;
        const meta = ev.metadataJson as Record<string, unknown> | null;
        const bank =
          typeof meta?.bank === 'string' ? meta.bank.toUpperCase() : '';
        const reference =
          typeof meta?.reference === 'string' ? meta.reference : null;
        const verifiedAmount =
          typeof meta?.verifiedAmount === 'string'
            ? meta.verifiedAmount
            : typeof meta?.verifiedAmount === 'number'
              ? meta.verifiedAmount.toFixed(2)
              : null;
        const tipNum = Number(meta?.tipAmount ?? 0);
        const extraGap =
          Number.isFinite(tipNum) && tipNum > 0 ? tipNum.toFixed(2) : '0.00';
        auditByPaymentId.set(ev.entityId, {
          bank,
          reference,
          verifiedAmount,
          extraGap,
        });
      }
    }

    const baseMapped = payments
      .map((p) => {
        const audit = auditByPaymentId.get(p.id);
        const resolved = resolvePaymentChannel(
          p.method,
          p.transferChannel,
          audit?.bank,
          p.bankProvider,
          labelByKey,
        );
        const table = p.bill?.tableSession?.table;
        const tableName = table
          ? table.displayNumber
            ? `${table.displayName} (${table.displayNumber})`
            : table.displayName
          : 'Walk-in / Room';
        const waiterName =
          p.collector?.employeeDisplayName?.trim() || 'Unknown staff';
        const paidAt = (
          p.settledAt ??
          p.collectedAt ??
          p.createdAt
        ).toISOString();
        const bDate = p.businessDate.toISOString().slice(0, 10);

        return {
          id: p.id,
          billId: p.billId,
          businessDate: bDate,
          dailyCloseLocked: lockedYmds.has(bDate),
          paidAt,
          waiterMembershipId: p.collectorMembershipId,
          waiterName,
          tableName,
          billNumber: p.bill?.billNumber ?? '—',
          method: p.method,
          transferChannel: p.transferChannel,
          bankProvider: p.bankProvider,
          channel: resolved.channel,
          channelLabel: resolved.label,
          amount: new Prisma.Decimal(p.amount).toFixed(2),
          verifiedAmount: audit?.verifiedAmount ?? null,
          extraGap: audit?.extraGap ?? '0.00',
          reference: audit?.reference ?? null,
          receiptImagePath: p.receipt?.file?.path ?? null,
          status: p.status,
        };
      })
      .filter((row) => {
        if (channelFilter !== 'all' && row.channel !== channelFilter) {
          return false;
        }
        return true;
      });

    const waiterMap = new Map<
      string,
      {
        waiterMembershipId: string;
        waiterName: string;
        total: Prisma.Decimal;
        extraGap: Prisma.Decimal;
        paymentCount: number;
      }
    >();
    for (const row of baseMapped) {
      const amt = new Prisma.Decimal(row.amount);
      const gap = new Prisma.Decimal(row.extraGap);
      const existing = waiterMap.get(row.waiterMembershipId);
      if (existing) {
        existing.total = existing.total.plus(amt);
        existing.extraGap = existing.extraGap.plus(gap);
        existing.paymentCount += 1;
      } else {
        waiterMap.set(row.waiterMembershipId, {
          waiterMembershipId: row.waiterMembershipId,
          waiterName: row.waiterName,
          total: amt,
          extraGap: gap,
          paymentCount: 1,
        });
      }
    }

    const waiterSummary = Array.from(waiterMap.values())
      .sort((a, b) => Number(b.total) - Number(a.total))
      .map((w) => ({
        waiterMembershipId: w.waiterMembershipId,
        waiterName: w.waiterName,
        totalAmount: w.total.toFixed(2),
        extraGap: w.extraGap.toFixed(2),
        paymentCount: w.paymentCount,
      }));

    const mapped = baseMapped.filter((row) => {
      if (waiterFilter && row.waiterMembershipId !== waiterFilter) {
        return false;
      }
      if (onlyExtra && Number(row.extraGap) <= 0) {
        return false;
      }
      if (!search) return true;
      return (
        row.waiterName.toLowerCase().includes(search) ||
        row.billNumber.toLowerCase().includes(search) ||
        row.tableName.toLowerCase().includes(search) ||
        row.channelLabel.toLowerCase().includes(search) ||
        (row.reference ?? '').toLowerCase().includes(search)
      );
    });

    let totalAmount = new Prisma.Decimal(0);
    let totalExtraGap = new Prisma.Decimal(0);
    for (const row of mapped) {
      totalAmount = totalAmount.plus(new Prisma.Decimal(row.amount));
      totalExtraGap = totalExtraGap.plus(new Prisma.Decimal(row.extraGap));
    }

    const total = mapped.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * limit;
    const items = mapped.slice(start, start + limit);

    return {
      data: {
        channel: channelFilter,
        from: ymd(from),
        to: ymd(to),
        totalAmount: totalAmount.toFixed(2),
        totalExtraGap: totalExtraGap.toFixed(2),
        totalCount: total,
        waiterSummary,
        items,
        pagination: {
          page: safePage,
          limit,
          total,
          totalPages,
        },
      },
    };
  }
}
