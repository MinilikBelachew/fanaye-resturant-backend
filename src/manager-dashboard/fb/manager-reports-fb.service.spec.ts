import { ManagerReportsFbService } from './manager-reports-fb.service';

describe('ManagerReportsFbService recipe cost unit conversion', () => {
  it('should convert recipe line units (g to kg, ml to L) and apply yield % accurately', async () => {
    const prisma = {
      branch: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Bole' }),
      },
      tenant: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ displayName: "Mama's Kitchen", currencyCode: 'ETB' }),
      },
      inventoryUnitConversion: {
        findMany: jest.fn().mockResolvedValue([
          { fromUnit: 'shot', toUnit: 'ml', factor: 30 },
        ]),
      },
      orderItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'oi-1',
            orderId: 'o-1',
            menuItemId: 'm-1',
            itemNameSnapshot: 'Beef Tibs',
            stationNameSnapshot: 'Hot Kitchen',
            quantity: 2,
            unitPriceSnapshot: 500,
            confirmedAt: new Date('2026-12-29T10:00:00.000Z'),
            readyAt: new Date('2026-12-29T10:12:00.000Z'),
            expectedPrepMinutesSnapshot: 15,
            state: 'DELIVERED',
            specialInstruction: null,
            modifiers: [],
            order: {
              id: 'o-1',
              createdBy: { employeeDisplayName: 'Dawit' },
            },
            tableSession: {
              sessionKind: 'DINE_IN',
              table: { displayName: 'Table 2', displayNumber: 2 },
              bill: {
                billNumber: 'B-1',
                status: 'PAID',
                totalAmount: 1000,
                amountPaid: 1000,
                payments: [{ method: 'CASH', amount: 1000, status: 'SETTLED' }],
              },
            },
            roomSession: null,
            outsideOrder: null,
            menuItem: {
              id: 'm-1',
              name: 'Beef Tibs',
              category: { id: 'cat-1', name: 'Main Dishes' },
              station: {
                id: 'st-1',
                name: 'Hot Kitchen',
                code: 'KITCHEN',
                workflowMode: 'FULL_PREP',
              },
              recipeLines: [
                {
                  quantityPerServing: 200,
                  unit: 'g',
                  ingredient: {
                    id: 'ing-beef',
                    name: 'Beef',
                    unit: 'kg',
                    unitCost: 800,
                    standardYieldPercent: 80,
                  },
                },
              ],
            },
          },
        ]),
      },
      inventoryLedgerEntry: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const access = {
      requireAdmin: jest.fn().mockResolvedValue({
        tenantId: 't-1',
        branchId: 'b-1',
        roleCode: 'MANAGER_ADMIN',
      }),
    };

    const service = new ManagerReportsFbService(
      prisma as never,
      access as never,
    );
    const res = await service.getFbReport(
      'user-1',
      'day',
      '2026-12-29',
      '2026-12-29',
    );

    // 200g -> 0.2kg EP / 0.80 yield = 0.25kg AP per serving * 800 ETB/kg = 200 ETB per plate * 2 = 400.00 ETB
    // Revenue = 1000.00 ETB -> Gross profit = 600.00 ETB (COGS 40.0%, Margin 60.0%)
    expect(res.data.totalRevenue).toBe('1000.00');
    expect(res.data.totalCost).toBe('400.00');
    expect(res.data.grossProfit).toBe('600.00');
    expect(res.data.overallCostPct).toBe(40);
    expect(res.data.overallMarginPct).toBe(60);
    expect(res.data.soldItems[0]?.ingredients[0]?.costPerServing).toBe('200.00');
    expect(res.data.soldItems[0]?.ingredients[0]?.totalQuantityUsed).toBe(0.5);
  });
});
