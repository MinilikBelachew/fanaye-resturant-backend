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
    !['GENERATED', 'PAYMENT_PENDING'].includes(bill.status)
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

export async function lockItem(tx: Tx, id: string, version: number) {
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id } });
  await lockSeat(tx, item);
  const fresh = await tx.orderItem.findUniqueOrThrow({ where: { id } });
  if (
    fresh.version !== version ||
    fresh.cancelledAt ||
    ['SERVED', 'CANCELLED', 'VOIDED'].includes(fresh.state)
  )
    financialConflict('ORDER_ITEM_CHANGED');
  return fresh;
}

export async function cancelCharge(
  tx: Tx,
  itemId: string,
  actor: string,
  reason: string,
) {
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id: itemId } });
  const lines = await tx.billLine.findMany({
    where: { orderItemId: itemId, chargeStatus: 'CHARGED' },
    include: { bill: true },
  });
  if (lines.length > 1) financialConflict('DUPLICATE_BILL_LINE');
  const line = lines[0];
  if (line) {
    const bill = line.bill;
    if (!['GENERATED', 'PAYMENT_PENDING'].includes(bill.status))
      financialConflict('AUTHORIZED_ADJUSTMENT_REQUIRED');
    const total = bill.totalAmount.minus(line.lineTotal);
    if (total.lt(bill.amountPaid))
      financialConflict('AUTHORIZED_REFUND_REQUIRED');
    const settled = total.eq(bill.amountPaid);
    await tx.billLine.update({
      where: { id: line.id },
      data: { chargeStatus: 'CANCELLED_NO_CHARGE' },
    });
    const changed = await tx.bill.updateMany({
      where: { id: bill.id, version: bill.version },
      data: {
        cancelledAmount: { increment: line.lineTotal },
        totalAmount: total,
        version: { increment: 1 },
        ...(settled ? { status: 'PAID', paidAt: new Date() } : {}),
      },
    });
    if (!changed.count) financialConflict('BILL_CHANGED_RELOAD');
    if (settled) {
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
        billId: line?.billId ?? null,
        orderId: item.orderId,
        amountRemoved: line?.lineTotal.toFixed(2) ?? '0.00',
      },
    },
  });
}
