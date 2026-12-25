import {
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  GetPlatformTransactionsQueryDto,
  PlatformTransactionsResponseDto,
} from '../dto/super-admin-dashboard.dto';
import {
  PAYMENT_BANK_COLORS,
  PAYMENT_BANK_LABELS,
  PAYMENT_MIX_ORDER,
  paymentChannelKey,
} from '../shared/super-admin-payments';

@Injectable()
export class SuperAdminTransactionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async getPlatformTransactions(
    userId: string,
    query: GetPlatformTransactionsQueryDto,
  ): Promise<PlatformTransactionsResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const tenantId = query.tenantId?.trim() || undefined;
    const branchId = query.branchId?.trim() || undefined;
    const methodFilter = (query.method || 'ALL').trim().toUpperCase();
    const channelFilter = query.channel?.trim().toLowerCase() || undefined;
    const statusFilter = query.status?.trim().toUpperCase() || undefined;
    const search = query.search?.trim() || undefined;
    const minAmount =
      query.minAmount != null && Number.isFinite(Number(query.minAmount))
        ? Number(query.minAmount)
        : undefined;
    const maxAmount =
      query.maxAmount != null && Number.isFinite(Number(query.maxAmount))
        ? Number(query.maxAmount)
        : undefined;
    const sortBy = query.sortBy === 'amount' ? 'amount' : 'paidAt';
    const sortDir = query.sortDir === 'asc' ? 'asc' : 'desc';
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));

    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const endRaw = query.endDate?.trim()
      ? new Date(`${query.endDate.trim()}T00:00:00.000Z`)
      : todayUtc;
    const startRaw = query.startDate?.trim()
      ? new Date(`${query.startDate.trim()}T00:00:00.000Z`)
      : new Date(todayUtc.getTime() - 6 * 86_400_000);

    const startBusinessDate = new Date(
      Date.UTC(
        startRaw.getUTCFullYear(),
        startRaw.getUTCMonth(),
        startRaw.getUTCDate(),
      ),
    );
    const endBusinessDate = new Date(
      Date.UTC(
        endRaw.getUTCFullYear(),
        endRaw.getUTCMonth(),
        endRaw.getUTCDate(),
      ),
    );

    const filters: Prisma.PaymentWhereInput[] = [
      { businessDate: { gte: startBusinessDate, lte: endBusinessDate } },
      statusFilter && statusFilter !== 'ALL'
        ? { status: statusFilter }
        : { status: { notIn: ['CANCELLED', 'FAILED', 'VOID'] } },
    ];
    if (tenantId) filters.push({ tenantId });
    if (branchId) filters.push({ branchId });
    if (methodFilter === 'CASH' || methodFilter === 'TRANSFER') {
      filters.push({ method: methodFilter });
    }
    if (minAmount != null || maxAmount != null) {
      filters.push({
        amount: {
          ...(minAmount != null ? { gte: minAmount } : {}),
          ...(maxAmount != null ? { lte: maxAmount } : {}),
        },
      });
    }
    if (search) {
      const amountSearch = Number(search.replace(/,/g, ''));
      filters.push({
        OR: [
          {
            bill: {
              billNumber: { contains: search, mode: 'insensitive' },
            },
          },
          {
            collector: {
              employeeDisplayName: {
                contains: search,
                mode: 'insensitive',
              },
            },
          },
          {
            tenant: {
              displayName: { contains: search, mode: 'insensitive' },
            },
          },
          {
            branch: {
              name: { contains: search, mode: 'insensitive' },
            },
          },
          {
            bankProvider: { contains: search, mode: 'insensitive' },
          },
          {
            transferChannel: { contains: search, mode: 'insensitive' },
          },
          {
            status: { contains: search, mode: 'insensitive' },
          },
          {
            tenant: {
              legalName: { contains: search, mode: 'insensitive' },
            },
          },
          ...(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            search,
          )
            ? [{ id: search }]
            : []),
          ...(Number.isFinite(amountSearch)
            ? [{ amount: amountSearch }]
            : []),
        ],
      });
    }

    const mixWhere: Prisma.PaymentWhereInput = { AND: filters };
    if (channelFilter === 'cash') {
      filters.push({ method: 'CASH' });
    } else if (channelFilter) {
      filters.push({
        method: 'TRANSFER',
        OR: [
          {
            bankProvider: { equals: channelFilter, mode: 'insensitive' },
          },
          {
            transferChannel: {
              contains: channelFilter,
              mode: 'insensitive',
            },
          },
        ],
      });
    }
    const where: Prisma.PaymentWhereInput = { AND: filters };

    const orderBy: Prisma.PaymentOrderByWithRelationInput[] =
      sortBy === 'amount'
        ? [{ amount: sortDir }, { createdAt: 'desc' }]
        : [
            { settledAt: sortDir },
            { collectedAt: sortDir },
            { createdAt: sortDir },
          ];

    const [total, rows, aggregates, mixRows, catalogBanks] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        orderBy: [...orderBy, { id: sortDir }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          amount: true,
          currencyCode: true,
          method: true,
          transferChannel: true,
          bankProvider: true,
          status: true,
          businessDate: true,
          settledAt: true,
          collectedAt: true,
          initiatedAt: true,
          createdAt: true,
          tenantId: true,
          branchId: true,
          tenant: { select: { displayName: true, legalName: true } },
          branch: { select: { name: true } },
          collector: { select: { employeeDisplayName: true } },
          bill: { select: { id: true, billNumber: true } },
        },
      }),
      this.prisma.payment.groupBy({
        by: ['method'],
        where,
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.payment.findMany({
        where: mixWhere,
        select: {
          id: true,
          amount: true,
          method: true,
          transferChannel: true,
          bankProvider: true,
          status: true,
        },
      }),
      this.prisma.paymentBank.findMany({
        select: { key: true, label: true },
        orderBy: { sortOrder: 'asc' },
      }),
    ]);

    const paymentIds = rows.map((r) => r.id);
    const refByPaymentId = new Map<string, string>();
    if (paymentIds.length > 0) {
      const events = await this.prisma.auditEvent.findMany({
        where: {
          entityType: 'PAYMENT',
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityId: { in: paymentIds },
        },
        select: { entityId: true, metadataJson: true, occurredAt: true },
        orderBy: { occurredAt: 'desc' },
      });
      for (const ev of events) {
        if (!ev.entityId || refByPaymentId.has(ev.entityId)) continue;
        const meta = ev.metadataJson as Record<string, unknown> | null;
        if (typeof meta?.reference === 'string' && meta.reference.trim()) {
          refByPaymentId.set(ev.entityId, meta.reference.trim());
        }
      }
    }

    let cashAmount = 0;
    let transferAmount = 0;
    let count = 0;
    for (const g of aggregates) {
      const amt = Number(g._sum.amount ?? 0);
      const c = g._count._all;
      count += c;
      if (g.method === 'CASH') cashAmount += amt;
      else transferAmount += amt;
    }

    const data = rows.map((p) => {
      const paidAt =
        p.settledAt ?? p.collectedAt ?? p.initiatedAt ?? p.createdAt;
      return {
        id: p.id,
        paidAt: paidAt.toISOString(),
        businessDate: p.businessDate.toISOString().slice(0, 10),
        tenantId: p.tenantId,
        tenantName: p.tenant.displayName || p.tenant.legalName || 'Tenant',
        branchId: p.branchId,
        branchName: p.branch.name,
        method: p.method,
        transferChannel: p.transferChannel,
        bankProvider: p.bankProvider,
        amount: Number(p.amount),
        currencyCode: p.currencyCode,
        status: p.status,
        billNumber: p.bill?.billNumber ?? null,
        billId: p.bill?.id ?? null,
        collectorName: p.collector?.employeeDisplayName ?? null,
        reference: refByPaymentId.get(p.id) ?? null,
      };
    });

    const paymentMix = await this.buildTransactionPaymentMix(
      mixRows,
      catalogBanks,
    );
    const channels = [
      { key: 'cash', label: 'Cash' },
      ...catalogBanks.map((bank) => ({
        key: bank.key.toLowerCase(),
        label: bank.label,
      })),
    ];

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      summary: {
        totalAmount: cashAmount + transferAmount,
        cashAmount,
        transferAmount,
        count,
      },
      paymentMix,
      channels,
    };
  }

  private async buildTransactionPaymentMix(
    payments: Array<{
      id: string;
      amount: Prisma.Decimal | number;
      method: string;
      transferChannel: string | null;
      bankProvider: string | null;
      status: string;
    }>,
    catalogBanks: Array<{ key: string; label: string }>,
  ) {
    const bankLabelByKey = new Map(
      catalogBanks.map((bank) => [bank.key.toLowerCase(), bank.label]),
    );
    const unresolvedTransferIds = payments
      .filter(
        (payment) =>
          payment.method !== 'CASH' && !(payment.bankProvider || '').trim(),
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
    for (const payment of payments) {
      if (['CANCELLED', 'FAILED', 'VOID'].includes(payment.status)) continue;
      const id = paymentChannelKey(
        payment,
        auditBankByPaymentId.get(payment.id),
      );
      mixMap.set(id, (mixMap.get(id) || 0) + Number(payment.amount));
    }
    const mixTotal =
      [...mixMap.values()].reduce((sum, amount) => sum + amount, 0) || 1;
    return [...mixMap.entries()]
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
  }
}
