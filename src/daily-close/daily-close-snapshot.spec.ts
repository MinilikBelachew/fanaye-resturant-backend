import { Prisma } from '@prisma/client';
import { hardBlockers } from './shared/daily-close-constants';
import { DailyCloseSnapshotService } from './snapshot/daily-close-snapshot.service';

jest.mock('../billing/reconciliation', () => ({
  reconcile: jest.fn().mockResolvedValue({ issues: [], issueCount: 0 }),
}));

describe('DailyCloseSnapshotService non-blocking inventory warnings', () => {
  it('should filter NEGATIVE_INVENTORY_BALANCE, PENDING_STATION_TRANSFER, and OPEN_KITCHEN_TICKET out of hardBlockers', () => {
    const filtered = hardBlockers([
      { code: 'OPEN_TABLE_SESSION', message: 'Table 1 is still UNPAID' },
      { code: 'OPEN_KITCHEN_TICKET', message: '1x Tibs is still QUEUED' },
      {
        code: 'NEGATIVE_INVENTORY_BALANCE',
        message: '"Butter" at Kitchen is negative (-2 kg).',
      },
      {
        code: 'PENDING_STATION_TRANSFER',
        message: 'Unaccepted transfer to Bar (2 item(s), SENT).',
      },
    ]);

    expect(filtered).toEqual([
      { code: 'OPEN_TABLE_SESSION', message: 'Table 1 is still UNPAID' },
    ]);
  });

  it('should emit NEGATIVE_INVENTORY_BALANCE and PENDING_STATION_TRANSFER warnings in buildSnapshot without blocking lock', async () => {
    const prisma = {
      bill: { findMany: jest.fn().mockResolvedValue([]) },
      payment: { findMany: jest.fn().mockResolvedValue([]) },
      tableSession: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      roomSession: { findMany: jest.fn().mockResolvedValue([]) },
      orderItem: { findMany: jest.fn().mockResolvedValue([]) },
      cashDrop: { findMany: jest.fn().mockResolvedValue([]) },
      cashierFinancialSession: { findMany: jest.fn().mockResolvedValue([]) },
      cashierReconciliation: { findMany: jest.fn().mockResolvedValue([]) },
      shiftSession: { findMany: jest.fn().mockResolvedValue([]) },
      preparationStation: { findMany: jest.fn().mockResolvedValue([]) },
      order: { count: jest.fn().mockResolvedValue(0) },
      inventoryStockBalance: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'bal-neg-1',
            onHandQty: new Prisma.Decimal(-2.5),
            ingredient: { name: 'Milk', unit: 'L' },
            location: { name: 'Barista store' },
          },
        ]),
      },
      inventoryTransfer: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'tr-1',
            status: 'SENT',
            toLocation: { name: 'Kitchen store' },
            _count: { lines: 3 },
          },
        ]),
      },
    };

    const service = new DailyCloseSnapshotService(prisma as never);
    const snapshot = await service.buildSnapshot(
      'branch-1',
      new Date('2026-12-30T00:00:00.000Z'),
      prisma as never,
    );

    expect(snapshot.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'NEGATIVE_INVENTORY_BALANCE',
          entityId: 'bal-neg-1',
          message: '"Milk" at Barista store is negative (-2.5 L).',
        }),
        expect.objectContaining({
          code: 'PENDING_STATION_TRANSFER',
          entityId: 'tr-1',
          message: 'Unaccepted transfer to Kitchen store (3 item(s), SENT).',
        }),
      ]),
    );
    expect(hardBlockers(snapshot.blockers)).toHaveLength(0);
  });
});
