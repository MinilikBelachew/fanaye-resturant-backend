import {
  buildExportOrderRow,
  filterAndSummarizeExportOrders,
} from './manager-dashboard-export.util';

describe('ManagerDashboardExport helpers', () => {
  const bankLabels = new Map<string, string>([
    ['telebirr', 'Telebirr'],
    ['cbe', 'CBE'],
  ]);

  it('should compute per-order net/cancelled totals without double counting shared table bills', () => {
    const sharedBill = {
      id: 'bill-1',
      billNumber: 'BILL-0042',
      status: 'PAID',
      totalAmount: 800,
      amountPaid: 800,
      payments: [
        {
          method: 'CASH',
          transferChannel: null,
          bankProvider: null,
          status: 'SETTLED',
          amount: 800,
        },
      ],
    };

    const row1 = buildExportOrderRow(
      {
        id: 'ord-1',
        branchId: 'b1',
        branchName: 'Bole',
        businessDate: new Date('2026-12-29T00:00:00.000Z'),
        confirmedAt: new Date('2026-12-29T12:15:00.000Z'),
        waiterId: 'w1',
        waiterName: 'Abebe',
        tableDisplayName: 'Table 4',
        bill: sharedBill,
        items: [
          {
            name: 'Derek Tibs',
            quantity: 2,
            unitPrice: 250,
            modifierDelta: 0,
            state: 'SERVED',
          },
          {
            name: 'Juice',
            quantity: 1,
            unitPrice: 120,
            modifierDelta: 0,
            state: 'CANCELLED',
          },
        ],
      },
      bankLabels,
    );

    const row2 = buildExportOrderRow(
      {
        id: 'ord-2',
        branchId: 'b1',
        branchName: 'Bole',
        businessDate: new Date('2026-12-29T00:00:00.000Z'),
        confirmedAt: new Date('2026-12-29T12:45:00.000Z'),
        waiterId: 'w2',
        waiterName: 'Tigist',
        tableDisplayName: 'Table 4',
        bill: sharedBill,
        items: [
          {
            name: 'SG Beer',
            quantity: 3,
            unitPrice: 100,
            modifierDelta: 0,
            state: 'SERVED',
          },
        ],
      },
      bankLabels,
    );

    expect(row1.grossAmount).toBe(620);
    expect(row1.cancelledAmount).toBe(120);
    expect(row1.netAmount).toBe(500);
    expect(row1.billStatus).toBe('PAID');
    expect(row1.paymentMethods).toEqual(['Cash']);

    const summary = filterAndSummarizeExportOrders({
      allOrders: [row1, row2],
      cashCollectedByWaiter: new Map([['w1', 800]]),
      cashDroppedByWaiter: new Map([['w1', 500]]),
      dailyCollectionsByDate: new Map([['2026-12-29', 800]]),
    });

    expect(summary.ordersSummary.ordersCount).toBe(2);
    expect(summary.ordersSummary.netAmount).toBe(800);
    // Distinct bill total/paid should be 800 once, not 1600!
    expect(summary.ordersSummary.distinctBillTotal).toBe(800);
    expect(summary.ordersSummary.distinctBillPaid).toBe(800);
    expect(summary.ordersSummary.distinctUnpaidGap).toBe(0);
    expect(summary.waiterSummary).toHaveLength(2);
    expect(
      summary.waiterSummary.find((w) => w.waiterId === 'w1')?.undroppedCash,
    ).toBe(300);
  });

  it('should filter export orders cleanly by waiter, source, and status', () => {
    const o1 = buildExportOrderRow(
      {
        id: 'ord-a',
        branchId: 'b1',
        branchName: 'Main',
        businessDate: new Date('2026-12-29T00:00:00.000Z'),
        confirmedAt: new Date('2026-12-29T10:00:00.000Z'),
        waiterId: 'w1',
        waiterName: 'Abebe',
        roomNumber: '104',
        bill: {
          id: 'b-a',
          billNumber: 'B-1',
          status: 'GENERATED',
          totalAmount: 300,
          amountPaid: 0,
          payments: [],
        },
        items: [
          {
            name: 'Breakfast',
            quantity: 1,
            unitPrice: 300,
            modifierDelta: 0,
            state: 'SERVED',
          },
        ],
      },
      bankLabels,
    );

    const filtered = filterAndSummarizeExportOrders({
      allOrders: [o1],
      waiterId: 'w1',
      source: 'ROOM',
      status: 'UNPAID',
      cashCollectedByWaiter: new Map(),
      cashDroppedByWaiter: new Map(),
      dailyCollectionsByDate: new Map(),
    });

    expect(filtered.orders).toHaveLength(1);
    expect(filtered.orders[0].sourceLabel).toBe('Room 104');
    expect(filtered.ordersSummary.distinctUnpaidGap).toBe(300);
  });
});
