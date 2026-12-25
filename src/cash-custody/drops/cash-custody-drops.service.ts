import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DailyCloseService } from '../../daily-close/daily-close.service';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import {
  InitiateCashDropDto,
  ReceiveCashDropDto,
  ResolveCashDropDisputeDto,
} from '../dto/cash-drop.dto';
import {
  CashDropDto,
  ReceiveCashDropResponseDto,
} from '../dto/cash-drop-response.dto';
import { CashCustodyAccessService } from '../access/cash-custody-access.service';
import { CashCustodyReadsService } from '../reads/cash-custody-reads.service';
import {
  INITIATE_COMMAND,
  RECEIVE_COMMAND,
  RESOLVE_COMMAND,
} from '../shared/cash-custody-constants';
import { money, toDropDto } from '../shared/cash-custody-format';
import { CashCustodyIdempotencyService } from '../shared/cash-custody-idempotency.service';

@Injectable()
export class CashCustodyDropsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly dailyClose: DailyCloseService,
    private readonly access: CashCustodyAccessService,
    private readonly idempotency: CashCustodyIdempotencyService,
    private readonly reads: CashCustodyReadsService,
  ) {}

  async initiateDrop(
    userId: string,
    dto: InitiateCashDropDto,
    idempotencyKey?: string,
  ): Promise<CashDropDto> {
    const context = await this.access.requireWaiterOnShift(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(
      context,
      INITIATE_COMMAND,
      key,
      dto,
    );
    if (existing) return existing as unknown as CashDropDto;

    const amount = new Prisma.Decimal(dto.amount);
    if (amount.lte(0)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CASH_DROP_AMOUNT_INVALID',
        errors: { amount: 'CASH_DROP_AMOUNT_INVALID' },
      });
    }

    const summary = await this.reads.summaryForShift(
      context.branchId!,
      context.staffMembershipId!,
      context.shiftSessionId!,
    );
    if (amount.gt(new Prisma.Decimal(summary.undroppedCash))) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CASH_DROP_EXCEEDS_UNDROPPED',
        errors: {
          amount: 'CASH_DROP_EXCEEDS_UNDROPPED',
          undroppedCash: summary.undroppedCash,
        },
      });
    }

    const shift = await this.prisma.shiftSession.findUnique({
      where: { id: context.shiftSessionId! },
    });
    if (!shift) throw new NotFoundException('Shift not found.');

    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      shift.businessDate,
    );

    const now = new Date();
    const payload = await this.prisma.$transaction(async (tx) => {
      const drop = await tx.cashDrop.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: shift.businessDate,
          waiterMembershipId: context.staffMembershipId!,
          waiterShiftSessionId: context.shiftSessionId!,
          declaredAmount: amount,
          currencyCode: 'ETB',
          status: 'INITIATED',
          initiatedAt: now,
        },
      });
      const created = toDropDto(drop);
      await this.idempotency.storeIdempotent(
        tx,
        context,
        INITIATE_COMMAND,
        key,
        dto,
        created,
        drop.id,
      );
      return created;
    });

    await this.opsNotify.notifyCashiers({
      type: OpsEventType.CASH_DROP_PENDING,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'ATTENTION',
      title: 'Cash drop pending',
      body: `${payload.declaredAmount} ETB from waiter awaiting count.`,
      relatedEntityType: 'CashDrop',
      relatedEntityId: payload.cashDropId,
      payload: {
        cashDropId: payload.cashDropId,
        declaredAmount: payload.declaredAmount,
        waiterMembershipId: context.staffMembershipId,
      },
    });

    return payload;
  }

  async receiveDrop(
    userId: string,
    cashDropId: string,
    dto: ReceiveCashDropDto,
    idempotencyKey?: string,
  ): Promise<ReceiveCashDropResponseDto> {
    const context = await this.access.requireCashierOnShift(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(context, RECEIVE_COMMAND, key, {
      cashDropId,
      ...dto,
    });
    if (existing) return existing as unknown as ReceiveCashDropResponseDto;

    const drop = await this.prisma.cashDrop.findFirst({
      where: { id: cashDropId, branchId: context.branchId! },
      include: { dispute: true },
    });
    if (!drop) throw new NotFoundException('Cash drop not found.');
    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      drop.businessDate,
    );
    if (drop.status !== 'INITIATED') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CASH_DROP_NOT_RECEIVABLE',
        errors: { status: drop.status },
      });
    }
    if (drop.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: drop.version,
      });
    }

    const counted = new Prisma.Decimal(dto.countedAmount);
    if (counted.lt(0)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'COUNTED_AMOUNT_INVALID',
        errors: { countedAmount: 'COUNTED_AMOUNT_INVALID' },
      });
    }

    const financialSession = await this.ensureCashierFinancialSession(context);
    const now = new Date();
    const matches = counted.equals(drop.declaredAmount);

    const result = await this.prisma.$transaction(async (tx) => {
      if (matches) {
        const updated = await tx.cashDrop.update({
          where: { id: drop.id },
          data: {
            status: 'RECEIVED',
            countedAmount: counted,
            receivedAt: now,
            resolutionAmount: counted,
            resolvedAt: now,
            cashierFinancialSessionId: financialSession.id,
            receivedByCashierMembershipId: context.staffMembershipId!,
            version: { increment: 1 },
          },
        });
        await this.writeReceiveLedger(
          tx,
          context,
          updated,
          counted,
          financialSession.id,
        );
        const payload: ReceiveCashDropResponseDto = {
          cashDropId: updated.id,
          status: updated.status,
          declaredAmount: money(updated.declaredAmount),
          countedAmount: money(counted),
          acceptedCustodyAmount: money(counted),
          variance: null,
          disputeId: null,
          receivedAt: updated.receivedAt,
          version: updated.version,
        };
        await this.idempotency.storeIdempotent(
          tx,
          context,
          RECEIVE_COMMAND,
          key,
          { cashDropId, ...dto },
          payload,
          drop.id,
        );
        return payload;
      }

      const variance = counted.minus(drop.declaredAmount);
      const updated = await tx.cashDrop.update({
        where: { id: drop.id },
        data: {
          status: 'DISPUTED',
          countedAmount: counted,
          receivedAt: now,
          cashierFinancialSessionId: financialSession.id,
          receivedByCashierMembershipId: context.staffMembershipId!,
          version: { increment: 1 },
        },
      });
      const dispute = await tx.cashDropDispute.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          cashDropId: drop.id,
          declaredAmount: drop.declaredAmount,
          countedAmount: counted,
          variance,
          status: 'OPEN',
        },
      });
      const payload: ReceiveCashDropResponseDto = {
        cashDropId: updated.id,
        status: updated.status,
        declaredAmount: money(updated.declaredAmount),
        countedAmount: money(counted),
        acceptedCustodyAmount: null,
        variance: money(variance),
        disputeId: dispute.id,
        receivedAt: updated.receivedAt,
        version: updated.version,
      };
      await this.idempotency.storeIdempotent(
        tx,
        context,
        RECEIVE_COMMAND,
        key,
        { cashDropId, ...dto },
        payload,
        drop.id,
      );
      return payload;
    });

    await this.opsNotify.notify({
      type: OpsEventType.CASH_DROP_RESOLVED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: result.status === 'DISPUTED' ? 'URGENT' : 'INFO',
      title:
        result.status === 'DISPUTED'
          ? 'Cash drop disputed'
          : 'Cash drop received',
      body:
        result.status === 'DISPUTED'
          ? `Variance ${result.variance} ETB on your drop.`
          : `Cashier accepted ${result.countedAmount} ETB.`,
      recipientMembershipId: drop.waiterMembershipId,
      relatedEntityType: 'CashDrop',
      relatedEntityId: result.cashDropId,
      payload: {
        cashDropId: result.cashDropId,
        status: result.status,
        variance: result.variance,
      },
    });

    return result;
  }

  async resolveDispute(
    userId: string,
    disputeId: string,
    dto: ResolveCashDropDisputeDto,
    idempotencyKey?: string,
  ): Promise<CashDropDto> {
    const context = await this.access.requireCashierOnShift(userId);
    const key = this.idempotency.requireIdempotencyKey(idempotencyKey);
    const existing = await this.idempotency.findIdempotent(context, RESOLVE_COMMAND, key, {
      disputeId,
      ...dto,
    });
    if (existing) return existing as unknown as CashDropDto;

    const dispute = await this.prisma.cashDropDispute.findFirst({
      where: { id: disputeId, branchId: context.branchId! },
      include: { cashDrop: true },
    });
    if (!dispute) throw new NotFoundException('Dispute not found.');
    if (dispute.status !== 'OPEN') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'DISPUTE_NOT_OPEN',
        errors: { status: dispute.status },
      });
    }
    if (dispute.cashDrop.status !== 'DISPUTED') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'CASH_DROP_NOT_DISPUTED',
        errors: { status: dispute.cashDrop.status },
      });
    }

    let resolution: Prisma.Decimal;
    if (dto.resolution === 'ACCEPT_COUNTED') {
      resolution = dispute.countedAmount;
    } else if (dto.resolution === 'ACCEPT_DECLARED') {
      resolution = dispute.declaredAmount;
    } else {
      if (!dto.resolutionAmount) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'RESOLUTION_AMOUNT_REQUIRED',
          errors: { resolutionAmount: 'RESOLUTION_AMOUNT_REQUIRED' },
        });
      }
      resolution = new Prisma.Decimal(dto.resolutionAmount);
      if (resolution.lt(0)) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'RESOLUTION_AMOUNT_INVALID',
          errors: { resolutionAmount: 'RESOLUTION_AMOUNT_INVALID' },
        });
      }
    }

    const financialSessionId =
      dispute.cashDrop.cashierFinancialSessionId ??
      (await this.ensureCashierFinancialSession(context)).id;
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      await tx.cashDropDispute.update({
        where: { id: dispute.id },
        data: {
          status: 'RESOLVED',
          resolutionAmount: resolution,
          resolutionNote: dto.resolutionNote?.trim() || null,
          resolvedByMembershipId: context.staffMembershipId!,
          resolvedAt: now,
        },
      });
      const updated = await tx.cashDrop.update({
        where: { id: dispute.cashDropId },
        data: {
          status: 'RECEIVED',
          resolutionAmount: resolution,
          resolvedAt: now,
          cashierFinancialSessionId: financialSessionId,
          version: { increment: 1 },
        },
        include: { dispute: true, waiter: true },
      });
      await this.writeReceiveLedger(
        tx,
        context,
        updated,
        resolution,
        financialSessionId,
      );
      const payload: CashDropDto = {
        ...toDropDto(updated),
        waiterName: updated.waiter.employeeDisplayName,
        variance: money(dispute.variance),
        disputeId: dispute.id,
        disputeStatus: 'RESOLVED',
      };
      await this.idempotency.storeIdempotent(
        tx,
        context,
        RESOLVE_COMMAND,
        key,
        { disputeId, ...dto },
        payload,
        dispute.id,
      );
      return payload;
    });
  }

  async reopenReconciledSessionIfShiftActive(
    session: {
      id: string;
      status: string;
      shiftSessionId: string;
    },
  ) {
    if (session.status === 'OPEN') return session;
    if (session.status === 'RECONCILED') {
      const shift = await this.prisma.shiftSession.findUnique({
        where: { id: session.shiftSessionId },
        select: { state: true, clockOutAt: true },
      });
      if (shift && !shift.clockOutAt && shift.state === 'OPEN') {
        return this.prisma.cashierFinancialSession.update({
          where: { id: session.id },
          data: {
            status: 'OPEN',
            closedAt: null,
            version: { increment: 1 },
          },
        });
      }
    }
    throw new UnprocessableEntityException({
      status: 422,
      code: 'CASHIER_DRAWER_CLOSED',
      errors: { status: session.status },
    });
  }

  async ensureCashierFinancialSession(context: AuthContextDto) {
    const existing = await this.prisma.cashierFinancialSession.findFirst({
      where: {
        shiftSessionId: context.shiftSessionId!,
      },
    });
    if (existing) {
      return this.reopenReconciledSessionIfShiftActive(existing);
    }

    const shift = await this.prisma.shiftSession.findUnique({
      where: { id: context.shiftSessionId! },
    });
    if (!shift) throw new NotFoundException('Cashier shift not found.');

    try {
      return await this.prisma.cashierFinancialSession.create({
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
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code: string }).code === 'P2002'
      ) {
        const found = await this.prisma.cashierFinancialSession.findFirst({
          where: { shiftSessionId: context.shiftSessionId! },
        });
        if (found) {
          return this.reopenReconciledSessionIfShiftActive(found);
        }
      }
      throw err;
    }
  }

  async writeReceiveLedger(
    tx: Prisma.TransactionClient,
    context: AuthContextDto,
    drop: {
      id: string;
      businessDate: Date;
      waiterShiftSessionId: string;
    },
    amount: Prisma.Decimal,
    cashierFinancialSessionId: string,
  ) {
    await tx.cashLedgerEntry.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        businessDate: drop.businessDate,
        holderType: 'WAITER_SHIFT',
        waiterShiftSessionId: drop.waiterShiftSessionId,
        entryType: 'CASH_DROP_OUT',
        amountDelta: amount.negated(),
        currencyCode: 'ETB',
        sourceType: 'CASH_DROP',
        sourceId: drop.id,
        createdByMembershipId: context.staffMembershipId!,
      },
    });
    await tx.cashLedgerEntry.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        businessDate: drop.businessDate,
        holderType: 'CASHIER_SESSION',
        cashierFinancialSessionId,
        entryType: 'CASH_DROP_IN',
        amountDelta: amount,
        currencyCode: 'ETB',
        sourceType: 'CASH_DROP',
        sourceId: drop.id,
        createdByMembershipId: context.staffMembershipId!,
      },
    });
  }
}
