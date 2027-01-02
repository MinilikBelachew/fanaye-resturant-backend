import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { BillingAccessService } from '../access/billing-access.service';
import { BillingIdempotencyService } from '../shared/billing-idempotency.service';
import { CaslService } from '../../casl/casl.service';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { DailyCloseService } from '../../daily-close/daily-close.service';
import { BankVerifyService } from '../../bank-verify/bank-verify.service';
import { PaymentBanksService } from '../../payment-banks/payment-banks.service';
import {
  CashPaymentResponseDto,
  PaymentDto,
  TransferPaymentResponseDto,
} from '../dto/billing-response.dto';
import {
  CashPaymentDto,
  CorrectPaymentChannelDto,
  TransferPaymentDto,
} from '../dto/payment.dto';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { OpsEventType } from '../../realtime/ops-events';
import {
  checkPayment,
  correctPaymentChannel,
  financialConflict,
  type RefundMethod,
  voidBillPayments,
} from '../financial-guard';
import { paymentPage, paymentBuckets, PaymentRange } from '../payment-pages';
import { normalizeBankKey } from '../../payment-banks/payment-banks.constants';
import {
  CASH_COMMAND,
  TRANSFER_COMMAND,
} from '../shared/billing-constants';
import {
  money,
  toBillDto,
  toPaymentDto,
} from '../shared/billing-format';
import { businessDateUtc } from '../../common/business-date';
import {
  loadReceiptImage,
  resolveVerifyBank,
} from '../shared/billing-receipt';
import { formatTableSessionDisplayName } from '../../floor/shared/floor-session-label.util';

@Injectable()
export class BillingPaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BillingAccessService,
    private readonly idempotency: BillingIdempotencyService,
    private readonly casl: CaslService,
    private readonly dailyClose: DailyCloseService,
    private readonly verifyEt: BankVerifyService,
    private readonly paymentBanks: PaymentBanksService,
    private readonly opsNotify: OpsNotifyService,
  ) {}

  async payCash(
    userId: string,
    billId: string,
    dto: CashPaymentDto,
    idempotencyKey?: string,
  ): Promise<CashPaymentResponseDto> {
    const context = await this.access.requireCollectorOnShift(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(context, CASH_COMMAND, key, {
      billId,
      ...dto,
    });
    if (existing) return existing as unknown as CashPaymentResponseDto;

    const bill = await this.loadPayableBill(context, billId);
    // Cashiers receive waiter cash drops; they collect cash only on later credit bills.
    if (context.roleCode === 'CASHIER' && bill.status !== 'ON_CREDIT') {
      throw new ForbiddenException({
        status: 403,
        code: 'CASHIER_CASH_COLLECT_DISABLED',
        message:
          'Cashiers cannot collect cash on bills. Waiters collect cash and drop it to the cashier.',
        errors: { role: 'CASHIER_CASH_COLLECT_DISABLED' },
      });
    }
    this.access.assertCollectorForBill(context, bill);
    const collectionDate = await this.collectionBusinessDate(context, bill);
    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      collectionDate,
    );
    const due = new Prisma.Decimal(bill.totalAmount).minus(bill.amountPaid);
    const amount = new Prisma.Decimal(dto.amount).toDecimalPlaces(2);
    const tendered = new Prisma.Decimal(dto.cashTendered).toDecimalPlaces(2);
    if (due.lte(0) || amount.lte(0) || amount.gt(due)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'PAYMENT_AMOUNT_INVALID',
        errors: { amount: money(due) },
      });
    }
    if (tendered.lt(amount)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CASH_TENDERED_INSUFFICIENT',
        errors: { cashTendered: 'CASH_TENDERED_INSUFFICIENT' },
      });
    }
    const change = tendered.minus(amount);
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const applied = await this.applyPartialBillPayment(
        tx,
        bill,
        dto.expectedBillVersion,
        amount,
        now,
      );

      const payment = await tx.payment.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: collectionDate,
          billId: bill.id,
          method: 'CASH',
          status: 'SETTLED',
          currencyCode: bill.currencyCode,
          amount,
          collectorMembershipId: context.staffMembershipId!,
          collectorShiftSessionId: context.shiftSessionId!,
          cashTenderedAmount: tendered,
          cashChangeAmount: change,
          collectedAt: now,
          settledAt: now,
        },
      });
      const updatedBill = applied.updatedBill;
      const seating = applied.fullyPaid
        ? await this.markSeatingPaid(tx, bill, context, now, {
            closeCounter: bill.tableSession?.sessionKind === 'COUNTER',
          })
        : await this.loadSeatingSnapshot(tx, bill);
      const payload: CashPaymentResponseDto = {
        payment: toPaymentDto(payment),
        change: money(change),
        remainingAmount: money(applied.remaining),
        bill: {
          billId: updatedBill.id,
          status: updatedBill.status,
          amountPaid: money(updatedBill.amountPaid),
          version: updatedBill.version,
        },
        ...(bill.roomSessionId
          ? {
              roomSession: {
                status: seating.status,
                version: seating.version,
              },
            }
          : bill.outsideOrderId
            ? {
                outsideOrder: {
                  status: seating.status,
                  version: seating.version,
                },
              }
            : {
                tableSession: {
                  status: seating.status,
                  version: seating.version,
                },
              }),
      };
      await this.idempotency.storeIdempotent(
        tx,
        context,
        CASH_COMMAND,
        key,
        { billId, ...dto },
        payload,
        payment.id,
      );
      return payload;
    });

    await this.opsNotify.notifyCashiers({
      type: OpsEventType.PAYMENT_SETTLED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: 'Payment settled',
      body: `Cash payment of ETB ${result.payment.amount} settled.`,
      relatedEntityType: 'Payment',
      relatedEntityId: result.payment.paymentId,
    }).catch(() => {});

    return result;
  }

  async payTransfer(
    userId: string,
    billId: string,
    dto: TransferPaymentDto,
    idempotencyKey?: string,
  ): Promise<TransferPaymentResponseDto> {
    const context = await this.access.requireCollectorOnShift(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(context, TRANSFER_COMMAND, key, {
      billId,
      ...dto,
    });
    if (existing) return existing as unknown as TransferPaymentResponseDto;

    const bill = await this.loadPayableBill(context, billId);
    this.access.assertCollectorForBill(context, bill);
    const collectionDate = await this.collectionBusinessDate(context, bill);
    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      collectionDate,
    );
    const file = await this.prisma.file.findUnique({
      where: { id: dto.fileId },
    });
    if (!file) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'RECEIPT_FILE_MISSING',
        errors: { fileId: 'RECEIPT_FILE_MISSING' },
      });
    }

    const due = new Prisma.Decimal(bill.totalAmount).minus(bill.amountPaid);
    const claimed = new Prisma.Decimal(dto.amount).toDecimalPlaces(2);
    if (due.lte(0) || claimed.lte(0) || claimed.gt(due)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'PAYMENT_AMOUNT_INVALID',
        errors: { amount: money(due) },
      });
    }

    // Waiter-entered portion is what we settle; Verify.ET must cover that portion.
    let settleAmount = claimed;
    let tipAmount: Prisma.Decimal | null = null;
    let verifiedAmountLabel: string | undefined;
    let verifiedAt: Date | null = null;
    let verifiedTimestamp: string | null = null;
    let verifiedBank: string | null = null;
    let resolvedRef = (dto.reference?.trim() || '').toUpperCase();

    const reference = dto.reference?.trim();
    if (this.verifyEt.isEnabled()) {
      const bank = resolveVerifyBank(dto);
      if (!reference && bank === 'cbebirr' && !dto.phoneNumber?.trim()) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'VERIFY_PHONE_REQUIRED',
          errors: { phoneNumber: 'VERIFY_PHONE_REQUIRED' },
        });
      }
      if (!reference && bank === 'boa' && !dto.accountSuffix?.trim()) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'VERIFY_SUFFIX_REQUIRED',
          errors: { accountSuffix: 'VERIFY_SUFFIX_REQUIRED' },
        });
      }

      let verified: Awaited<
        ReturnType<BankVerifyService['verifyPayment']>
      > | null = null;
      if (
        (dto.allowUnverifiedFallback || dto.bankProvider === 'other') &&
        dto.fileId
      ) {
        verified = null;
      } else
        try {
          verified = await this.verifyEt.verifyPayment({
            bank,
            hintChannel: dto.transferChannel,
            reference,
            accountSuffix: dto.accountSuffix,
            phoneNumber: dto.phoneNumber,
            idempotencyKey: `transfer:${bill.id}:${key}`,
            image: await loadReceiptImage(file.path),
          });
        } catch (err: any) {
          const isUnreachable =
            err instanceof ServiceUnavailableException ||
            err?.getStatus?.() === 503 ||
            err?.response?.code === 'VERIFIER_UNREACHABLE';
          if (isUnreachable && dto.allowUnverifiedFallback && dto.fileId) {
            verified = null;
          } else {
            throw err;
          }
        }

      if (verified && !verified.verified) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'TRANSFER_NOT_VERIFIED',
          message: verified.message || 'Bank could not verify this transfer.',
          errors: { reference: 'TRANSFER_NOT_VERIFIED' },
          verifyRequestId: verified.requestId,
          verifyStatus: verified.status,
        });
      }

      if (verified) {
        // 1. Guard against Replayed / Previously Confirmed Receipts
        if (
          verified.confirmationHistory?.confirmedBefore === true ||
          verified.confirmationHistory?.isFirstConfirmation === false
        ) {
          throw new ConflictException({
            status: 409,
            code: 'TRANSFER_ALREADY_USED',
            message:
              'This bank transaction has already been confirmed and processed previously. Reusing receipts or past transfers is not permitted.',
            errors: { reference: 'TRANSFER_ALREADY_USED' },
            verifyRequestId: verified.requestId,
          });
        }

        // Past Payment / Age Recency Guard (max 2 hours / 120 minutes)
        if (verified.timestamp) {
          const transferTime = new Date(verified.timestamp).getTime();
          if (!Number.isNaN(transferTime)) {
            const nowMs = Date.now();
            const ageMs = nowMs - transferTime;
            const MAX_AGE_MS = 2 * 60 * 60 * 1000;
            const CLOCK_DRIFT_MS = 10 * 60 * 1000;

            if (transferTime > nowMs + CLOCK_DRIFT_MS) {
              throw new UnprocessableEntityException({
                status: 422,
                code: 'TRANSFER_INVALID_TIMESTAMP',
                message:
                  'Bank transfer timestamp is in the future. Please check bank receipt details.',
                errors: { reference: 'TRANSFER_INVALID_TIMESTAMP' },
              });
            }

            if (ageMs > MAX_AGE_MS && bill.status !== 'ON_CREDIT') {
              const minutesAgo = Math.floor(ageMs / 60000);
              const hoursAgo = (ageMs / 3600000).toFixed(1);
              throw new UnprocessableEntityException({
                status: 422,
                code: 'TRANSFER_TOO_OLD',
                message: `This bank transfer was completed ${minutesAgo > 120 ? `${hoursAgo} hours` : `${minutesAgo} minutes`} ago (${new Date(transferTime).toLocaleString()}). Only fresh transfers made for this dining visit can be accepted.`,
                errors: { reference: 'TRANSFER_TOO_OLD' },
                transferTimestamp: verified.timestamp,
                ageMinutes: minutesAgo,
              });
            }

            // Check against seating openedAt if available:
            const openedAt =
              bill.tableSession?.openedAt ??
              bill.roomSession?.openedAt ??
              bill.outsideOrder?.openedAt ??
              null;
            if (openedAt) {
              const sessionOpenedMs = new Date(openedAt).getTime();
              if (transferTime < sessionOpenedMs - 30 * 60 * 1000) {
                throw new UnprocessableEntityException({
                  status: 422,
                  code: 'TRANSFER_PREDATES_SESSION',
                  message: `This transfer occurred at ${new Date(transferTime).toLocaleTimeString()}, before this visit began at ${new Date(sessionOpenedMs).toLocaleTimeString()}. Past receipts cannot be applied to this bill.`,
                  errors: { reference: 'TRANSFER_PREDATES_SESSION' },
                  transferTimestamp: verified.timestamp,
                  sessionOpenedAt: openedAt.toISOString(),
                });
              }
            }
          }
        }

        if (verified.amount == null || !Number.isFinite(verified.amount)) {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'TRANSFER_AMOUNT_UNKNOWN',
            message:
              'Bank verified the transfer but did not return an amount. Type a clearer reference or try again.',
            errors: { amount: 'TRANSFER_AMOUNT_UNKNOWN' },
            verifyRequestId: verified.requestId,
          });
        }

        const verifiedAmount = new Prisma.Decimal(
          verified.amount,
        ).toDecimalPlaces(2);
        verifiedAmountLabel = money(verifiedAmount);
        verifiedAt = new Date();
        verifiedTimestamp = verified.timestamp ?? null;
        verifiedBank = verified.bank ?? null;
        if (verified.reference) {
          resolvedRef = verified.reference.trim().toUpperCase();
        }

        if (verifiedAmount.lt(claimed)) {
          const shortfall = claimed.minus(verifiedAmount);
          throw new UnprocessableEntityException({
            status: 422,
            code: 'TRANSFER_UNDER_DUE',
            message: `Verified ${money(verifiedAmount)} ETB for this scan, but waiter entered ${money(claimed)} ETB. Short by ${money(shortfall)} ETB. Bill still has ${money(due)} ETB remaining.`,
            errors: { amount: 'TRANSFER_UNDER_DUE' },
            verifiedAmount: money(verifiedAmount),
            claimedAmount: money(claimed),
            dueAmount: money(due),
            remainingAmount: money(shortfall),
            billRemainingAmount: money(due),
            verifyRequestId: verified.requestId,
          });
        }

        settleAmount = claimed;
        if (verifiedAmount.gt(claimed)) {
          tipAmount = verifiedAmount.minus(claimed);
        }
      }
    }

    const resolvedBankKey =
      normalizeBankKey(verifiedBank) ??
      normalizeBankKey(dto.bankProvider) ??
      (dto.transferChannel === 'TELEBIRR' ? 'telebirr' : 'other');
    await this.paymentBanks.assertBankEnabledForBranch(
      context.tenantId!,
      context.branchId!,
      resolvedBankKey,
    );

    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      // Idempotent retries returned above. A new command must not spend the
      // same proof twice, even on two partial payments by different cashiers.
      const proofKey = context.tenantId + ':receipt:' + dto.fileId;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${proofKey}, 3))`;
      if (
        await tx.transferReceipt.findFirst({
          where: {
            tenantId: context.tenantId!,
            fileId: dto.fileId,
            payment: { status: { in: ['SETTLED', 'VERIFIED'] } },
          },
        })
      )
        financialConflict('TRANSFER_ALREADY_USED');
      if (resolvedRef && resolvedRef !== 'PHOTO_ONLY') {
        const referenceKey = context.tenantId + ':reference:' + resolvedRef;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${referenceKey}, 3))`;
        if (
          await tx.idempotencyCommand.findFirst({
            where: {
              tenantId: context.tenantId!,
              commandType: 'bank_transfer_reference',
              idempotencyKey: resolvedRef,
            },
          })
        )
          financialConflict('TRANSFER_ALREADY_USED');
      }
      const applied = await this.applyPartialBillPayment(
        tx,
        bill,
        dto.expectedBillVersion,
        settleAmount,
        now,
      );

      const payment = await tx.payment.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: collectionDate,
          billId: bill.id,
          method: 'TRANSFER',
          transferChannel: dto.transferChannel,
          bankProvider: resolvedBankKey,
          status: 'SETTLED',
          currencyCode: bill.currencyCode,
          amount: settleAmount,
          collectorMembershipId: context.staffMembershipId!,
          collectorShiftSessionId: context.shiftSessionId!,
          collectedAt: now,
          verifiedAt,
          settledAt: now,
          receipt: {
            create: {
              tenantId: context.tenantId!,
              fileId: dto.fileId,
              capturedByMembershipId: context.staffMembershipId!,
              capturedAt: now,
            },
          },
        },
      });
      const updatedBill = applied.updatedBill;
      const seating = applied.fullyPaid
        ? await this.markSeatingPaid(tx, bill, context, now)
        : await this.loadSeatingSnapshot(tx, bill);
      const payload: TransferPaymentResponseDto = {
        payment: toPaymentDto(payment),
        tipAmount: tipAmount ? money(tipAmount) : undefined,
        verifiedAmount: verifiedAmountLabel,
        remainingAmount: money(applied.remaining),
        bill: {
          billId: updatedBill.id,
          status: updatedBill.status,
          amountPaid: money(updatedBill.amountPaid),
          version: updatedBill.version,
        },
        ...(bill.roomSessionId
          ? {
              roomSession: {
                status: seating.status,
                version: seating.version,
              },
            }
          : bill.outsideOrderId
            ? {
                outsideOrder: {
                  status: seating.status,
                  version: seating.version,
                },
              }
            : {
                tableSession: {
                  status: seating.status,
                  version: seating.version,
                },
              }),
      };
      await this.idempotency.storeIdempotent(
        tx,
        context,
        TRANSFER_COMMAND,
        key,
        { billId, ...dto },
        payload,
        payment.id,
      );

      if (resolvedRef && resolvedRef !== 'PHOTO_ONLY') {
        await tx.idempotencyCommand.upsert({
          where: {
            tenantId_actorUserId_commandType_idempotencyKey: {
              tenantId: context.tenantId!,
              actorUserId: context.userId,
              commandType: 'bank_transfer_reference',
              idempotencyKey: resolvedRef,
            },
          },
          create: {
            tenantId: context.tenantId!,
            actorUserId: context.userId,
            actorStaffMembershipId: context.staffMembershipId,
            commandType: 'bank_transfer_reference',
            idempotencyKey: resolvedRef,
            requestHash: this.idempotency.requestHash({
              reference: resolvedRef,
              billId: bill.id,
            }),
            status: 'SUCCEEDED',
            resourceType: 'Payment',
            resourceId: bill.id,
            responseStatusCode: 200,
            responseBodyJson: {
              billId: bill.id,
              paymentId: payment.id,
              reference: resolvedRef,
              amount: settleAmount.toString(),
              bank: verifiedBank ?? dto.bankProvider ?? null,
              timestamp: verifiedTimestamp,
            },
            completedAt: now,
          },
          update: {
            completedAt: now,
          },
        });
      }

      await tx.auditEvent.create({
        data: {
          tenantId: context.tenantId,
          branchId: context.branchId,
          actorUserId: String(context.userId),
          actorStaffMembershipId: context.staffMembershipId,
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityType: 'PAYMENT',
          entityId: payment.id,
          metadataJson: {
            reference: resolvedRef,
            bank: verifiedBank ?? dto.bankProvider ?? null,
            amount: settleAmount.toString(),
            verifiedAmount:
              resolvedRef === 'PHOTO_ONLY'
                ? null
                : (verifiedAmountLabel ?? settleAmount.toString()),
            tipAmount: tipAmount ? money(tipAmount) : '0.00',
            billId: bill.id,
            timestamp: verifiedTimestamp,
            verifiedAt: verifiedAt?.toISOString() ?? null,
          },
        },
      });

      return payload;
    });

    await this.opsNotify.notifyCashiers({
      type: OpsEventType.PAYMENT_SETTLED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: 'Payment settled',
      body: `Transfer payment of ETB ${result.payment.amount} settled.`,
      relatedEntityType: 'Payment',
      relatedEntityId: result.payment.paymentId,
    }).catch(() => {});

    return result;
  }

  async paymentStats(userId: string, from: string, to: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'Payment',
      'Payment statistics are for cashiers.',
    );
    const valid = /^\d{4}-\d{2}-\d{2}$/;
    if (
      !valid.test(from) ||
      !valid.test(to) ||
      !Number.isFinite(Date.parse(from) + Date.parse(to)) ||
      from > to ||
      Date.parse(to) - Date.parse(from) > 31 * 86400000
    )
      throw new BadRequestException('Invalid payment statistics range');
    return this.prisma.$queryRaw(paymentBuckets(context.branchId!, from, to));
  }

  async listPayments(
    userId: string,
    range?: PaymentRange,
    options?: { scope?: 'branch' | 'mine' },
  ): Promise<{
    data: Array<
      PaymentDto & {
        businessDate: string;
        billId: string;
        billNumber: string;
        tableSessionId: string | null;
        tableDisplayName: string;
        seatingKind: 'table' | 'room' | 'outside' | 'unknown';
        waiterName: string;
        sessionStatus: string;
        tableClosed: boolean;
        hasTransferReceipt: boolean;
        receiptImagePath: string | null;
        bankProvider: string | null;
        verifiedAmount: string | null;
        extraGap: string;
      }
    >;
    totalCollected: string;
    totalCash: string;
    totalTransfer: string;
    totalExtraGap: string;
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    };
  }> {
    const context = await this.access.requireBranch(userId);
    const scope = options?.scope === 'mine' ? 'mine' : 'branch';
    if (scope === 'mine') {
      const canCollect = this.casl.can(context, 'collect', 'Payment');
      const canOperateStation = this.casl.can(context, 'operate', 'Station');
      if (!canCollect && !canOperateStation) {
        throw new ForbiddenException(
          'Only collectors can view their own payments.',
        );
      }
      if (!context.staffMembershipId) {
        throw new ForbiddenException('Active staff membership required.');
      }
    } else {
      this.casl.assertCan(
        context,
        'read',
        'Payment',
        'Payment log is for cashiers.',
      );
    }
    const limit = Math.min(
      200,
      Math.max(1, Math.floor(Number(range?.limit) || 25)),
    );
    const requested = Math.max(1, Math.floor(Number(range?.page) || 1));
    const { stats, payments } = await this.prisma.$transaction(
      async (tx) => {
        const [stats] = await tx.$queryRaw<
          Array<{
            ids: string[];
            total: number;
            collected: string;
            cash: string;
            transfer: string;
            gap: string;
          }>
        >(
          paymentPage(
            context.branchId!,
            range || {},
            limit,
            requested,
            scope === 'mine' ? context.staffMembershipId! : undefined,
          ),
        );
        const rows = await tx.payment.findMany({
          where: { branchId: context.branchId!, id: { in: stats.ids } },
          select: {
            id: true,
            businessDate: true,
            method: true,
            status: true,
            amount: true,
            currencyCode: true,
            transferChannel: true,
            bankProvider: true,
            collectorMembershipId: true,
            collectedAt: true,
            verifiedAt: true,
            settledAt: true,
            billId: true,
            collector: { select: { employeeDisplayName: true } },
            receipt: { select: { file: { select: { path: true } } } },
            bill: {
              select: {
                billNumber: true,
                tableSessionId: true,
                tableSession: {
                  select: {
                    status: true,
                    closedAt: true,
                    customerName: true,
                    table: {
                      select: { displayNumber: true, displayName: true },
                    },
                  },
                },
                roomSession: {
                  select: {
                    status: true,
                    closedAt: true,
                    hotelRoom: { select: { roomNumber: true } },
                  },
                },
                outsideOrder: {
                  select: {
                    status: true,
                    closedAt: true,
                    destinationName: true,
                    customerName: true,
                  },
                },
              },
            },
          },
        });
        const byId = new Map(rows.map((row) => [row.id, row]));
        return { stats, payments: stats.ids.map((id) => byId.get(id)!) };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const total = stats.total;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requested, totalPages);
    const allTransferIds = payments
      .filter((p) => p.method !== 'CASH')
      .map((p) => p.id);
    const gapByPaymentId = new Map<
      string,
      { bank: string | null; verifiedAmount: string | null; extraGap: string }
    >();

    if (allTransferIds.length > 0) {
      const events = await this.prisma.auditEvent.findMany({
        where: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          entityType: 'PAYMENT',
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityId: { in: allTransferIds },
        },
        select: { entityId: true, metadataJson: true },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      });
      for (const ev of events) {
        if (!ev.entityId) continue;
        const meta = ev.metadataJson as Record<string, unknown> | null;
        const bank =
          typeof meta?.bank === 'string' && meta.bank.trim()
            ? meta.bank.trim().toLowerCase()
            : null;
        const verifiedAmount =
          typeof meta?.verifiedAmount === 'string'
            ? meta.verifiedAmount
            : typeof meta?.verifiedAmount === 'number'
              ? meta.verifiedAmount.toFixed(2)
              : null;
        const tipNum = Number(meta?.tipAmount ?? 0);
        const validGap = Number.isFinite(tipNum) && tipNum > 0 ? tipNum : 0;

        gapByPaymentId.set(ev.entityId, {
          bank,
          verifiedAmount,
          extraGap: validGap.toFixed(2),
        });
      }
    }

    return {
      data: payments.map((payment) => {
        const seating = this.paymentSeatingLabel(payment.bill);
        const receiptPath = payment.receipt?.file?.path ?? null;
        const gapInfo = gapByPaymentId.get(payment.id);
        return {
          ...toPaymentDto(payment),
          businessDate: payment.businessDate.toISOString().slice(0, 10),
          billId: payment.billId,
          billNumber: payment.bill.billNumber,
          tableSessionId: payment.bill.tableSessionId,
          tableDisplayName: seating.displayName,
          seatingKind: seating.kind,
          waiterName: payment.collector.employeeDisplayName,
          sessionStatus: seating.sessionStatus,
          tableClosed: seating.closed,
          hasTransferReceipt: Boolean(receiptPath),
          receiptImagePath: receiptPath,
          bankProvider: gapInfo?.bank ?? payment.bankProvider,
          verifiedAmount: gapInfo?.verifiedAmount ?? null,
          extraGap: gapInfo?.extraGap ?? '0.00',
        };
      }),
      totalCollected: Number(stats.collected).toFixed(2),
      totalCash: Number(stats.cash).toFixed(2),
      totalTransfer: Number(stats.transfer).toFixed(2),
      totalExtraGap: Number(stats.gap).toFixed(2),
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async listMyPayments(
    userId: string,
    range?: { from?: string; to?: string; page?: number; limit?: number },
  ) {
    return this.listPayments(userId, range, { scope: 'mine' });
  }

  async setPaymentVerifiedAmount(
    userId: string,
    paymentId: string,
    verifiedAmountRaw: number,
  ) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'Payment',
      'Only cashiers or managers can record verified receipt amounts.',
    );

    if (!Number.isFinite(verifiedAmountRaw) || verifiedAmountRaw <= 0) {
      throw new UnprocessableEntityException({
        status: 422,
        message: 'Enter a valid receipt amount.',
        errors: { verifiedAmount: 'INVALID_AMOUNT' },
      });
    }

    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId, branchId: context.branchId! },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found.');
    }
    if (payment.method === 'CASH') {
      throw new UnprocessableEntityException({
        status: 422,
        message: 'Receipt amount only applies to transfer payments.',
      });
    }

    const billPortion = Number(payment.amount);
    if (verifiedAmountRaw + 0.001 < billPortion) {
      throw new UnprocessableEntityException({
        status: 422,
        message: `Receipt amount cannot be less than the bill amount (ETB ${billPortion.toFixed(2)}).`,
      });
    }

    const verifiedAmount = new Prisma.Decimal(verifiedAmountRaw.toFixed(2));
    const tipAmount = verifiedAmount.minus(new Prisma.Decimal(billPortion.toFixed(2)));

    const existingAudit = await this.prisma.auditEvent.findFirst({
      where: {
        branchId: context.branchId!,
        entityType: 'PAYMENT',
        action: 'TRANSFER_PAYMENT_VERIFIED',
        entityId: payment.id,
      },
    });

    if (existingAudit) {
      const prevMeta =
        (existingAudit.metadataJson as Record<string, unknown> | null) ?? {};
      await this.prisma.auditEvent.update({
        where: { id: existingAudit.id },
        data: {
          metadataJson: {
            ...prevMeta,
            verifiedAmount: verifiedAmount.toFixed(2),
            tipAmount: tipAmount.toFixed(2),
            manuallyEnteredBy: String(context.userId),
          },
        },
      });
    } else {
      await this.prisma.auditEvent.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          actorUserId: String(context.userId),
          actorStaffMembershipId: context.staffMembershipId,
          action: 'TRANSFER_PAYMENT_VERIFIED',
          entityType: 'PAYMENT',
          entityId: payment.id,
          metadataJson: {
            reference: 'PHOTO_ONLY',
            amount: billPortion.toFixed(2),
            verifiedAmount: verifiedAmount.toFixed(2),
            tipAmount: tipAmount.toFixed(2),
            billId: payment.billId,
            manuallyEnteredBy: String(context.userId),
          },
        },
      });
    }

    return {
      data: {
        paymentId: payment.id,
        verifiedAmount: verifiedAmount.toFixed(2),
        extraGap: tipAmount.toFixed(2),
      },
    };
  }

  async getPaymentDetail(userId: string, paymentId: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'read',
      'Payment',
      'Payment detail is for cashiers.',
    );

    const payment = await this.prisma.payment.findFirst({
      where: {
        id: paymentId,
        branchId: context.branchId!,
        status: 'SETTLED',
      },
      include: {
        collector: true,
        receipt: { include: { file: true } },
        bill: {
          include: {
            lines: { orderBy: { sortOrder: 'asc' } },
            tableSession: { include: { table: true } },
            roomSession: { include: { hotelRoom: true } },
            outsideOrder: true,
          },
        },
      },
    });
    if (!payment) throw new NotFoundException('Payment not found.');

    const seating = this.paymentSeatingLabel(payment.bill);
    const receiptPath = payment.receipt?.file?.path ?? null;
    const transferAudit =
      payment.method !== 'CASH'
        ? await this.prisma.auditEvent.findFirst({
            where: {
              branchId: context.branchId!,
              entityType: 'PAYMENT',
              action: 'TRANSFER_PAYMENT_VERIFIED',
              entityId: payment.id,
            },
            select: { metadataJson: true },
          })
        : null;
    const auditBankRaw = (
      transferAudit?.metadataJson as Record<string, unknown> | null
    )?.bank;
    const bankProvider =
      typeof auditBankRaw === 'string' && auditBankRaw.trim()
        ? auditBankRaw.trim().toLowerCase()
        : null;

    return {
      payment: {
        ...toPaymentDto(payment),
        billId: payment.billId,
        billNumber: payment.bill.billNumber,
        tableSessionId: payment.bill.tableSessionId,
        tableDisplayName: seating.displayName,
        seatingKind: seating.kind,
        waiterName: payment.collector.employeeDisplayName,
        sessionStatus: seating.sessionStatus,
        tableClosed: seating.closed,
        hasTransferReceipt: Boolean(receiptPath),
        receiptImagePath: receiptPath,
        receiptCapturedAt: payment.receipt?.capturedAt ?? null,
        bankProvider,
      },
      bill: toBillDto(payment.bill),
    };
  }

  private paymentSeatingLabel(bill: {
    tableSession?: {
      status: string;
      closedAt: Date | null;
      customerName?: string | null;
      table?: {
        displayNumber: string | null;
        displayName: string;
      } | null;
    } | null;
    roomSession?: {
      status: string;
      closedAt: Date | null;
      hotelRoom?: { roomNumber: string } | null;
    } | null;
    outsideOrder?: {
      status: string;
      closedAt: Date | null;
      destinationName: string;
      customerName: string | null;
    } | null;
  }): {
    kind: 'table' | 'room' | 'outside' | 'unknown';
    displayName: string;
    sessionStatus: string;
    closed: boolean;
  } {
    const table = bill.tableSession?.table;
    if (table && bill.tableSession) {
      return {
        kind: 'table',
        displayName: formatTableSessionDisplayName(
          table,
          bill.tableSession.customerName,
        ),
        sessionStatus: bill.tableSession.status,
        closed:
          bill.tableSession.status === 'CLOSED' ||
          Boolean(bill.tableSession.closedAt),
      };
    }
    const room = bill.roomSession?.hotelRoom;
    if (room && bill.roomSession) {
      return {
        kind: 'room',
        displayName: `Room ${room.roomNumber}`,
        sessionStatus: bill.roomSession.status,
        closed:
          bill.roomSession.status === 'CLOSED' ||
          Boolean(bill.roomSession.closedAt),
      };
    }
    const outside = bill.outsideOrder;
    if (outside) {
      return {
        kind: 'outside',
        displayName:
          outside.customerName?.trim() ||
          outside.destinationName ||
          'Outside',
        sessionStatus: outside.status,
        closed:
          outside.status === 'CLOSED' || Boolean(outside.closedAt),
      };
    }
    return {
      kind: 'unknown',
      displayName: 'Seating',
      sessionStatus: 'UNKNOWN',
      closed: false,
    };
  }

  private async loadPayableBill(context: AuthContextDto, billId: string) {
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        tableSession: true,
        roomSession: true,
        outsideOrder: {
          include: {
            station: { select: { id: true, directOrderEnabled: true } },
          },
        },
      },
    });
    if (!bill) throw new NotFoundException('Bill not found.');
    if (!['GENERATED', 'PAYMENT_PENDING', 'ON_CREDIT'].includes(bill.status)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'BILL_NOT_PAYABLE',
        errors: { status: bill.status },
      });
    }
    if (bill.status === 'ON_CREDIT' && !bill.creditCustomerId) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CREDIT_CUSTOMER_REQUIRED',
        message: 'Connect a registered customer before collecting this credit bill.',
      });
    }
    return bill;
  }

  private async collectionBusinessDate(
    context: AuthContextDto,
    bill: { status: string; businessDate: Date },
  ) {
    if (bill.status !== 'ON_CREDIT') return bill.businessDate;
    const [branch, settings] = await Promise.all([
      this.prisma.branch.findUnique({
        where: { id: context.branchId! },
        select: { timezone: true },
      }),
      this.prisma.branchSettings.findUnique({
        where: { branchId: context.branchId! },
        select: { businessDayCutoffHour: true },
      }),
    ]);
    return businessDateUtc(
      new Date(),
      branch?.timezone,
      settings?.businessDayCutoffHour ?? 0,
    );
  }

  private async applyPartialBillPayment(
    tx: Prisma.TransactionClient,
    bill: {
      id: string;
      status?: string;
      totalAmount: Prisma.Decimal;
      amountPaid: Prisma.Decimal;
      version: number;
    },
    expectedVersion: number,
    settleAmount: Prisma.Decimal,
    now: Date,
  ): Promise<{
    updatedBill: {
      id: string;
      status: string;
      amountPaid: Prisma.Decimal;
      version: number;
    };
    fullyPaid: boolean;
    remaining: Prisma.Decimal;
  }> {
    const fresh = await checkPayment(tx, bill.id, expectedVersion);
    if (
      bill.version !== fresh.version ||
      settleAmount.lte(0) ||
      settleAmount.gt(fresh.totalAmount.minus(fresh.amountPaid))
    )
      financialConflict('BILL_CHANGED_RELOAD');
    const nextPaid = new Prisma.Decimal(fresh.amountPaid)
      .plus(settleAmount)
      .toDecimalPlaces(2);
    const fullyPaid = nextPaid.gte(bill.totalAmount);
    const remaining = fullyPaid
      ? new Prisma.Decimal(0)
      : new Prisma.Decimal(bill.totalAmount).minus(nextPaid).toDecimalPlaces(2);

    const updated = await tx.bill.updateMany({
      where: {
        id: bill.id,
        version: expectedVersion,
        status: { in: ['GENERATED', 'PAYMENT_PENDING', 'ON_CREDIT'] },
      },
      data: fullyPaid
        ? {
            status: 'PAID',
            amountPaid: bill.totalAmount,
            paidAt: now,
            creditStatus:
              bill.status === 'ON_CREDIT' || fresh.status === 'ON_CREDIT'
                ? 'SETTLED'
                : undefined,
            version: { increment: 1 },
          }
        : {
            status:
              bill.status === 'ON_CREDIT' || fresh.status === 'ON_CREDIT'
                ? 'ON_CREDIT'
                : 'PAYMENT_PENDING',
            amountPaid: nextPaid,
            version: { increment: 1 },
          },
    });
    if (updated.count !== 1) {
      const latest = await tx.bill.findUnique({ where: { id: bill.id } });
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: latest?.version ?? bill.version,
      });
    }

    const updatedBill = await tx.bill.findUniqueOrThrow({
      where: { id: bill.id },
    });
    return { updatedBill, fullyPaid, remaining };
  }

  private async loadSeatingSnapshot(
    tx: Prisma.TransactionClient,
    bill: {
      tableSessionId: string | null;
      roomSessionId: string | null;
      outsideOrderId?: string | null;
    },
  ): Promise<{ status: string; version: number }> {
    if (bill.tableSessionId) {
      const session = await tx.tableSession.findUniqueOrThrow({
        where: { id: bill.tableSessionId },
        select: { status: true, version: true },
      });
      return session;
    }
    if (bill.roomSessionId) {
      const session = await tx.roomSession.findUniqueOrThrow({
        where: { id: bill.roomSessionId },
        select: { status: true, version: true },
      });
      return session;
    }
    if (bill.outsideOrderId) {
      const order = await tx.outsideOrder.findUniqueOrThrow({
        where: { id: bill.outsideOrderId },
        select: { status: true, version: true },
      });
      return order;
    }
    throw new UnprocessableEntityException({
      status: 422,
      code: 'BILL_SESSION_MISSING',
      errors: { session: 'BILL_SESSION_MISSING' },
    });
  }

  private async markSeatingPaid(
    tx: Prisma.TransactionClient,
    bill: {
      id: string;
      tableSessionId: string | null;
      roomSessionId: string | null;
      outsideOrderId?: string | null;
      tableSession?: { sessionKind: string } | null;
    },
    context: AuthContextDto,
    now: Date,
    opts?: { closeCounter?: boolean },
  ) {
    const autoServeStates = [
      'CONFIRMED',
      'QUEUED',
      'ACKNOWLEDGED',
      'IN_PREPARATION',
      'READY',
      'DELAYED',
    ];
    if (bill.tableSessionId) {
      const session = await tx.tableSession.findUnique({
        where: { id: bill.tableSessionId },
      });
      if (session?.closedAt || session?.status === 'CLOSED') {
        await tx.bill.updateMany({
          where: { id: bill.id, status: 'PAID' },
          data: {
            status: 'CLOSED',
            closedAt: now,
            closedByMembershipId: context.staffMembershipId,
            version: { increment: 1 },
          },
        });
        return session;
      }
      await tx.orderItem.updateMany({
        where: {
          tableSessionId: bill.tableSessionId,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });
      return tx.tableSession.update({
        where: { id: bill.tableSessionId },
        data: opts?.closeCounter
          ? {
              status: 'CLOSED',
              closedAt: now,
              closedByMembershipId: context.staffMembershipId,
              version: { increment: 1 },
            }
          : {
              status: 'PAID',
              version: { increment: 1 },
            },
      });
    }
    if (bill.roomSessionId) {
      const room = await tx.roomSession.findUnique({
        where: { id: bill.roomSessionId },
      });
      if (room?.closedAt || room?.status === 'CLOSED') {
        await tx.bill.updateMany({
          where: { id: bill.id, status: 'PAID' },
          data: {
            status: 'CLOSED',
            closedAt: now,
            closedByMembershipId: context.staffMembershipId,
            version: { increment: 1 },
          },
        });
        return room;
      }
      await tx.orderItem.updateMany({
        where: {
          roomSessionId: bill.roomSessionId,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });
      return tx.roomSession.update({
        where: { id: bill.roomSessionId },
        data: {
          status: 'PAID',
          version: { increment: 1 },
        },
      });
    }
    if (bill.outsideOrderId) {
      await tx.orderItem.updateMany({
        where: {
          outsideOrderId: bill.outsideOrderId,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });
      const existingOutside = await tx.outsideOrder.findUnique({
        where: { id: bill.outsideOrderId },
        select: { destinationType: true, requiresMaterialReturn: true },
      });
      const autoCloseBar =
        existingOutside?.destinationType === 'BAR_COUNTER' &&
        !existingOutside.requiresMaterialReturn;
      return tx.outsideOrder.update({
        where: { id: bill.outsideOrderId },
        data: autoCloseBar
          ? {
              status: 'CLOSED',
              closedAt: now,
              closedByMembershipId: context.staffMembershipId,
              version: { increment: 1 },
            }
          : {
              status: 'PAID',
              version: { increment: 1 },
            },
      });
    }
    throw new UnprocessableEntityException({
      status: 422,
      code: 'BILL_SESSION_MISSING',
      errors: { session: 'BILL_SESSION_MISSING' },
    });
  }

  async voidBillPaymentsAndReopen(
    userId: string,
    billId: string,
    reason: string,
    refundMethod?: RefundMethod,
  ) {
    const context = await this.access.requireBranch(userId);
    if (!['OWNER_ADMIN', 'MANAGER'].includes(context.roleCode)) {
      throw new ForbiddenException(
        'Only a Manager or Owner can void settled payments and reopen a bill.',
      );
    }
    const cleanReason = reason?.trim();
    if (!cleanReason) {
      throw new BadRequestException('A reason is required to void payments.');
    }

    const existing = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      select: { id: true, billNumber: true },
    });
    if (!existing) {
      throw new NotFoundException('Bill not found.');
    }

    const result = await this.prisma.$transaction((tx) =>
      voidBillPayments(tx, {
        billId: existing.id,
        actorMembershipId: context.staffMembershipId!,
        actorUserId: context.userId,
        reason: cleanReason,
        refundMethod,
      }),
    );

    await this.opsNotify
      .notifyCashiers({
        type: OpsEventType.PAYMENT_SETTLED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `Payments voided · ${existing.billNumber}`,
        body: `ETB ${result.refundedAmount.toFixed(2)} voided (${cleanReason}).`,
        relatedEntityType: 'Bill',
        relatedEntityId: existing.id,
      })
      .catch(() => {});

    return {
      data: {
        billId: result.billId,
        status: result.status,
        refundedAmount: result.refundedAmount.toFixed(2),
        affectedPaymentsCount: result.affectedPaymentsCount,
      },
    };
  }

  async correctPaymentChannel(
    userId: string,
    paymentId: string,
    dto: CorrectPaymentChannelDto,
  ) {
    const context = await this.access.requireBranch(userId);
    if (!['OWNER_ADMIN', 'MANAGER'].includes(context.roleCode)) {
      throw new ForbiddenException(
        'Only a Manager or Owner can change a settled payment channel.',
      );
    }

    const cleanReason = dto.reason?.trim();
    if (!cleanReason) {
      throw new BadRequestException(
        'A reason is required to change the payment channel.',
      );
    }

    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId, branchId: context.branchId! },
      include: { bill: { select: { id: true, billNumber: true } } },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found.');
    }

    let resolvedBankKey: string | null = null;
    let resolvedTransferChannel: 'TELEBIRR' | 'BANK' | null = null;
    let verifiedDec: Prisma.Decimal | null = null;

    if (dto.method === 'TRANSFER') {
      const bank = await this.paymentBanks.assertBankEnabledForBranch(
        context.tenantId!,
        context.branchId!,
        dto.bankProvider,
      );
      resolvedBankKey = bank.key;
      resolvedTransferChannel =
        dto.transferChannel ??
        (bank.transferChannelHint === 'TELEBIRR' ? 'TELEBIRR' : 'BANK');

      if (dto.fileId) {
        const file = await this.prisma.file.findUnique({
          where: { id: dto.fileId },
          select: { id: true },
        });
        if (!file) {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'RECEIPT_FILE_MISSING',
            errors: { fileId: 'RECEIPT_FILE_MISSING' },
          });
        }
      }

      if (dto.verifiedAmount !== undefined && dto.verifiedAmount !== '') {
        const num = Number(dto.verifiedAmount);
        const billPortion = Number(payment.amount);
        if (!Number.isFinite(num) || num + 0.001 < billPortion) {
          throw new UnprocessableEntityException({
            status: 422,
            message: `Receipt amount cannot be less than the payment amount (ETB ${billPortion.toFixed(2)}).`,
            errors: { verifiedAmount: 'INVALID_AMOUNT' },
          });
        }
        verifiedDec = new Prisma.Decimal(num.toFixed(2));
      }
    }

    const updated = await this.prisma.$transaction((tx) =>
      correctPaymentChannel(tx, {
        paymentId: payment.id,
        actorMembershipId: context.staffMembershipId!,
        actorUserId: context.userId,
        targetMethod: dto.method,
        bankProvider: resolvedBankKey,
        transferChannel: resolvedTransferChannel,
        fileId: dto.fileId ?? null,
        reference: dto.reference ?? null,
        verifiedAmount: verifiedDec,
        reason: cleanReason,
      }),
    );

    const receiptRow =
      dto.method === 'TRANSFER'
        ? await this.prisma.transferReceipt.findUnique({
            where: { paymentId: payment.id },
            include: { file: { select: { path: true } } },
          })
        : null;

    await this.opsNotify
      .notifyCashiers({
        type: OpsEventType.PAYMENT_SETTLED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'INFO',
        title: `Payment channel updated · ${updated.billNumber}`,
        body:
          updated.method === 'CASH'
            ? `Changed to Cash (${cleanReason}).`
            : `Changed to ${(updated.bankProvider ?? updated.transferChannel ?? 'Transfer').toUpperCase()} (${cleanReason}).`,
        relatedEntityType: 'Payment',
        relatedEntityId: updated.paymentId,
      })
      .catch(() => {});

    return {
      data: {
        ...updated,
        receiptImagePath: receiptRow?.file?.path ?? null,
      },
    };
  }
}
