import { SuperAdminLiveOpsService } from './super-admin-live-ops.service';

describe('SuperAdminLiveOpsService', () => {
  it('should return rich live orders, food items, waiter names, KDS counts, and unpaid totals per branch', async () => {
    const twentyMinsAgo = new Date(Date.now() - 20 * 60000);
    const threeMinsAgo = new Date(Date.now() - 3 * 60000);

    const prisma = {
      branch: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'b1',
            name: 'Bole',
            displayCode: 'BOLE',
            tenantId: 't1',
            status: 'ACTIVE',
            tenant: {
              displayName: "Mama's Kitchen",
              legalName: "Mama's Kitchen PLC",
              currencyCode: 'ETB',
            },
            _count: {
              diningTables: 20,
              tableSessions: 2,
              orders: 1,
              bills: 1,
            },
          },
        ]),
      },
      tableSession: {
        count: jest.fn().mockResolvedValue(2),
        findMany: jest.fn().mockResolvedValue([{ tenantId: 't1' }]),
      },
      order: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest
          .fn()
          .mockResolvedValueOnce([{ tenantId: 't1' }])
          .mockResolvedValueOnce([
            {
              id: 'ord-1',
              branchId: 'b1',
              confirmedAt: twentyMinsAgo,
              createdBy: { employeeDisplayName: 'Dawit Alemu' },
              tableSession: {
                sessionKind: 'DINE_IN',
                customerName: null,
                table: { displayName: 'Table 4', displayNumber: 4 },
                bill: {
                  billNumber: 'B-1082',
                  status: 'GENERATED',
                  totalAmount: 1420,
                  amountPaid: 420,
                  paidAt: null,
                },
              },
              roomSession: null,
              outsideOrder: null,
              items: [
                {
                  id: 'oi-1',
                  itemNameSnapshot: 'Derek Tibs',
                  quantity: 2,
                  unitPriceSnapshot: 550,
                  stationNameSnapshot: 'Kitchen',
                  expectedPrepMinutesSnapshot: 15,
                  specialInstruction: 'Extra spicy',
                  state: 'PREPARING',
                  confirmedAt: twentyMinsAgo,
                  modifiers: [{ optionNameSnapshot: 'Extra Injera' }],
                },
                {
                  id: 'oi-2',
                  itemNameSnapshot: 'Fresh Mango Juice',
                  quantity: 2,
                  unitPriceSnapshot: 160,
                  stationNameSnapshot: 'Bar',
                  expectedPrepMinutesSnapshot: 10,
                  specialInstruction: null,
                  state: 'READY',
                  confirmedAt: threeMinsAgo,
                  modifiers: [],
                },
              ],
            },
          ]),
      },
      bill: {
        findMany: jest.fn().mockResolvedValue([
          { branchId: 'b1', totalAmount: 1420, amountPaid: 420 },
        ]),
      },
      shiftSession: {
        count: jest.fn().mockResolvedValue(4),
        groupBy: jest
          .fn()
          .mockResolvedValue([{ branchId: 'b1', _count: { _all: 4 } }]),
      },
      orderItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            state: 'PREPARING',
            confirmedAt: twentyMinsAgo,
            expectedPrepMinutesSnapshot: 15,
          },
          {
            state: 'READY',
            confirmedAt: threeMinsAgo,
            expectedPrepMinutesSnapshot: 10,
          },
        ]),
      },
    };

    const access = {
      verifySuperAdminAccess: jest.fn().mockResolvedValue(undefined),
    };

    const service = new SuperAdminLiveOpsService(
      prisma as never,
      access as never,
    );

    const res = await service.getLiveOps('sa-1', { page: 1, limit: 20 });

    expect(access.verifySuperAdminAccess).toHaveBeenCalledWith('sa-1');
    expect(res.summary.unpaidBillsAmount).toBe(1000);
    expect(res.summary.preparingItems).toBe(1);
    expect(res.summary.readyItems).toBe(1);
    expect(res.summary.delayedItems).toBe(1);
    expect(res.summary.activeStaffClockedIn).toBe(4);

    expect(res.branches).toHaveLength(1);
    const b = res.branches[0];
    expect(b.clockedInStaff).toBe(4);
    expect(b.unpaidAmount).toBe(1000);
    expect(b.kds).toEqual({ queued: 0, preparing: 1, ready: 1, delayed: 1 });
    expect(b.activeOrders).toHaveLength(1);
    expect(b.activeOrders[0]?.waiterName).toBe('Dawit Alemu');
    expect(b.activeOrders[0]?.sourceLabel).toBe('Table 4');
    expect(b.activeOrders[0]?.delayed).toBe(true);
    expect(b.activeOrders[0]?.billStatus).toBe('PARTIAL');
    expect(b.activeOrders[0]?.items[0]?.itemName).toBe('Derek Tibs');
    expect(b.activeOrders[0]?.items[0]?.modifiers).toEqual(['Extra Injera']);
  });
});
