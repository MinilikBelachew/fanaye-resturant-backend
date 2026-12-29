import { countsAsCollection, localYmd } from '../shared/manager-dashboard.helpers';

export const MAX_EXPORT_ORDER_ROWS = 800;

export type ExportOrderSource = 'DINE_IN' | 'CALL_PICKUP' | 'ROOM' | 'OUTSIDE';
export type ExportOrderBillStatus =
  | 'PAID'
  | 'PARTIAL'
  | 'UNPAID'
  | 'OPEN'
  | 'CANCELLED';

export interface ExportOrderInput {
  id: string;
  branchId: string;
  branchName: string;
  businessDate: Date;
  confirmedAt: Date;
  waiterId: string | null;
  waiterName: string;
  roomNumber?: string | null;
  outsideDestination?: string | null;
  outsideCustomer?: string | null;
  tableSessionKind?: string | null;
  tableCustomerName?: string | null;
  tableDisplayName?: string | null;
  bill: {
    id: string;
    billNumber: string;
    status: string;
    totalAmount: number;
    amountPaid: number;
    payments: Array<{
      method: string;
      transferChannel: string | null;
      bankProvider: string | null;
      status: string;
      amount: number;
    }>;
  } | null;
  items: Array<{
    name: string;
    quantity: number;
    unitPrice: number;
    modifierDelta: number;
    state: string;
  }>;
}

export interface ExportOrderRow {
  id: string;
  branchId: string;
  branchName: string;
  businessDate: string;
  confirmedAt: string;
  waiterId: string | null;
  waiterName: string;
  source: ExportOrderSource;
  sourceLabel: string;
  billId: string | null;
  billNumber: string | null;
  billStatus: ExportOrderBillStatus;
  paymentMethods: string[];
  activeItemsCount: number;
  cancelledItemsCount: number;
  itemsSummary: string;
  grossAmount: number;
  cancelledAmount: number;
  netAmount: number;
  billTotalAmount: number;
  billPaidAmount: number;
}

export interface ExportWaiterSummaryRow {
  waiterId: string;
  waiterName: string;
  ordersCount: number;
  itemsCount: number;
  grossSales: number;
  cancelledAmount: number;
  netSales: number;
  cashCollected: number;
  cashDropped: number;
  undroppedCash: number;
}

export interface ExportDailyBreakdownRow {
  date: string;
  ordersCount: number;
  itemsCount: number;
  grossSales: number;
  cancelledAmount: number;
  netSales: number;
  collections: number;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function resolvePaymentLabel(
  p: {
    method: string;
    transferChannel: string | null;
    bankProvider: string | null;
  },
  bankLabels: Map<string, string>,
): string {
  if (p.method === 'CASH') return 'Cash';
  const raw = (p.bankProvider || p.transferChannel || '').trim().toLowerCase();
  if (!raw) return 'Transfer';
  return bankLabels.get(raw) ?? raw.toUpperCase();
}

export function buildExportOrderRow(
  input: ExportOrderInput,
  bankLabels: Map<string, string>,
): ExportOrderRow {
  let source: ExportOrderSource = 'DINE_IN';
  let sourceLabel = input.tableDisplayName || 'Table';
  if (input.roomNumber) {
    source = 'ROOM';
    sourceLabel = `Room ${input.roomNumber}`;
  } else if (input.outsideDestination || input.outsideCustomer) {
    source = 'OUTSIDE';
    sourceLabel =
      input.outsideDestination || input.outsideCustomer || 'Outside';
  } else if (input.tableSessionKind === 'CALL_PICKUP') {
    source = 'CALL_PICKUP';
    sourceLabel = input.tableCustomerName
      ? `Pickup · ${input.tableCustomerName}`
      : 'Pickup';
  }

  let grossAmount = 0;
  let cancelledAmount = 0;
  let netAmount = 0;
  let activeItemsCount = 0;
  let cancelledItemsCount = 0;
  const activeParts: string[] = [];

  for (const item of input.items) {
    const qty = Math.max(0, Number(item.quantity) || 0);
    const unitTotal =
      (Number(item.unitPrice) || 0) + (Number(item.modifierDelta) || 0);
    const lineTotal = qty * unitTotal;
    grossAmount += lineTotal;
    if (item.state === 'CANCELLED') {
      cancelledAmount += lineTotal;
      cancelledItemsCount += qty;
    } else {
      netAmount += lineTotal;
      activeItemsCount += qty;
      activeParts.push(`${qty}x ${item.name}`);
    }
  }

  const bill = input.bill;
  const billTotal = bill ? round2(bill.totalAmount) : 0;
  const billPaid = bill ? round2(bill.amountPaid) : 0;

  let billStatus: ExportOrderBillStatus = 'OPEN';
  if (activeItemsCount === 0 && cancelledItemsCount > 0) {
    billStatus = 'CANCELLED';
  } else if (bill) {
    const settledSum = round2(
      bill.payments
        .filter((p) => countsAsCollection(p))
        .reduce((s, p) => s + p.amount, 0),
    );
    const effectivePaid = Math.max(billPaid, settledSum);
    if (
      bill.status === 'PAID' ||
      bill.status === 'CLOSED' ||
      (billTotal > 0 && effectivePaid >= billTotal - 0.01)
    ) {
      billStatus = 'PAID';
    } else if (effectivePaid > 0) {
      billStatus = 'PARTIAL';
    } else {
      billStatus = 'UNPAID';
    }
  }

  const paymentMethods = Array.from(
    new Set(
      (bill?.payments ?? []).map((p) => resolvePaymentLabel(p, bankLabels)),
    ),
  );

  return {
    id: input.id,
    branchId: input.branchId,
    branchName: input.branchName,
    businessDate: localYmd(input.businessDate),
    confirmedAt: input.confirmedAt.toISOString(),
    waiterId: input.waiterId,
    waiterName: input.waiterName || 'Staff',
    source,
    sourceLabel,
    billId: bill?.id ?? null,
    billNumber: bill?.billNumber ?? null,
    billStatus,
    paymentMethods,
    activeItemsCount,
    cancelledItemsCount,
    itemsSummary: activeParts.slice(0, 6).join(', ') + (activeParts.length > 6 ? ` +${activeParts.length - 6}` : ''),
    grossAmount: round2(grossAmount),
    cancelledAmount: round2(cancelledAmount),
    netAmount: round2(netAmount),
    billTotalAmount: billTotal,
    billPaidAmount: billPaid,
  };
}

export function filterAndSummarizeExportOrders(params: {
  allOrders: ExportOrderRow[];
  waiterId?: string;
  source?: string;
  status?: string;
  maxRows?: number | null;
  cashCollectedByWaiter: Map<string, number>;
  cashDroppedByWaiter: Map<string, number>;
  dailyCollectionsByDate: Map<string, number>;
}) {
  const waiterFilter = params.waiterId?.trim() || '';
  const sourceFilter = (params.source || 'ALL').trim().toUpperCase();
  const statusFilter = (params.status || 'ALL').trim().toUpperCase();

  const matching: ExportOrderRow[] = [];
  for (const row of params.allOrders) {
    if (waiterFilter && row.waiterId !== waiterFilter) continue;
    if (sourceFilter !== 'ALL' && row.source !== sourceFilter) continue;
    if (statusFilter === 'PAID' && row.billStatus !== 'PAID') continue;
    if (
      statusFilter === 'UNPAID' &&
      row.billStatus !== 'UNPAID' &&
      row.billStatus !== 'PARTIAL' &&
      row.billStatus !== 'OPEN'
    ) {
      continue;
    }
    if (statusFilter === 'HAS_CANCELLED' && row.cancelledItemsCount === 0) {
      continue;
    }
    matching.push(row);
  }

  let totalItemsCount = 0;
  let totalCancelledCount = 0;
  let grossAmount = 0;
  let cancelledAmount = 0;
  let netAmount = 0;

  const seenBills = new Map<string, { total: number; paid: number }>();
  const waiterMap = new Map<string, ExportWaiterSummaryRow>();
  const dailyMap = new Map<string, ExportDailyBreakdownRow>();

  for (const row of matching) {
    totalItemsCount += row.activeItemsCount;
    totalCancelledCount += row.cancelledItemsCount;
    grossAmount += row.grossAmount;
    cancelledAmount += row.cancelledAmount;
    netAmount += row.netAmount;

    if (row.billId && !seenBills.has(row.billId)) {
      seenBills.set(row.billId, {
        total: row.billTotalAmount,
        paid: row.billPaidAmount,
      });
    }

    const wKey = row.waiterId || 'UNKNOWN';
    const wEntry = waiterMap.get(wKey) ?? {
      waiterId: wKey,
      waiterName: row.waiterName,
      ordersCount: 0,
      itemsCount: 0,
      grossSales: 0,
      cancelledAmount: 0,
      netSales: 0,
      cashCollected: round2(params.cashCollectedByWaiter.get(wKey) ?? 0),
      cashDropped: round2(params.cashDroppedByWaiter.get(wKey) ?? 0),
      undroppedCash: round2(
        Math.max(
          0,
          (params.cashCollectedByWaiter.get(wKey) ?? 0) -
            (params.cashDroppedByWaiter.get(wKey) ?? 0),
        ),
      ),
    };
    wEntry.ordersCount += 1;
    wEntry.itemsCount += row.activeItemsCount;
    wEntry.grossSales = round2(wEntry.grossSales + row.grossAmount);
    wEntry.cancelledAmount = round2(
      wEntry.cancelledAmount + row.cancelledAmount,
    );
    wEntry.netSales = round2(wEntry.netSales + row.netAmount);
    waiterMap.set(wKey, wEntry);

    const dEntry = dailyMap.get(row.businessDate) ?? {
      date: row.businessDate,
      ordersCount: 0,
      itemsCount: 0,
      grossSales: 0,
      cancelledAmount: 0,
      netSales: 0,
      collections: round2(
        params.dailyCollectionsByDate.get(row.businessDate) ?? 0,
      ),
    };
    dEntry.ordersCount += 1;
    dEntry.itemsCount += row.activeItemsCount;
    dEntry.grossSales = round2(dEntry.grossSales + row.grossAmount);
    dEntry.cancelledAmount = round2(
      dEntry.cancelledAmount + row.cancelledAmount,
    );
    dEntry.netSales = round2(dEntry.netSales + row.netAmount);
    dailyMap.set(row.businessDate, dEntry);
  }

  let distinctBillTotal = 0;
  let distinctBillPaid = 0;
  for (const b of seenBills.values()) {
    distinctBillTotal += b.total;
    distinctBillPaid += b.paid;
  }

  const waiterSummary = Array.from(waiterMap.values()).sort(
    (a, b) => b.netSales - a.netSales,
  );
  const dailyBreakdown = Array.from(dailyMap.values()).sort((a, b) =>
    a.date.localeCompare(b.date),
  );

  const rowLimit =
    params.maxRows === undefined ? MAX_EXPORT_ORDER_ROWS : params.maxRows;
  const limitedOrders =
    rowLimit != null && rowLimit >= 0
      ? matching.slice(0, rowLimit)
      : matching;

  return {
    orders: limitedOrders,
    totalMatchingOrders: matching.length,
    ordersTruncated:
      rowLimit != null && rowLimit >= 0 && matching.length > rowLimit,
    ordersSummary: {
      ordersCount: matching.length,
      totalItemsCount,
      totalCancelledCount,
      grossAmount: round2(grossAmount),
      cancelledAmount: round2(cancelledAmount),
      netAmount: round2(netAmount),
      distinctBillTotal: round2(distinctBillTotal),
      distinctBillPaid: round2(distinctBillPaid),
      distinctUnpaidGap: round2(Math.max(0, distinctBillTotal - distinctBillPaid)),
    },
    waiterSummary,
    dailyBreakdown,
  };
}
