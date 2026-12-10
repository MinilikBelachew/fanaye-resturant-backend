import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  ReviewReconciliationDto,
  SubmitReconciliationDto,
} from './dto/reconciliation.dto';
import {
  ReconciliationDto,
  ReconciliationListResponseDto,
  ReconciliationPreviewResponseDto,
  ReconciliationSubmitResponseDto,
} from './dto/reconciliation-response.dto';

const SUBMIT_COMMAND = 'cashier.reconcile.submit';

@Injectable()
export class ReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async preview(
    userId: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<ReconciliationPreviewResponseDto> {
    const context = await this.requireCashierOnShift(userId);
    let session = await this.ensureOpenSession(context);
    const totals = await this.computeExpected(
      session.id,
      session.openingFloatAmount,
    );
    const existing = await this.prisma.cashierReconciliation.findUnique({
      where: { cashierFinancialSessionId: session.id },
    });

    // More cash arrived after a closed recon — reopen so cashier can recount.
    if (
      existing &&
      !totals.expectedCash.equals(existing.expectedCashAmount) &&
      (session.status === 'RECONCILED' || session.status === 'CLOSED')
    ) {
      session = await this.prisma.cashierFinancialSession.update({
        where: { id: session.id },
        data: {
          status: 'OPEN',
          closedAt: null,
          version: { increment: 1 },
        },
      });
    }

    const needsResubmit = Boolean(
      existing &&
      !totals.expectedCash.equals(existing.expectedCashAmount) &&
      ['OPEN', 'RECONCILIATION_PENDING'].includes(session.status),
    );

    const bills = await this.computeBillsBreakdown(
      context.staffMembershipId!,
      context.branchId!,
      session.businessDate,
      fromDate,
      toDate,
    );

    return {
      data: {
        cashierFinancialSessionId: session.id,
        openingFloat: money(totals.openingFloat),
        cashDropsReceived: money(totals.cashDropsReceived),
        otherInflows: money(totals.otherInflows),
        otherOutflows: money(totals.otherOutflows),
        expectedCash: money(totals.expectedCash),
        currencyCode: session.currencyCode,
        existingReconciliationId: existing?.id ?? null,
        existingStatus: existing?.status ?? null,
        existingCountedCash: existing ? money(existing.countedCashAmount) : null,
        existingVariance: existing ? money(existing.varianceAmount) : null,
        existingExpectedCash: existing ? money(existing.expectedCashAmount) : null,
        sessionStatus: session.status,
        needsResubmit,
        billsCount: bills.billsCount,
        billsTotalCash: money(bills.billsTotalCash),
        billsTotalDigital: money(bills.billsTotalDigital),
        billsGrandTotal: money(bills.billsGrandTotal),
        digitalVerified: money(bills.digitalVerified),
        digitalPending: money(bills.digitalPending),
        extraGapTotal: money(bills.extraGapTotal),
        extraGapByWaiter: bills.extraGapByWaiter,
      },
    };
  }

  async setOpeningFloat(
    userId: string,
    amount: number,
  ): Promise<ReconciliationPreviewResponseDto> {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_OPENING_FLOAT',
        message: 'Opening float must be zero or a positive amount.',
      });
    }

    const context = await this.requireCashierOnShift(userId);
    const session = await this.ensureOpenSession(context);
    if (!['OPEN', 'RECONCILIATION_PENDING'].includes(session.status)) {
      throw new ConflictException({
        status: 409,
        code: 'SESSION_CLOSED',
        message: 'Cannot change opening float on a closed cashier session.',
      });
    }

    const nextFloat = new Prisma.Decimal(amount.toFixed(2));
    await this.prisma.$transaction(async (tx) => {
      await tx.cashierFinancialSession.update({
        where: { id: session.id },
        data: {
          openingFloatAmount: nextFloat,
          version: { increment: 1 },
        },
      });
      await tx.auditEvent.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          actorUserId: userId,
          actorStaffMembershipId: context.staffMembershipId!,
          action: 'CASHIER_OPENING_FLOAT_SET',
          entityType: 'CASHIER_FINANCIAL_SESSION',
          entityId: session.id,
          metadataJson: {
            previousFloat: session.openingFloatAmount.toString(),
            newFloat: nextFloat.toString(),
          },
        },
      });
    });

    return this.preview(userId);
  }

  async submit(
    userId: string,
    dto: SubmitReconciliationDto,
    idempotencyKey?: string,
  ): Promise<ReconciliationSubmitResponseDto> {
    const context = await this.requireCashierOnShift(userId);
    const key = this.requireIdempotencyKey(idempotencyKey);
    const existingIdempotent = await this.findIdempotent(
      context,
      SUBMIT_COMMAND,
      key,
      dto,
    );
    if (existingIdempotent) {
      return existingIdempotent as unknown as ReconciliationSubmitResponseDto;
    }

    const session = await this.prisma.cashierFinancialSession.findFirst({
      where: {
        id: dto.cashierFinancialSessionId,
        branchId: context.branchId!,
        cashierMembershipId: context.staffMembershipId!,
      },
    });
    if (!session) throw new NotFoundException('Cashier session not found.');
    if (!['OPEN', 'RECONCILIATION_PENDING'].includes(session.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CASHIER_SESSION_NOT_RECONCILABLE',
        errors: { status: session.status },
      });
    }

    const already = await this.prisma.cashierReconciliation.findUnique({
      where: { cashierFinancialSessionId: session.id },
    });

    const totals = await this.computeExpected(
      session.id,
      session.openingFloatAmount,
    );
    const counted = new Prisma.Decimal(dto.countedCash);
    if (counted.lt(0)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'COUNTED_CASH_INVALID',
        errors: { countedCash: 'COUNTED_CASH_INVALID' },
      });
    }
    const variance = counted.minus(totals.expectedCash);
    const comment = dto.comment?.trim() || null;
    if (!variance.equals(0) && !comment) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'RECONCILIATION_VARIANCE_EXPLANATION_REQUIRED',
        errors: { comment: 'RECONCILIATION_VARIANCE_EXPLANATION_REQUIRED' },
      });
    }

    const stale =
      already &&
      !totals.expectedCash.equals(already.expectedCashAmount) &&
      ['OPEN', 'RECONCILIATION_PENDING'].includes(session.status);

    if (already && !stale) {
      throw new ConflictException({
        status: 409,
        code: 'RECONCILIATION_ALREADY_SUBMITTED',
        errors: { reconciliationId: already.id },
      });
    }

    const sessionStatus = variance.equals(0)
      ? 'RECONCILED'
      : 'RECONCILIATION_PENDING';

    const payload = await this.prisma.$transaction(async (tx) => {
      const row = already
        ? await tx.cashierReconciliation.update({
            where: { id: already.id },
            data: {
              expectedCashAmount: totals.expectedCash,
              countedCashAmount: counted,
              varianceAmount: variance,
              cashierComment: comment,
              status: 'SUBMITTED',
              submittedAt: new Date(),
              reviewedAt: null,
              reviewedByMembershipId: null,
              reviewComment: null,
              version: { increment: 1 },
            },
          })
        : await tx.cashierReconciliation.create({
            data: {
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              businessDate: session.businessDate,
              cashierFinancialSessionId: session.id,
              currencyCode: session.currencyCode,
              expectedCashAmount: totals.expectedCash,
              countedCashAmount: counted,
              varianceAmount: variance,
              cashierComment: comment,
              status: 'SUBMITTED',
            },
          });
      await tx.cashierFinancialSession.update({
        where: { id: session.id },
        data: {
          status: sessionStatus,
          version: { increment: 1 },
          closedAt: variance.equals(0) ? new Date() : null,
        },
      });
      const dtoOut = toReconciliationDto(row);
      const wrapped = { data: dtoOut };
      await this.storeIdempotent(
        tx,
        context,
        SUBMIT_COMMAND,
        key,
        dto,
        wrapped,
        row.id,
      );
      return wrapped;
    });

    return payload;
  }

  async listForReview(userId: string): Promise<ReconciliationListResponseDto> {
    const context = await this.requireReviewer(userId);
    const rows = await this.prisma.cashierReconciliation.findMany({
      where: {
        branchId: context.branchId!,
        status: { in: ['SUBMITTED', 'FLAGGED'] },
      },
      include: {
        cashierSession: { include: { cashier: true } },
      },
      orderBy: { submittedAt: 'asc' },
      take: 50,
    });
    return {
      data: rows.map((row) => ({
        ...toReconciliationDto(row),
        cashierName: row.cashierSession.cashier.employeeDisplayName,
        businessDate: ymd(row.businessDate),
      })),
    };
  }

  async approve(
    userId: string,
    reconciliationId: string,
    dto: ReviewReconciliationDto,
  ): Promise<ReconciliationSubmitResponseDto> {
    return this.review(userId, reconciliationId, 'APPROVED', dto);
  }

  async flag(
    userId: string,
    reconciliationId: string,
    dto: ReviewReconciliationDto,
  ): Promise<ReconciliationSubmitResponseDto> {
    return this.review(userId, reconciliationId, 'FLAGGED', dto);
  }

  private async review(
    userId: string,
    reconciliationId: string,
    status: 'APPROVED' | 'FLAGGED',
    dto: ReviewReconciliationDto,
  ): Promise<ReconciliationSubmitResponseDto> {
    const context = await this.requireReviewer(userId);
    const row = await this.prisma.cashierReconciliation.findFirst({
      where: { id: reconciliationId, branchId: context.branchId! },
    });
    if (!row) throw new NotFoundException('Reconciliation not found.');
    if (!['SUBMITTED', 'FLAGGED'].includes(row.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'RECONCILIATION_NOT_REVIEWABLE',
        errors: { status: row.status },
      });
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.cashierReconciliation.update({
        where: { id: row.id },
        data: {
          status,
          reviewedByMembershipId: context.staffMembershipId!,
          reviewedAt: now,
          reviewComment: dto.reviewComment?.trim() || null,
          version: { increment: 1 },
        },
      });
      if (status === 'APPROVED') {
        await tx.cashierFinancialSession.update({
          where: { id: row.cashierFinancialSessionId },
          data: {
            status: 'RECONCILED',
            closedAt: now,
            version: { increment: 1 },
          },
        });
      } else if (status === 'FLAGGED') {
        // Send drawer back for recount — Flag must reopen the cashier session.
        await tx.cashierFinancialSession.update({
          where: { id: row.cashierFinancialSessionId },
          data: {
            status: 'RECONCILIATION_PENDING',
            closedAt: null,
            version: { increment: 1 },
          },
        });
      }
      return next;
    });

    return { data: toReconciliationDto(updated) };
  }

  private async computeExpected(
    cashierFinancialSessionId: string,
    openingFloatAmount: Prisma.Decimal,
  ) {
    const entries = await this.prisma.cashLedgerEntry.findMany({
      where: {
        cashierFinancialSessionId,
        holderType: 'CASHIER_SESSION',
      },
    });

    let cashDropsReceived = new Prisma.Decimal(0);
    let otherInflows = new Prisma.Decimal(0);
    let otherOutflows = new Prisma.Decimal(0);

    for (const entry of entries) {
      if (entry.entryType === 'CASH_DROP_IN') {
        cashDropsReceived = cashDropsReceived.plus(entry.amountDelta);
      } else if (entry.entryType === 'OPENING_FLOAT') {
        // Prefer session float; ignore duplicate ledger float if present.
      } else if (entry.amountDelta.gt(0)) {
        otherInflows = otherInflows.plus(entry.amountDelta);
      } else if (entry.amountDelta.lt(0)) {
        otherOutflows = otherOutflows.plus(entry.amountDelta.abs());
      }
    }

    // Fallback if ledger missing but drops received on session.
    if (cashDropsReceived.equals(0)) {
      const drops = await this.prisma.cashDrop.findMany({
        where: {
          cashierFinancialSessionId,
          status: { in: ['RECEIVED', 'RESOLVED'] },
        },
      });
      cashDropsReceived = drops.reduce(
        (sum, drop) =>
          sum.plus(
            drop.resolutionAmount ?? drop.countedAmount ?? drop.declaredAmount,
          ),
        new Prisma.Decimal(0),
      );
    }

    const openingFloat = new Prisma.Decimal(openingFloatAmount);
    const expectedCash = openingFloat
      .plus(cashDropsReceived)
      .plus(otherInflows)
      .minus(otherOutflows);

    return {
      openingFloat,
      cashDropsReceived,
      otherInflows,
      otherOutflows,
      expectedCash,
    };
  }

  private async computeBillsBreakdown(
    cashierMembershipId: string,
    branchId: string,
    sessionBusinessDate: Date,
    fromDate?: string,
    toDate?: string,
  ) {
    const startDate = fromDate
      ? new Date(`${fromDate}T00:00:00.000Z`)
      : sessionBusinessDate;
    const endDate = toDate
      ? new Date(`${toDate}T23:59:59.999Z`)
      : new Date(sessionBusinessDate.getTime() + 86400000 - 1);

    // Bills relevant to this cashier / branch in the date window
    const bills = await this.prisma.bill.findMany({
      where: {
        branchId,
        generatedAt: { gte: startDate, lte: endDate },
        status: { not: 'VOID' },
        OR: [
          { generatedByMembershipId: cashierMembershipId },
          { closedByMembershipId: cashierMembershipId },
          {
            payments: {
              some: { collectorMembershipId: cashierMembershipId },
            },
          },
        ],
      },
      include: {
        payments: {
          where: {
            status: {
              in: [
                'COLLECTED',
                'VERIFIED',
                'APPROVED',
                'SETTLED',
                'PENDING',
                'VERIFICATION_PENDING',
                'SUBMITTED',
              ],
            },
          },
          include: {
            collector: { select: { id: true, employeeDisplayName: true } },
          },
        },
      },
    });

    const transferPaymentIds = bills
      .flatMap((b) => b.payments)
      .filter((p) => p.method !== 'CASH')
      .map((p) => p.id);

    const tipByPaymentId = new Map<string, Prisma.Decimal>();
    if (transferPaymentIds.length > 0) {
      const events = await this.prisma.auditEvent.findMany({
        where: {
          branchId,
          entityType: 'PAYMENT',
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityId: { in: transferPaymentIds },
        },
        select: { entityId: true, metadataJson: true },
      });
      for (const ev of events) {
        if (!ev.entityId) continue;
        const meta = ev.metadataJson as Record<string, unknown> | null;
        const tipNum = Number(meta?.tipAmount ?? 0);
        if (Number.isFinite(tipNum) && tipNum > 0) {
          tipByPaymentId.set(ev.entityId, new Prisma.Decimal(tipNum.toFixed(2)));
        }
      }
    }

    let cashTotal = new Prisma.Decimal(0);
    let digitalVerified = new Prisma.Decimal(0);
    let digitalPending = new Prisma.Decimal(0);
    let extraGapTotal = new Prisma.Decimal(0);
    const waiterGapMap = new Map<
      string,
      { waiterMembershipId: string; waiterName: string; total: Prisma.Decimal; count: number }
    >();

    for (const bill of bills) {
      for (const payment of bill.payments) {
        const amount = new Prisma.Decimal(payment.amount ?? 0);
        if (payment.method === 'CASH') {
          if (['COLLECTED', 'SETTLED', 'APPROVED'].includes(payment.status)) {
            cashTotal = cashTotal.plus(amount);
          }
        } else {
          // TRANSFER / TELEBIRR / CARD etc.
          const isVerified = [
            'SETTLED',
            'VERIFIED',
            'APPROVED',
          ].includes(payment.status);
          if (isVerified) {
            digitalVerified = digitalVerified.plus(amount);
          } else {
            digitalPending = digitalPending.plus(amount);
          }
          const gap = tipByPaymentId.get(payment.id);
          if (gap && gap.gt(0)) {
            extraGapTotal = extraGapTotal.plus(gap);
            const wid = payment.collectorMembershipId;
            const wName =
              payment.collector?.employeeDisplayName?.trim() || 'Waiter';
            const existing = waiterGapMap.get(wid);
            if (existing) {
              existing.total = existing.total.plus(gap);
              existing.count += 1;
            } else {
              waiterGapMap.set(wid, {
                waiterMembershipId: wid,
                waiterName: wName,
                total: gap,
                count: 1,
              });
            }
          }
        }
      }
    }

    const grandTotal = cashTotal.plus(digitalVerified).plus(digitalPending);
    const extraGapByWaiter = Array.from(waiterGapMap.values())
      .sort((a, b) => Number(b.total) - Number(a.total))
      .map((w) => ({
        waiterMembershipId: w.waiterMembershipId,
        waiterName: w.waiterName,
        extraGap: w.total.toFixed(2),
        count: w.count,
      }));

    return {
      billsCount: bills.length,
      billsTotalCash: cashTotal,
      billsTotalDigital: digitalVerified.plus(digitalPending),
      billsGrandTotal: grandTotal,
      digitalVerified,
      digitalPending,
      extraGapTotal,
      extraGapByWaiter,
    };
  }

  private async ensureOpenSession(context: AuthContextDto) {
    const open = await this.prisma.cashierFinancialSession.findFirst({
      where: {
        shiftSessionId: context.shiftSessionId!,
      },
      orderBy: { openedAt: 'desc' },
    });
    if (open) return open;

    const shift = await this.prisma.shiftSession.findUnique({
      where: { id: context.shiftSessionId! },
    });
    if (!shift) throw new NotFoundException('Cashier shift not found.');

    return this.prisma.cashierFinancialSession.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        businessDate: shift.businessDate,
        cashierMembershipId: context.staffMembershipId!,
        shiftSessionId: context.shiftSessionId!,
        status: 'OPEN',
        openingFloatAmount: 0,
        currencyCode: 'ETB',
      },
    });
  }

  private async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  private async requireCashierOnShift(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'reconcile',
      'CashierDrawer',
      'Reconciliation is for cashiers.',
    );
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }
    return context;
  }

  private async requireReviewer(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (context.roleCode === 'FNB_MANAGER') {
      throw new ForbiddenException('Reconciliation review is for branch managers and owners.');
    }
    // Managers/owners review; manage Report mirrors prior REVIEWER_ROLES.
    this.casl.assertCan(
      context,
      'manage',
      'Report',
      'Reconciliation review is for managers.',
    );
    if (!context.staffMembershipId) {
      throw new ForbiddenException('Staff membership required.');
    }
    return context;
  }

  private requireIdempotencyKey(key?: string): string {
    if (!key?.trim()) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { idempotencyKey: 'required' },
      });
    }
    return key.trim();
  }

  private requestHash(body: unknown): string {
    return createHash('sha256').update(JSON.stringify(body)).digest('hex');
  }

  private async findIdempotent(
    context: AuthContextDto,
    commandType: string,
    key: string,
    body: unknown,
  ) {
    const row = await this.prisma.idempotencyCommand.findUnique({
      where: {
        tenantId_actorUserId_commandType_idempotencyKey: {
          tenantId: context.tenantId!,
          actorUserId: context.userId,
          commandType,
          idempotencyKey: key,
        },
      },
    });
    if (!row) return null;
    if (row.requestHash !== this.requestHash(body)) {
      throw new ConflictException({
        status: 409,
        errors: { idempotencyKey: 'reuseMismatch' },
      });
    }
    return row.responseBodyJson;
  }

  private async storeIdempotent(
    db: Prisma.TransactionClient,
    context: AuthContextDto,
    commandType: string,
    key: string,
    body: unknown,
    response: unknown,
    resourceId: string,
  ) {
    await db.idempotencyCommand.upsert({
      where: {
        tenantId_actorUserId_commandType_idempotencyKey: {
          tenantId: context.tenantId!,
          actorUserId: context.userId,
          commandType,
          idempotencyKey: key,
        },
      },
      create: {
        tenantId: context.tenantId!,
        actorUserId: context.userId,
        actorStaffMembershipId: context.staffMembershipId,
        commandType,
        idempotencyKey: key,
        requestHash: this.requestHash(body),
        status: 'SUCCEEDED',
        resourceType: 'cashier_reconciliation',
        resourceId,
        responseStatusCode: 200,
        responseBodyJson: JSON.parse(
          JSON.stringify(response),
        ) as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
      update: {
        status: 'SUCCEEDED',
        responseBodyJson: JSON.parse(
          JSON.stringify(response),
        ) as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
    });
  }
}

function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

function ymd(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function toReconciliationDto(row: {
  id: string;
  cashierFinancialSessionId: string;
  expectedCashAmount: Prisma.Decimal;
  countedCashAmount: Prisma.Decimal;
  varianceAmount: Prisma.Decimal;
  currencyCode: string;
  status: string;
  cashierComment: string | null;
  submittedAt: Date;
  reviewedAt: Date | null;
  reviewComment: string | null;
  reviewedByMembershipId: string | null;
  version: number;
}): ReconciliationDto {
  return {
    reconciliationId: row.id,
    cashierFinancialSessionId: row.cashierFinancialSessionId,
    expectedCash: money(row.expectedCashAmount),
    countedCash: money(row.countedCashAmount),
    variance: money(row.varianceAmount),
    currencyCode: row.currencyCode,
    status: row.status,
    cashierComment: row.cashierComment,
    submittedAt: row.submittedAt,
    review:
      row.reviewedAt || row.reviewComment || row.reviewedByMembershipId
        ? {
            reviewedAt: row.reviewedAt,
            reviewComment: row.reviewComment,
            reviewedByMembershipId: row.reviewedByMembershipId,
          }
        : null,
    version: row.version,
  };
}
