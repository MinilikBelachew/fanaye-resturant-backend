import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;
export function financialConflict(code: string): never {
  const messages: Record<string, string> = {
    PENDING_ORDER_APPROVAL:
      'Resolve the pending order approval before collecting payment.',
    BILL_CHANGED_RELOAD:
      'This bill changed. Refresh it and check the new balance.',
    AUTHORIZED_ADJUSTMENT_REQUIRED:
      'This bill has been settled. An authorized adjustment is required.',
    AUTHORIZED_REFUND_REQUIRED:
      'This cancellation would leave an overpayment. Review the refund first.',
    DAILY_CLOSE_LOCKED:
      'The business day is locked. Request an authorized adjustment.',
    BILL_RECONCILIATION_REQUIRED:
      'The bill and its supporting records disagree. Ask a manager to reconcile them.',
    TRANSFER_ALREADY_USED:
      'This transfer receipt or reference has already been used.',
  };
  throw new ConflictException({
    status: 409,
    code,
    message:
      messages[code] ??
      'The order changed. Refresh and review it before continuing.',
    errors: { bill: code },
  });
}

// Shared branch lock for writers, exclusive for closing. A second lock serializes
// only the seating being billed so unrelated tables can continue in parallel.
export async function lockBranch(tx: Tx, branchId: string, closing = false) {
  if (closing)
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${branchId}, 1))`;
  else
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${branchId}, 1))`;
}

type Seat = {
  branchId: string;
  businessDate: Date;
  tableSessionId?: string | null;
  roomSessionId?: string | null;
  outsideOrderId?: string | null;
};
export async function lockSeat(tx: Tx, seat: Seat) {
  await lockBranch(tx, seat.branchId);
  const id = seat.tableSessionId ?? seat.roomSessionId ?? seat.outsideOrderId;
  if (!id) financialConflict('MISSING_SEATING');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 2))`;
  const day = await tx.operationalDailyClose.findUnique({
    where: {
      branchId_businessDate: {
        branchId: seat.branchId,
        businessDate: seat.businessDate,
      },
    },
    select: { status: true },
  });
  if (day?.status === 'LOCKED') financialConflict('DAILY_CLOSE_LOCKED');
}

export async function checkGeneration(
  tx: Tx,
  items: { id: string; version: number }[],
) {
  const first = await tx.orderItem.findUniqueOrThrow({
    where: { id: items[0].id },
  });
  await lockSeat(tx, first);
  const current = await tx.orderItem.findMany({
    where: {
      branchId: first.branchId,
      tableSessionId: first.tableSessionId,
      roomSessionId: first.roomSessionId,
      outsideOrderId: first.outsideOrderId,
      cancelledAt: null,
      state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
    },
    select: { id: true, version: true, state: true },
  });
  const versions = new Map(items.map((i) => [i.id, i.version]));
  if (
    current.length !== items.length ||
    current.some(
      (i) =>
        versions.get(i.id) !== i.version ||
        ['CANCELLATION_REQUESTED', 'CHANGE_REQUESTED'].includes(i.state),
    )
  )
    financialConflict('ORDER_CHANGED_RELOAD');
}

export async function checkPayment(tx: Tx, id: string, version: number) {
  const seat = await tx.bill.findUniqueOrThrow({ where: { id } });
  await lockSeat(tx, seat);
  const bill = await tx.bill.findUniqueOrThrow({
    where: { id },
    include: {
      lines: {
        where: { chargeStatus: 'CHARGED' },
        include: { orderItem: { include: { modifiers: true } } },
      },
      payments: { where: { status: { in: ['SETTLED', 'VERIFIED'] } } },
    },
  });
  if (
    bill.version !== version ||
    !['GENERATED', 'PAYMENT_PENDING', 'ON_CREDIT'].includes(bill.status)
  )
    financialConflict('BILL_CHANGED_RELOAD');
  let total = new Prisma.Decimal(0);
  for (const line of bill.lines) {
    const item = line.orderItem;
    if (item) {
      if (['CANCELLATION_REQUESTED', 'CHANGE_REQUESTED'].includes(item.state))
        financialConflict('PENDING_ORDER_APPROVAL');
      const price = item.modifiers.reduce(
        (v, m) => v.plus(m.priceDeltaSnapshot),
        item.unitPriceSnapshot,
      );
      if (
        item.cancelledAt ||
        ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(item.state) ||
        !price.mul(item.quantity).eq(line.lineTotal)
      )
        financialConflict('BILL_RECONCILIATION_REQUIRED');
    }
    total = total.plus(line.lineTotal);
  }
  const paid = bill.payments.reduce(
    (sum, p) => sum.plus(p.amount),
    new Prisma.Decimal(0),
  );
  if (!total.eq(bill.totalAmount) || !paid.eq(bill.amountPaid))
    financialConflict('BILL_RECONCILIATION_REQUIRED');
  return bill;
}

export async function lockItem(
  tx: Tx,
  id: string,
  version: number,
  allowServed = false,
) {
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id } });
  await lockSeat(tx, item);
  const fresh = await tx.orderItem.findUniqueOrThrow({ where: { id } });
  const terminalStates = allowServed
    ? ['CANCELLED', 'VOIDED']
    : ['SERVED', 'CANCELLED', 'VOIDED'];
  if (
    fresh.version !== version ||
    fresh.cancelledAt ||
    terminalStates.includes(fresh.state)
  )
    financialConflict('ORDER_ITEM_CHANGED');
  return fresh;
}

export type SettlementAction = 'NONE' | 'REFUND_EXCESS' | 'VOID_AND_REOPEN';
export type RefundMethod = 'CASH' | 'TRANSFER';

export interface BillSettlementOptions {
  settlementAction?: SettlementAction;
  refundMethod?: RefundMethod;
  actorUserId?: string;
}

const ZERO = new Prisma.Decimal(0);

async function assertBillSupportsAdjustment(
  tx: Tx,
  bill: { id: string; status: string; roomSessionId: string | null },
  settlementAction: SettlementAction,
) {
  const isPaidOrClosed = ['PAID', 'CLOSED', 'REOPENED'].includes(bill.status);
  const isOpenBill = ['GENERATED', 'PAYMENT_PENDING'].includes(bill.status);
  if (!isOpenBill && !(isPaidOrClosed && settlementAction !== 'NONE')) {
    financialConflict('AUTHORIZED_ADJUSTMENT_REQUIRED');
  }
  if (bill.roomSessionId) {
    const posted = await tx.roomFolioCharge.findFirst({
      where: { billId: bill.id, voidedAt: null },
      select: { id: true },
    });
    if (posted) financialConflict('AUTHORIZED_ADJUSTMENT_REQUIRED');
  }
}

async function adjustCashierDrawerForWaiterCashRefund(
  tx: Tx,
  branchId: string,
  businessDate: Date,
  billId: string,
  actorMembershipId: string,
  refundedByWaiterShift: Map<string, Prisma.Decimal>,
) {
  if (
    refundedByWaiterShift.size === 0 ||
    typeof tx.cashDrop?.findMany !== 'function' ||
    typeof tx.cashLedgerEntry?.create !== 'function'
  ) {
    return;
  }

  for (const [shiftSessionId, refundedCash] of refundedByWaiterShift.entries()) {
    if (refundedCash.lte(0)) continue;
    const isCashierShift =
      typeof tx.cashierFinancialSession?.findUnique === 'function'
        ? await tx.cashierFinancialSession.findUnique({
            where: { shiftSessionId },
            select: { id: true },
          })
        : null;
    // Direct Cashier cash payments already reduce `directCashPayments` in daily close;
    // only reduce a Cashier drawer ledger when Waiter-collected cash was already dropped.
    if (isCashierShift) continue;

    const drops = await tx.cashDrop.findMany({
      where: {
        waiterShiftSessionId: shiftSessionId,
        status: { in: ['RECEIVED', 'RESOLVED'] },
        cashierFinancialSessionId: { not: null },
      },
      orderBy: { receivedAt: 'desc' },
      select: {
        cashierFinancialSessionId: true,
        resolutionAmount: true,
        countedAmount: true,
        declaredAmount: true,
      },
    });
    const droppedTotal = drops.reduce(
      (sum, d) =>
        sum.plus(d.resolutionAmount ?? d.countedAmount ?? d.declaredAmount),
      ZERO,
    );
    if (droppedTotal.lte(0)) continue;

    const remainingSettledCash =
      typeof tx.payment?.findMany === 'function'
        ? await tx.payment.findMany({
            where: {
              collectorShiftSessionId: shiftSessionId,
              method: 'CASH',
              status: 'SETTLED',
            },
            select: { amount: true },
          })
        : [];
    const remainingCash = remainingSettledCash.reduce(
      (sum, p) => sum.plus(p.amount),
      ZERO,
    );
    const cashBeforeRefund = remainingCash.plus(refundedCash);
    const overDropBefore = Prisma.Decimal.max(
      ZERO,
      droppedTotal.minus(cashBeforeRefund),
    );
    const overDropAfter = Prisma.Decimal.max(
      ZERO,
      droppedTotal.minus(remainingCash),
    );
    const drawerAdjust = overDropAfter.minus(overDropBefore).toDecimalPlaces(2);
    if (drawerAdjust.lte(0)) continue;

    const openDrawer =
      (await tx.cashierFinancialSession?.findFirst?.({
        where: { branchId, status: 'OPEN' },
        orderBy: { openedAt: 'desc' },
        select: { id: true },
      })) ?? null;
    const targetDrawerId =
      openDrawer?.id ?? drops[0]?.cashierFinancialSessionId ?? null;
    if (!targetDrawerId) continue;

    await tx.cashLedgerEntry.create({
      data: {
        tenantId: (
          await tx.bill.findUniqueOrThrow({
            where: { id: billId },
            select: { tenantId: true },
          })
        ).tenantId,
        branchId,
        businessDate,
        holderType: 'CASHIER_SESSION',
        cashierFinancialSessionId: targetDrawerId,
        entryType: 'APPROVED_ADJUSTMENT',
        amountDelta: drawerAdjust.neg(),
        sourceType: 'ADJUSTMENT',
        sourceId: billId,
        createdByMembershipId: actorMembershipId,
      },
    });
  }
}

export async function settleBillPaymentsForAdjustment(
  tx: Tx,
  params: {
    bill: {
      id: string;
      tenantId: string;
      branchId: string;
      businessDate: Date;
      status: string;
      amountPaid: Prisma.Decimal;
      paidAt: Date | null;
      tableSessionId: string | null;
      roomSessionId: string | null;
      outsideOrderId: string | null;
    };
    newBillTotal: Prisma.Decimal;
    settlementAction: SettlementAction;
    refundMethod?: RefundMethod;
    actorMembershipId: string;
    actorUserId?: string;
    reason: string;
    metadata?: Record<string, unknown>;
  },
): Promise<{
  nextAmountPaid: Prisma.Decimal;
  refundedAmount: Prisma.Decimal;
  nextStatus: string;
  nextPaidAt: Date | null;
  affectedPayments: Array<{
    paymentId: string;
    method: string;
    previousAmount: string;
    newAmount: string;
    cancelled: boolean;
  }>;
}> {
  const {
    bill,
    newBillTotal,
    settlementAction,
    refundMethod,
    actorMembershipId,
    actorUserId,
    reason,
    metadata,
  } = params;
  const now = new Date();
  const currentPaid = new Prisma.Decimal(bill.amountPaid).toDecimalPlaces(2);

  if (settlementAction === 'NONE') {
    if (newBillTotal.lt(currentPaid)) {
      financialConflict('AUTHORIZED_REFUND_REQUIRED');
    }
    const settled =
      newBillTotal.eq(currentPaid) &&
      (currentPaid.gt(0) || newBillTotal.eq(0));
    return {
      nextAmountPaid: currentPaid,
      refundedAmount: ZERO,
      nextStatus: settled ? 'PAID' : bill.status,
      nextPaidAt: settled ? (bill.paidAt ?? now) : bill.paidAt,
      affectedPayments: [],
    };
  }

  const voidAll = settlementAction === 'VOID_AND_REOPEN';
  const targetRefund = voidAll
    ? currentPaid
    : Prisma.Decimal.max(ZERO, currentPaid.minus(newBillTotal)).toDecimalPlaces(2);

  const affectedPayments: Array<{
    paymentId: string;
    method: string;
    previousAmount: string;
    newAmount: string;
    cancelled: boolean;
  }> = [];

  if (targetRefund.gt(0) || voidAll) {
    const activePayments =
      typeof tx.payment?.findMany === 'function'
        ? await tx.payment.findMany({
            where: { billId: bill.id, status: { in: ['SETTLED', 'VERIFIED'] } },
            orderBy: [{ settledAt: 'desc' }, { createdAt: 'desc' }],
          })
        : [];

    const ordered = [...activePayments].sort((a, b) => {
      if (!refundMethod) return 0;
      const aMatch =
        refundMethod === 'CASH' ? a.method === 'CASH' : a.method !== 'CASH';
      const bMatch =
        refundMethod === 'CASH' ? b.method === 'CASH' : b.method !== 'CASH';
      if (aMatch === bMatch) return 0;
      return aMatch ? -1 : 1;
    });

    let remaining = targetRefund;
    const refundedByWaiterShift = new Map<string, Prisma.Decimal>();

    for (const p of ordered) {
      if (!voidAll && remaining.lte(0)) break;
      const prevAmt = new Prisma.Decimal(p.amount).toDecimalPlaces(2);
      const deduct = voidAll
        ? prevAmt
        : Prisma.Decimal.min(prevAmt, remaining).toDecimalPlaces(2);
      if (deduct.lte(0)) continue;

      const nextAmt = prevAmt.minus(deduct).toDecimalPlaces(2);
      if (nextAmt.lte(0)) {
        await tx.payment.update({
          where: { id: p.id },
          data: {
            status: 'CANCELLED',
            cancelledAt: now,
            version: { increment: 1 },
          },
        });
        affectedPayments.push({
          paymentId: p.id,
          method: p.method,
          previousAmount: prevAmt.toFixed(2),
          newAmount: '0.00',
          cancelled: true,
        });
      } else {
        await tx.payment.update({
          where: { id: p.id },
          data: {
            amount: nextAmt,
            version: { increment: 1 },
          },
        });
        // Keep transfer tip calculations coherent if this receipt was verified.
        if (
          p.method !== 'CASH' &&
          typeof tx.auditEvent?.findFirst === 'function'
        ) {
          const latestVerify = await tx.auditEvent.findFirst({
            where: {
              branchId: bill.branchId,
              entityType: 'PAYMENT',
              action: 'TRANSFER_PAYMENT_VERIFIED',
              entityId: p.id,
            },
            orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          });
          if (latestVerify) {
            const meta =
              (latestVerify.metadataJson as Record<string, unknown> | null) ??
              {};
            const tipNum = Number(meta.tipAmount ?? 0);
            const tipDec =
              Number.isFinite(tipNum) && tipNum > 0
                ? new Prisma.Decimal(tipNum.toFixed(2))
                : ZERO;
            await tx.auditEvent.create({
              data: {
                tenantId: bill.tenantId,
                branchId: bill.branchId,
                actorUserId: actorUserId ?? null,
                actorStaffMembershipId: actorMembershipId,
                entityType: 'PAYMENT',
                entityId: p.id,
                action: 'TRANSFER_PAYMENT_VERIFIED',
                reason: `Adjusted verified receipt after refund: ${reason}`,
                metadataJson: {
                  ...meta,
                  amount: nextAmt.toFixed(2),
                  verifiedAmount: nextAmt.plus(tipDec).toFixed(2),
                  tipAmount: tipDec.toFixed(2),
                },
              },
            });
          }
        }
        affectedPayments.push({
          paymentId: p.id,
          method: p.method,
          previousAmount: prevAmt.toFixed(2),
          newAmount: nextAmt.toFixed(2),
          cancelled: false,
        });
      }

      if (p.method === 'CASH' && p.collectorShiftSessionId) {
        const existing = refundedByWaiterShift.get(p.collectorShiftSessionId) ?? ZERO;
        refundedByWaiterShift.set(
          p.collectorShiftSessionId,
          existing.plus(deduct),
        );
      }
      remaining = Prisma.Decimal.max(ZERO, remaining.minus(deduct)).toDecimalPlaces(2);
    }

    if (!voidAll && remaining.gt(0.01)) {
      financialConflict('BILL_RECONCILIATION_REQUIRED');
    }

    await adjustCashierDrawerForWaiterCashRefund(
      tx,
      bill.branchId,
      bill.businessDate,
      bill.id,
      actorMembershipId,
      refundedByWaiterShift,
    );
  }

  const refundedTotal = affectedPayments.reduce(
    (s, a) => s.plus(a.previousAmount).minus(a.newAmount),
    ZERO,
  );
  const nextAmountPaid = voidAll
    ? ZERO
    : Prisma.Decimal.max(
        ZERO,
        currentPaid.minus(refundedTotal),
      ).toDecimalPlaces(2);

  if (refundedTotal.gt(0) || voidAll) {
    await tx.auditEvent.create({
      data: {
        tenantId: bill.tenantId,
        branchId: bill.branchId,
        actorUserId: actorUserId ?? null,
        actorStaffMembershipId: actorMembershipId,
        entityType: 'BILL',
        entityId: bill.id,
        action: voidAll ? 'BILL_PAYMENT_VOIDED' : 'BILL_PAYMENT_REFUNDED',
        reason,
        metadataJson: {
          billId: bill.id,
          settlementAction,
          refundMethod: refundMethod ?? null,
          previousAmountPaid: currentPaid.toFixed(2),
          newAmountPaid: nextAmountPaid.toFixed(2),
          refundedAmount: refundedTotal.toFixed(2),
          newBillTotal: newBillTotal.toFixed(2),
          affectedPayments,
          ...(metadata ?? {}),
        },
      },
    });
  }

  if (voidAll) {
    const isZero = newBillTotal.lte(0);
    return {
      nextAmountPaid: ZERO,
      refundedAmount: refundedTotal,
      nextStatus: isZero ? 'PAID' : 'GENERATED',
      nextPaidAt: isZero ? now : null,
      affectedPayments,
    };
  }

  const keepSettled = ['PAID', 'CLOSED'].includes(bill.status);
  const settledNow = newBillTotal.eq(nextAmountPaid);
  return {
    nextAmountPaid,
    refundedAmount: refundedTotal,
    nextStatus:
      keepSettled || settledNow
        ? bill.status === 'CLOSED'
          ? 'CLOSED'
          : 'PAID'
        : bill.status,
    nextPaidAt: keepSettled || settledNow ? (bill.paidAt ?? now) : bill.paidAt,
    affectedPayments,
  };
}

export async function cancelCharge(
  tx: Tx,
  itemId: string,
  actor: string,
  reason: string,
  disposition?: 'NOT_COOKED' | 'COOKED_WASTE',
  settlementOpts?: BillSettlementOptions,
) {
  const settlementAction = settlementOpts?.settlementAction ?? 'NONE';
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id: itemId } });
  const lines = await tx.billLine.findMany({
    where: { orderItemId: itemId, chargeStatus: 'CHARGED' },
    include: { bill: true },
  });
  if (lines.length > 1) financialConflict('DUPLICATE_BILL_LINE');
  const line = lines[0];
  let refundedAmount = ZERO;
  const billId: string | null = line?.billId ?? null;
  if (line) {
    const bill = line.bill;
    await assertBillSupportsAdjustment(tx, bill, settlementAction);
    const total = Prisma.Decimal.max(
      ZERO,
      new Prisma.Decimal(bill.totalAmount).minus(line.lineTotal),
    ).toDecimalPlaces(2);

    const settledOutcome = await settleBillPaymentsForAdjustment(tx, {
      bill: {
        id: bill.id,
        tenantId: bill.tenantId ?? item.tenantId,
        branchId: bill.branchId ?? item.branchId,
        businessDate: bill.businessDate ?? item.businessDate,
        status: bill.status,
        amountPaid: bill.amountPaid,
        paidAt: bill.paidAt ?? null,
        tableSessionId: bill.tableSessionId,
        roomSessionId: bill.roomSessionId,
        outsideOrderId: bill.outsideOrderId,
      },
      newBillTotal: total,
      settlementAction,
      refundMethod: settlementOpts?.refundMethod,
      actorMembershipId: actor,
      actorUserId: settlementOpts?.actorUserId,
      reason,
      metadata: {
        orderItemId: itemId,
        amountRemoved: line.lineTotal.toFixed(2),
        disposition: disposition ?? 'DEFAULT',
      },
    });
    refundedAmount = settledOutcome.refundedAmount;

    if (disposition === 'NOT_COOKED') {
      await tx.billLine.delete({ where: { id: line.id } });
    } else {
      await tx.billLine.update({
        where: { id: line.id },
        data: { chargeStatus: 'CANCELLED_NO_CHARGE' },
      });
    }

    const wasSettled = ['PAID', 'CLOSED'].includes(bill.status);
    const reopenedUnpaid =
      settlementAction === 'VOID_AND_REOPEN' &&
      settledOutcome.nextStatus === 'GENERATED';
    const newlySettled =
      !wasSettled && ['PAID', 'CLOSED'].includes(settledOutcome.nextStatus);

    const changed = await tx.bill.updateMany({
      where: { id: bill.id, version: bill.version },
      data: {
        ...(disposition === 'NOT_COOKED'
          ? { subtotalAmount: { decrement: line.lineTotal } }
          : { cancelledAmount: { increment: line.lineTotal } }),
        totalAmount: total,
        amountPaid: settledOutcome.nextAmountPaid,
        status: settledOutcome.nextStatus,
        paidAt: settledOutcome.nextPaidAt,
        ...(reopenedUnpaid
          ? { reopenedAt: new Date(), closedAt: null, closedByMembershipId: null }
          : {}),
        version: { increment: 1 },
      },
    });
    if (!changed.count) financialConflict('BILL_CHANGED_RELOAD');

    if (newlySettled) {
      const data = { status: 'PAID', version: { increment: 1 } };
      if (bill.tableSessionId)
        await tx.tableSession.update({
          where: { id: bill.tableSessionId },
          data,
        });
      if (bill.roomSessionId)
        await tx.roomSession.update({
          where: { id: bill.roomSessionId },
          data,
        });
      if (bill.outsideOrderId)
        await tx.outsideOrder.update({
          where: { id: bill.outsideOrderId },
          data,
        });
    } else if (reopenedUnpaid && bill.tableSessionId && tx.tableSession?.updateMany) {
      await tx.tableSession.updateMany({
        where: { id: bill.tableSessionId, status: 'PAID', closedAt: null },
        data: { status: 'BILL_REQUESTED', version: { increment: 1 } },
      });
    }
  }
  await tx.auditEvent.create({
    data: {
      branchId: item.branchId,
      tenantId: item.tenantId,
      actorStaffMembershipId: actor,
      entityType: 'ORDER_ITEM',
      entityId: itemId,
      action: 'ORDER_ITEM_CANCELLED',
      reason,
      metadataJson: {
        billId,
        orderId: item.orderId,
        amountRemoved: line?.lineTotal.toFixed(2) ?? '0.00',
        disposition: disposition ?? 'DEFAULT',
        settlementAction,
        refundedAmount: refundedAmount.toFixed(2),
      },
    },
  });
}

export async function adjustBillLineQuantity(
  tx: Tx,
  params: {
    orderItemId: string;
    wasteOrderItemId?: string | null;
    oldQuantity: number;
    newQuantity: number;
    actor: string;
    reason: string;
    disposition: 'NOT_COOKED' | 'COOKED_WASTE';
    settlementAction?: SettlementAction;
    refundMethod?: RefundMethod;
    actorUserId?: string;
  },
): Promise<{
  billId: string | null;
  amountReduced: Prisma.Decimal;
  refundedAmount: Prisma.Decimal;
}> {
  const {
    orderItemId,
    wasteOrderItemId,
    oldQuantity,
    newQuantity,
    actor,
    reason,
    disposition,
    settlementAction = 'NONE',
    refundMethod,
    actorUserId,
  } = params;
  const item = await tx.orderItem.findUniqueOrThrow({
    where: { id: orderItemId },
    include: { modifiers: true },
  });
  const reduceQty = oldQuantity - newQuantity;
  const modPerUnit = item.modifiers.reduce(
    (s, m) => s.plus(m.priceDeltaSnapshot),
    ZERO,
  );
  const unitWithMod = new Prisma.Decimal(item.unitPriceSnapshot).plus(modPerUnit);
  const reductionAmount = unitWithMod.mul(reduceQty).toDecimalPlaces(2);

  const lines = await tx.billLine.findMany({
    where: { orderItemId, chargeStatus: 'CHARGED' },
    include: { bill: true },
  });
  if (lines.length > 1) financialConflict('DUPLICATE_BILL_LINE');
  const line = lines[0];
  let refundedAmount = ZERO;

  if (line) {
    const bill = line.bill;
    await assertBillSupportsAdjustment(tx, bill, settlementAction);
    const newBillTotal = Prisma.Decimal.max(
      ZERO,
      new Prisma.Decimal(bill.totalAmount).minus(reductionAmount),
    ).toDecimalPlaces(2);

    const settledOutcome = await settleBillPaymentsForAdjustment(tx, {
      bill: {
        id: bill.id,
        tenantId: bill.tenantId ?? item.tenantId,
        branchId: bill.branchId ?? item.branchId,
        businessDate: bill.businessDate ?? item.businessDate,
        status: bill.status,
        amountPaid: bill.amountPaid,
        paidAt: bill.paidAt ?? null,
        tableSessionId: bill.tableSessionId,
        roomSessionId: bill.roomSessionId,
        outsideOrderId: bill.outsideOrderId,
      },
      newBillTotal,
      settlementAction,
      refundMethod,
      actorMembershipId: actor,
      actorUserId,
      reason,
      metadata: {
        orderItemId,
        oldQuantity,
        newQuantity,
        disposition,
        amountReduced: reductionAmount.toFixed(2),
      },
    });
    refundedAmount = settledOutcome.refundedAmount;

    const newLineTotal = unitWithMod.mul(newQuantity).toDecimalPlaces(2);
    await tx.billLine.update({
      where: { id: line.id },
      data: {
        quantity: newQuantity,
        lineTotal: newLineTotal,
      },
    });

    if (disposition === 'COOKED_WASTE' && wasteOrderItemId) {
      await tx.billLine.create({
        data: {
          tenantId: bill.tenantId,
          billId: bill.id,
          orderItemId: wasteOrderItemId,
          itemNameSnapshot: line.itemNameSnapshot,
          quantity: reduceQty,
          unitPriceSnapshot: line.unitPriceSnapshot,
          modifierTotalSnapshot: line.modifierTotalSnapshot,
          lineTotal: reductionAmount,
          currencyCode: line.currencyCode,
          chargeStatus: 'CANCELLED_NO_CHARGE',
          sortOrder: line.sortOrder + 1,
        },
      });
    }

    const wasSettled = ['PAID', 'CLOSED'].includes(bill.status);
    const reopenedUnpaid =
      settlementAction === 'VOID_AND_REOPEN' &&
      settledOutcome.nextStatus === 'GENERATED';
    const newlySettled =
      !wasSettled && ['PAID', 'CLOSED'].includes(settledOutcome.nextStatus);

    const changed = await tx.bill.updateMany({
      where: { id: bill.id, version: bill.version },
      data: {
        ...(disposition === 'NOT_COOKED'
          ? { subtotalAmount: { decrement: reductionAmount } }
          : { cancelledAmount: { increment: reductionAmount } }),
        totalAmount: newBillTotal,
        amountPaid: settledOutcome.nextAmountPaid,
        status: settledOutcome.nextStatus,
        paidAt: settledOutcome.nextPaidAt,
        ...(reopenedUnpaid
          ? { reopenedAt: new Date(), closedAt: null, closedByMembershipId: null }
          : {}),
        version: { increment: 1 },
      },
    });
    if (!changed.count) financialConflict('BILL_CHANGED_RELOAD');

    if (newlySettled) {
      const data = { status: 'PAID', version: { increment: 1 } };
      if (bill.tableSessionId)
        await tx.tableSession.update({
          where: { id: bill.tableSessionId },
          data,
        });
      if (bill.roomSessionId)
        await tx.roomSession.update({
          where: { id: bill.roomSessionId },
          data,
        });
      if (bill.outsideOrderId)
        await tx.outsideOrder.update({
          where: { id: bill.outsideOrderId },
          data,
        });
    } else if (reopenedUnpaid && bill.tableSessionId && tx.tableSession?.updateMany) {
      await tx.tableSession.updateMany({
        where: { id: bill.tableSessionId, status: 'PAID', closedAt: null },
        data: { status: 'BILL_REQUESTED', version: { increment: 1 } },
      });
    }
  }

  await tx.auditEvent.create({
    data: {
      branchId: item.branchId,
      tenantId: item.tenantId,
      actorStaffMembershipId: actor,
      entityType: 'ORDER_ITEM',
      entityId: orderItemId,
      action: 'ORDER_ITEM_QUANTITY_ADJUSTED',
      reason,
      metadataJson: {
        billId: line?.billId ?? null,
        orderId: item.orderId,
        oldQuantity,
        newQuantity,
        reduceQty,
        disposition,
        amountReduced: reductionAmount.toFixed(2),
        settlementAction,
        refundedAmount: refundedAmount.toFixed(2),
        wasteOrderItemId: wasteOrderItemId ?? null,
      },
    },
  });

  return {
    billId: line?.billId ?? null,
    amountReduced: reductionAmount,
    refundedAmount,
  };
}

export async function voidBillPayments(
  tx: Tx,
  params: {
    billId: string;
    actorMembershipId: string;
    actorUserId?: string;
    reason: string;
    refundMethod?: RefundMethod;
  },
): Promise<{
  billId: string;
  status: string;
  refundedAmount: Prisma.Decimal;
  affectedPaymentsCount: number;
}> {
  const { billId, actorMembershipId, actorUserId, reason, refundMethod } = params;
  const bill = await tx.bill.findUniqueOrThrow({ where: { id: billId } });
  await lockSeat(tx, {
    branchId: bill.branchId,
    businessDate: bill.businessDate,
    tableSessionId: bill.tableSessionId,
    roomSessionId: bill.roomSessionId,
    outsideOrderId: bill.outsideOrderId,
  });
  const fresh = await tx.bill.findUniqueOrThrow({ where: { id: billId } });
  await assertBillSupportsAdjustment(tx, fresh, 'VOID_AND_REOPEN');

  const settledOutcome = await settleBillPaymentsForAdjustment(tx, {
    bill: {
      id: fresh.id,
      tenantId: fresh.tenantId,
      branchId: fresh.branchId,
      businessDate: fresh.businessDate,
      status: fresh.status,
      amountPaid: fresh.amountPaid,
      paidAt: fresh.paidAt ?? null,
      tableSessionId: fresh.tableSessionId,
      roomSessionId: fresh.roomSessionId,
      outsideOrderId: fresh.outsideOrderId,
    },
    newBillTotal: fresh.totalAmount,
    settlementAction: 'VOID_AND_REOPEN',
    refundMethod,
    actorMembershipId,
    actorUserId,
    reason,
    metadata: { standaloneVoid: true },
  });

  if (settledOutcome.affectedPayments.length === 0 && new Prisma.Decimal(fresh.amountPaid).lte(0)) {
    financialConflict('BILL_CHANGED_RELOAD');
  }

  const changed = await tx.bill.updateMany({
    where: { id: fresh.id, version: fresh.version },
    data: {
      amountPaid: settledOutcome.nextAmountPaid,
      status: settledOutcome.nextStatus,
      paidAt: settledOutcome.nextPaidAt,
      reopenedAt: new Date(),
      closedAt: null,
      closedByMembershipId: null,
      version: { increment: 1 },
    },
  });
  if (!changed.count) financialConflict('BILL_CHANGED_RELOAD');

  if (
    settledOutcome.nextStatus === 'GENERATED' &&
    fresh.tableSessionId &&
    tx.tableSession?.updateMany
  ) {
    await tx.tableSession.updateMany({
      where: { id: fresh.tableSessionId, status: 'PAID', closedAt: null },
      data: { status: 'BILL_REQUESTED', version: { increment: 1 } },
    });
  }

  return {
    billId: fresh.id,
    status: settledOutcome.nextStatus,
    refundedAmount: settledOutcome.refundedAmount,
    affectedPayments: settledOutcome.affectedPayments.length,
    affectedPaymentsCount: settledOutcome.affectedPayments.length,
  } as {
    billId: string;
    status: string;
    refundedAmount: Prisma.Decimal;
    affectedPaymentsCount: number;
  };
}

export async function correctPaymentChannel(
  tx: Tx,
  params: {
    paymentId: string;
    actorMembershipId: string;
    actorUserId?: string;
    targetMethod: 'CASH' | 'TRANSFER';
    bankProvider?: string | null;
    transferChannel?: 'TELEBIRR' | 'BANK' | null;
    fileId?: string | null;
    reference?: string | null;
    verifiedAmount?: Prisma.Decimal | null;
    reason: string;
  },
): Promise<{
  paymentId: string;
  billId: string;
  billNumber: string;
  method: string;
  transferChannel: string | null;
  bankProvider: string | null;
  verifiedAmount: string | null;
  extraGap: string;
}> {
  const {
    paymentId,
    actorMembershipId,
    actorUserId,
    targetMethod,
    bankProvider,
    transferChannel,
    fileId,
    reference,
    verifiedAmount,
    reason,
  } = params;

  const initial = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: {
      bill: {
        select: {
          id: true,
          billNumber: true,
          branchId: true,
          businessDate: true,
          tableSessionId: true,
          roomSessionId: true,
          outsideOrderId: true,
        },
      },
    },
  });

  await lockSeat(tx, {
    branchId: initial.bill.branchId,
    businessDate: initial.bill.businessDate,
    tableSessionId: initial.bill.tableSessionId,
    roomSessionId: initial.bill.roomSessionId,
    outsideOrderId: initial.bill.outsideOrderId,
  });

  const fresh = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
  });

  if (!['SETTLED', 'VERIFIED', 'COLLECTED'].includes(fresh.status)) {
    financialConflict('AUTHORIZED_ADJUSTMENT_REQUIRED');
  }

  const now = new Date();
  const amtDec = new Prisma.Decimal(fresh.amount).toDecimalPlaces(2);
  const cleanRef = reference?.trim() || null;

  let resolvedVerifiedAmount: Prisma.Decimal | null = verifiedAmount ?? null;
  let extraGap = ZERO;
  const resolvedChannel: 'TELEBIRR' | 'BANK' | null =
    targetMethod === 'TRANSFER'
      ? transferChannel === 'TELEBIRR'
        ? 'TELEBIRR'
        : 'BANK'
      : null;
  const resolvedBank = targetMethod === 'TRANSFER' ? (bankProvider ?? null) : null;

  if (targetMethod === 'TRANSFER') {
    await tx.payment.update({
      where: { id: fresh.id },
      data: {
        method: 'TRANSFER',
        transferChannel: resolvedChannel,
        bankProvider: resolvedBank,
        status: 'SETTLED',
        cashTenderedAmount: null,
        cashChangeAmount: null,
        verifiedAt: fresh.verifiedAt ?? now,
        settledAt: fresh.settledAt ?? now,
        version: { increment: 1 },
      },
    });

    if (fileId && typeof tx.transferReceipt?.findUnique === 'function') {
      const existingReceipt = await tx.transferReceipt.findUnique({
        where: { paymentId: fresh.id },
        select: { id: true },
      });
      if (existingReceipt) {
        await tx.transferReceipt.update({
          where: { paymentId: fresh.id },
          data: {
            fileId,
            capturedByMembershipId: actorMembershipId,
            capturedAt: now,
          },
        });
      } else {
        await tx.transferReceipt.create({
          data: {
            tenantId: fresh.tenantId,
            paymentId: fresh.id,
            fileId,
            capturedByMembershipId: actorMembershipId,
            capturedAt: now,
          },
        });
      }
    }

    const existingVerify =
      typeof tx.auditEvent?.findFirst === 'function'
        ? await tx.auditEvent.findFirst({
            where: {
              branchId: fresh.branchId,
              entityType: 'PAYMENT',
              action: 'TRANSFER_PAYMENT_VERIFIED',
              entityId: fresh.id,
            },
            orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          })
        : null;

    const prevMeta =
      (existingVerify?.metadataJson as Record<string, unknown> | null) ?? {};
    if (!resolvedVerifiedAmount && prevMeta.verifiedAmount != null) {
      const prevNum = Number(prevMeta.verifiedAmount);
      if (Number.isFinite(prevNum) && prevNum >= amtDec.toNumber()) {
        resolvedVerifiedAmount = new Prisma.Decimal(prevNum.toFixed(2));
      }
    }
    if (resolvedVerifiedAmount) {
      extraGap = Prisma.Decimal.max(
        ZERO,
        resolvedVerifiedAmount.minus(amtDec),
      ).toDecimalPlaces(2);
    }

    const nextRef =
      cleanRef ??
      (typeof prevMeta.reference === 'string' && prevMeta.reference.trim()
        ? prevMeta.reference.trim()
        : null);

    if (existingVerify || nextRef || resolvedVerifiedAmount) {
      await tx.auditEvent.create({
        data: {
          tenantId: fresh.tenantId,
          branchId: fresh.branchId,
          actorUserId: actorUserId ?? null,
          actorStaffMembershipId: actorMembershipId,
          entityType: 'PAYMENT',
          entityId: fresh.id,
          action: 'TRANSFER_PAYMENT_VERIFIED',
          reason: `Payment channel set to ${resolvedBank ?? resolvedChannel}: ${reason}`,
          metadataJson: {
            ...prevMeta,
            reference: nextRef ?? 'MANAGER_CORRECTED',
            bank: resolvedBank,
            amount: amtDec.toFixed(2),
            verifiedAmount: resolvedVerifiedAmount
              ? resolvedVerifiedAmount.toFixed(2)
              : null,
            tipAmount: extraGap.toFixed(2),
            billId: fresh.billId,
            correctedBy: actorMembershipId,
          },
        },
      });
    }

    if (fresh.method === 'CASH' && fresh.collectorShiftSessionId) {
      await adjustCashierDrawerForWaiterCashRefund(
        tx,
        fresh.branchId,
        fresh.businessDate,
        fresh.billId,
        actorMembershipId,
        new Map([[fresh.collectorShiftSessionId, amtDec]]),
      );
    }
  } else {
    await tx.payment.update({
      where: { id: fresh.id },
      data: {
        method: 'CASH',
        transferChannel: null,
        bankProvider: null,
        status: 'SETTLED',
        cashTenderedAmount: amtDec,
        cashChangeAmount: ZERO,
        verifiedAt: null,
        settledAt: fresh.settledAt ?? now,
        version: { increment: 1 },
      },
    });
    await tx.transferReceipt?.deleteMany?.({
      where: { paymentId: fresh.id },
    });
  }

  await tx.auditEvent.create({
    data: {
      tenantId: fresh.tenantId,
      branchId: fresh.branchId,
      actorUserId: actorUserId ?? null,
      actorStaffMembershipId: actorMembershipId,
      entityType: 'PAYMENT',
      entityId: fresh.id,
      action: 'PAYMENT_CHANNEL_CORRECTED',
      reason,
      metadataJson: {
        billId: fresh.billId,
        billNumber: initial.bill.billNumber,
        amount: amtDec.toFixed(2),
        previousMethod: fresh.method,
        previousTransferChannel: fresh.transferChannel,
        previousBankProvider: fresh.bankProvider,
        newMethod: targetMethod,
        newTransferChannel: resolvedChannel,
        newBankProvider: resolvedBank,
        fileId: fileId ?? null,
        reference: cleanRef,
        verifiedAmount: resolvedVerifiedAmount
          ? resolvedVerifiedAmount.toFixed(2)
          : null,
      },
    },
  });

  return {
    paymentId: fresh.id,
    billId: fresh.billId,
    billNumber: initial.bill.billNumber,
    method: targetMethod,
    transferChannel: resolvedChannel,
    bankProvider: resolvedBank,
    verifiedAmount: resolvedVerifiedAmount
      ? resolvedVerifiedAmount.toFixed(2)
      : null,
    extraGap: extraGap.toFixed(2),
  };
}
