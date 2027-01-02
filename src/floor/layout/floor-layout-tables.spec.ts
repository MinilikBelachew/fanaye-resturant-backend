import { ConflictException } from '@nestjs/common';
import { FloorLayoutAccessService } from './access/floor-layout-access.service';
import { FloorLayoutTablesService } from './tables/floor-layout-tables.service';
import { WEEKDAY_ORDER } from '../staff-coverage/shared/staff-coverage-constants';

describe('FloorLayoutTablesService table creation & waiter coverage', () => {
  function makeHarness() {
    const tx = {
      diningTableShiftCoverage: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 7 }),
      },
    };
    const prisma: any = {
      diningTable: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: 'tbl-1',
            ...data,
            location: { id: 'loc-1', name: 'Main Hall' },
            assignedWaiter: null,
          }),
        ),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      tableLocation: {
        findFirst: jest.fn().mockResolvedValue({ id: 'loc-1', status: 'ACTIVE' }),
      },
      shiftDefinition: {
        findMany: jest.fn().mockResolvedValue([{ id: 'shift-day' }]),
      },
      $transaction: jest.fn((cb: (client: unknown) => unknown) => cb(tx)),
    };

    const identity: any = {
      getByUserId: jest.fn().mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        roleCode: 'MANAGER',
      }),
    };
    const casl: any = { assertCan: jest.fn() };
    const access = new FloorLayoutAccessService(prisma, identity, casl);
    const reads: any = {
      toTableDto: jest.fn((row: any) => row),
    };
    const tables = new FloorLayoutTablesService(prisma, access, reads);

    return { tables, prisma, tx };
  }

  it('should populate all 7 weekday codes when assigning a waiter on table creation', async () => {
    const { tables, tx, prisma } = makeHarness();
    prisma.tenantStaffMembership = {
      findFirst: jest.fn().mockResolvedValue({ id: 'waiter-1' }),
    };

    await tables.createTable('user-1', {
      locationId: 'loc-1',
      displayNumber: '12',
      assignedWaiterMembershipId: 'waiter-1',
    });

    expect(tx.diningTableShiftCoverage.createMany).toHaveBeenCalledTimes(1);
    const payload = tx.diningTableShiftCoverage.createMany.mock.calls[0][0];
    expect(payload.skipDuplicates).toBe(true);
    expect(payload.data.map((r: any) => r.dayCode)).toEqual([...WEEKDAY_ORDER]);
  });

  it('should skip bulk tables whose displayName already exists case-insensitively', async () => {
    const { tables, prisma } = makeHarness();
    prisma.diningTable.findMany.mockResolvedValue([
      { displayNumber: 'T1', displayName: 'Table 1' },
      { displayNumber: '2', displayName: 'Table 2' },
    ]);

    const res = await tables.bulkCreateTables('user-1', {
      locationId: 'loc-1',
      startNumber: 1,
      count: 3,
    });

    expect(res.created).toBe(1);
    expect(res.skipped).toBe(2);
    expect(res.skippedNumbers).toEqual(['1', '2']);
    expect(prisma.diningTable.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          displayNumber: '3',
          displayName: 'Table 3',
        }),
      ],
    });
  });

  it('should throw 409 ConflictException when table displayName collides on createTable', async () => {
    const { tables, prisma } = makeHarness();
    prisma.diningTable.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'tbl-old', displayName: 'Patio 1', displayNumber: 'P1' });

    await expect(
      tables.createTable('user-1', {
        locationId: 'loc-1',
        displayNumber: '99',
        displayName: 'patio 1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
