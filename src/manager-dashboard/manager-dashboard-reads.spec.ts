import { Prisma } from '@prisma/client';
import { ManagerDashboardReadsService } from './dashboard/reads/manager-dashboard-reads.service';
import { ManagerReportsOverviewService } from './overview/manager-reports-overview.service';

describe('Manager dashboard & overview negative/branchId:null stock visibility', () => {
  it('should detect branchId: null catalog low stock, negative shelves, and pending station transfers in actNow', async () => {
    const ingredientFindMany = jest.fn().mockResolvedValue([
      {
        id: 'ing-butter',
        name: 'Spiced Butter',
        unit: 'kg',
        parLevel: new Prisma.Decimal(5),
        balances: [
          { onHandQty: new Prisma.Decimal(10), location: { id: 'loc-main', name: 'Bole Store' } },
          { onHandQty: new Prisma.Decimal(-1.5), location: { id: 'loc-kitchen', name: 'Kitchen store' } },
        ],
      },
      {
        id: 'ing-oil',
        name: 'Cooking Oil',
        unit: 'L',
        parLevel: new Prisma.Decimal(10),
        balances: [
          { onHandQty: new Prisma.Decimal(3), location: { id: 'loc-main', name: 'Bole Store' } },
        ],
      },
    ]);

    const prisma = {
      branch: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Bole', timezone: 'Africa/Addis_Ababa' }),
        findMany: jest.fn().mockResolvedValue([{ id: 'branch-1', name: 'Bole', timezone: 'Africa/Addis_Ababa' }]),
      },
      diningTable: { findMany: jest.fn().mockResolvedValue([]) },
      tableSession: { findMany: jest.fn().mockResolvedValue([]) },
      bill: { findMany: jest.fn().mockResolvedValue([]) },
      payment: { findMany: jest.fn().mockResolvedValue([]) },
      orderItem: { findMany: jest.fn().mockResolvedValue([]) },
      cashDrop: { findMany: jest.fn().mockResolvedValue([]) },
      order: { findMany: jest.fn().mockResolvedValue([]) },
      billRequest: { findMany: jest.fn().mockResolvedValue([]) },
      cancellationRequest: { findMany: jest.fn().mockResolvedValue([]) },
      orderChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
      productionException: { findMany: jest.fn().mockResolvedValue([]) },
      inventoryIngredient: { findMany: ingredientFindMany },
      shiftAssignment: { findMany: jest.fn().mockResolvedValue([]) },
      shiftSession: { findMany: jest.fn().mockResolvedValue([]) },
      preparationStation: { findMany: jest.fn().mockResolvedValue([]) },
      inventoryTransfer: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'tr-st-1',
            status: 'SENT',
            sentAt: new Date('2026-12-30T08:00:00Z'),
            createdAt: new Date('2026-12-30T08:00:00Z'),
            toLocation: { name: 'Barista store' },
            _count: { lines: 2 },
          },
        ]),
      },
      paymentBank: { findMany: jest.fn().mockResolvedValue([]) },
      auditEvent: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const access = {
      requireDashboard: jest.fn().mockResolvedValue({
        userId: 'u-1',
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        branchName: 'Bole',
        roleCode: 'MANAGER',
      }),
    };

    const service = new ManagerDashboardReadsService(prisma as never, access as never);
    const res = await service.getDashboard('u-1', { period: 'today' });

    // Catalog query must NOT restrict by branchId: null
    expect(ingredientFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 'tenant-1', status: 'ACTIVE' },
      }),
    );

    expect(res.data.actNow.negativeStockCount).toBe(1);
    expect(res.data.actNow.lowStockCount).toBe(2);
    expect(res.data.actNow.lowStockHint).toBe('1 negative · 1 at/below par');
    expect(res.data.actNow.lowStockItems?.[0]).toEqual({
      ingredientId: 'ing-butter',
      ingredientName: 'Spiced Butter',
      onHandQty: -1.5,
      parLevel: 5,
      unit: 'kg',
      isNegative: true,
      locationName: 'Kitchen store',
    });
    expect(res.data.actNow.pendingStationTransfersCount).toBe(1);
    expect(res.data.actNow.pendingStationTransferItems?.[0]).toMatchObject({
      transferId: 'tr-st-1',
      toLocationName: 'Barista store',
      status: 'SENT',
      itemCount: 2,
    });
  });

  it('should detect tenant-wide catalog low-stock and negative shelves in ManagerReportsOverviewService', async () => {
    const ingredientFindMany = jest.fn().mockResolvedValue([
      {
        id: 'ing-1',
        unitCost: new Prisma.Decimal(100),
        parLevel: new Prisma.Decimal(2),
        balances: [
          { onHandQty: new Prisma.Decimal(8) },
          { onHandQty: new Prisma.Decimal(-0.5) },
        ],
      },
      {
        id: 'ing-2',
        unitCost: new Prisma.Decimal(50),
        parLevel: new Prisma.Decimal(5),
        balances: [{ onHandQty: new Prisma.Decimal(4) }],
      },
    ]);

    const prisma = {
      branch: { findUnique: jest.fn().mockResolvedValue({ name: 'Bole' }) },
      inventoryIngredient: { findMany: ingredientFindMany },
      inventoryLedgerEntry: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const access = {
      requireAdmin: jest.fn().mockResolvedValue({
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        roleCode: 'MANAGER',
      }),
    };

    const overview = new ManagerReportsOverviewService(
      prisma as never,
      {} as never,
      access as never,
    );
    const out = await overview.getReports('u-1', 'day', 'inventory');

    expect(ingredientFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 'tenant-1', status: 'ACTIVE' },
      }),
    );
    expect(out.data.inventory?.skuCount).toBe(2);
    expect(out.data.inventory?.lowStockCount).toBe(2);
  });
});
