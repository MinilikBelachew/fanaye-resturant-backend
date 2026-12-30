jest.mock('../realtime/ops-notify.service', () => ({
  OpsNotifyService: class {},
}));

import {
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { FloorSessionsService } from './sessions/floor-sessions.service';
import { FloorReadsService } from './reads/floor-reads.service';
import { BillingReadsService } from '../billing/reads/billing-reads.service';
import { StationsSettingsService } from '../stations/settings/stations-settings.service';
import { callPickupLabel } from '../stations/shared/stations-format';
import {
  formatTableSessionDisplayName,
  resolveNextAutoCustomerName,
  syncDiningTableOccupancyTx,
} from './shared/floor-session-label.util';

describe('Multi-session tables & customer labels', () => {
  const TENANT_ID = '11111111-1111-4111-8111-111111111111';
  const BRANCH_ID = '22222222-2222-4222-8222-222222222222';
  const TABLE_ID = '33333333-3333-4333-8333-333333333333';
  const WAITER_ID = '44444444-4444-4444-8444-444444444444';
  const SHIFT_ID = '55555555-5555-4555-8555-555555555555';
  const USER_ID = '66666666-6666-4666-8666-666666666666';

  function createSessionHarness(opts: {
    allowMulti: boolean;
    initialOpenSessions?: Array<{
      id: string;
      openedAt: Date;
      customerName: string | null;
      status?: string;
    }>;
    sittingSessions?: Array<{ customerName: string | null }>;
    tableStatus?: string;
  }) {
    const createdPayloads: any[] = [];
    const diningTableUpdates: any[] = [];
    const openSessions = opts.initialOpenSessions ?? [];

    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue({
          allowMultipleSessionsPerTable: opts.allowMulti,
        }),
      },
      tableSession: {
        findMany: jest.fn().mockImplementation((args: any) =>
          Promise.resolve(
            args?.where?.closedAt === null
              ? openSessions
              : (opts.sittingSessions ?? openSessions),
          ),
        ),
        create: jest.fn().mockImplementation(({ data }: any) => {
          createdPayloads.push(data);
          return Promise.resolve({
            id: `sess-${createdPayloads.length}`,
            ...data,
            closedAt: null,
            version: 1,
            table: {
              displayName: 'Table 1',
              displayNumber: '1',
              location: { name: 'Main Hall' },
            },
            primaryWaiter: { employeeDisplayName: 'Hana' },
          });
        }),
      },
      tableAssignment: {
        create: jest.fn().mockResolvedValue({ id: 'assign-1' }),
      },
      diningTable: {
        update: jest.fn().mockImplementation((args: any) => {
          diningTableUpdates.push(args);
          return Promise.resolve(args);
        }),
      },
    };

    const prisma: any = {
      diningTable: {
        findFirst: jest.fn().mockResolvedValue({
          id: TABLE_ID,
          branchId: BRANCH_ID,
          status:
            opts.tableStatus ??
            (openSessions.length > 0 ? 'OCCUPIED' : 'AVAILABLE'),
          location: { id: 'loc-1', code: 'MAIN', name: 'Main Hall' },
        }),
      },
      $transaction: jest.fn((cb: any) => cb(tx)),
      tableSession: {
        findFirst: jest.fn(),
        update: jest.fn(),
      },
    };

    const access: any = {
      requireWaiterOnShift: jest.fn().mockResolvedValue({
        userId: USER_ID,
        tenantId: TENANT_ID,
        branchId: BRANCH_ID,
        staffMembershipId: WAITER_ID,
        shiftSessionId: SHIFT_ID,
        roleCode: 'WAITER',
      }),
      canWaiterOpenTable: jest.fn().mockResolvedValue(true),
      resolveBranchBusinessDay: jest.fn().mockResolvedValue({
        businessDate: new Date('2026-12-30T00:00:00.000Z'),
      }),
      requireSessionActor: jest.fn().mockResolvedValue({
        userId: USER_ID,
        tenantId: TENANT_ID,
        branchId: BRANCH_ID,
        staffMembershipId: WAITER_ID,
        roleCode: 'WAITER',
      }),
      assertCanManageSession: jest.fn().mockResolvedValue(undefined),
    };

    const reads = new FloorReadsService(prisma, {} as any, access);
    const idempotency: any = {
      requireIdempotencyKey: jest.fn().mockReturnValue('idem-1'),
      findIdempotent: jest.fn().mockResolvedValue(null),
      storeIdempotent: jest.fn().mockResolvedValue(undefined),
    };

    const service = new FloorSessionsService(
      prisma,
      {} as any,
      access,
      reads,
      idempotency,
    );

    return { service, prisma, tx, createdPayloads, diningTableUpdates, access };
  }

  it('should block a second open session when allowMultipleSessionsPerTable is false', async () => {
    const { service } = createSessionHarness({
      allowMulti: false,
      initialOpenSessions: [
        {
          id: 'sess-existing',
          openedAt: new Date('2026-12-30T09:00:00Z'),
          customerName: null,
        },
      ],
    });

    await expect(
      service.startSession(USER_ID, { tableId: TABLE_ID }, 'idem-1'),
    ).rejects.toThrow(ConflictException);
  });

  it('should auto-assign Customer 1 and Customer 2 when allowMultipleSessionsPerTable is true', async () => {
    const h1 = createSessionHarness({
      allowMulti: true,
      initialOpenSessions: [],
    });
    const first = await h1.service.startSession(
      USER_ID,
      { tableId: TABLE_ID },
      'idem-1',
    );
    expect(first.customerName).toBe('Customer 1');

    const h2 = createSessionHarness({
      allowMulti: true,
      initialOpenSessions: [
        {
          id: 'sess-1',
          openedAt: new Date('2026-12-30T09:00:00Z'),
          customerName: 'Customer 1',
        },
      ],
      sittingSessions: [
        { customerName: 'Customer 1' },
        { customerName: 'Customer 2' }, // previously closed during same sitting
      ],
    });
    const second = await h2.service.startSession(
      USER_ID,
      { tableId: TABLE_ID },
      'idem-2',
    );
    expect(second.customerName).toBe('Customer 3');
  });

  it('should rename a customer tab cleanly and reject blank customer names', async () => {
    const { service, prisma } = createSessionHarness({ allowMulti: true });
    prisma.tableSession.findFirst.mockResolvedValue({
      id: 'sess-2',
      tableId: TABLE_ID,
      branchId: BRANCH_ID,
      status: 'OPEN',
      sessionKind: 'DINE_IN',
      customerName: 'Customer 2',
      customerPhone: null,
      primaryWaiterMembershipId: WAITER_ID,
      guestCount: 1,
      openedAt: new Date('2026-12-30T10:00:00Z'),
      closedAt: null,
      businessDate: new Date('2026-12-30T00:00:00Z'),
      version: 2,
      table: {
        displayName: 'Table 1',
        displayNumber: '1',
        location: { name: 'Main Hall' },
      },
      primaryWaiter: { employeeDisplayName: 'Hana' },
      assignments: [],
    });
    prisma.tableSession.update.mockImplementation(({ data }: any) =>
      Promise.resolve({
        id: 'sess-2',
        tableId: TABLE_ID,
        status: 'OPEN',
        sessionKind: 'DINE_IN',
        customerName: data.customerName,
        customerPhone: null,
        primaryWaiterMembershipId: WAITER_ID,
        guestCount: 1,
        openedAt: new Date('2026-12-30T10:00:00Z'),
        closedAt: null,
        businessDate: new Date('2026-12-30T00:00:00Z'),
        version: 3,
        table: {
          displayName: 'Table 1',
          displayNumber: '1',
          location: { name: 'Main Hall' },
        },
        primaryWaiter: { employeeDisplayName: 'Hana' },
      }),
    );

    const renamed = await service.updateCustomerName(USER_ID, 'sess-2', {
      customerName: '  Abebe  ',
      expectedVersion: 2,
    });
    expect(renamed.customerName).toBe('Abebe');
    expect(renamed.version).toBe(3);

    await expect(
      service.updateCustomerName(USER_ID, 'sess-2', { customerName: '   ' }),
    ).rejects.toThrow(UnprocessableEntityException);
  });

  it('should keep table OCCUPIED until the last open session closes and format labels consistently', async () => {
    const update = jest.fn().mockResolvedValue({});
    const txKeepBusy: any = {
      tableSession: { count: jest.fn().mockResolvedValue(1) },
      diningTable: { update },
    };
    const busy = await syncDiningTableOccupancyTx(txKeepBusy, TABLE_ID);
    expect(busy).toBe(true);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'OCCUPIED' }),
      }),
    );

    const txNowFree: any = {
      tableSession: { count: jest.fn().mockResolvedValue(0) },
      diningTable: { update },
    };
    const stillBusy = await syncDiningTableOccupancyTx(txNowFree, TABLE_ID);
    expect(stillBusy).toBe(false);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'AVAILABLE' }),
      }),
    );

    expect(
      formatTableSessionDisplayName(
        { displayName: 'Table 1', displayNumber: '1' },
        'Customer 2',
      ),
    ).toBe('1 · Customer 2');
    expect(
      formatTableSessionDisplayName(
        { displayName: 'Table 1', displayNumber: '1' },
        null,
      ),
    ).toBe('1');
    expect(
      resolveNextAutoCustomerName(['Customer 1', 'Abebe', 'Customer 3']),
    ).toBe('Customer 4');
  });

  it('should include customer labels in cashier bill requests for multi-session tables', async () => {
    const prisma: any = {
      billRequest: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'req-1',
            tableSessionId: 'sess-1',
            roomSessionId: null,
            outsideOrderId: null,
            requestedByMembershipId: WAITER_ID,
            requestedAt: new Date('2026-12-30T10:00:00Z'),
            requestedBy: { employeeDisplayName: 'Hana' },
            tableSession: {
              version: 2,
              customerName: 'Customer 1',
              table: { displayName: 'Table 1', displayNumber: '1' },
              orders: [{ items: [] }],
            },
            roomSession: null,
            outsideOrder: null,
          },
          {
            id: 'req-2',
            tableSessionId: 'sess-2',
            roomSessionId: null,
            outsideOrderId: null,
            requestedByMembershipId: WAITER_ID,
            requestedAt: new Date('2026-12-30T10:05:00Z'),
            requestedBy: { employeeDisplayName: 'Hana' },
            tableSession: {
              version: 4,
              customerName: 'Abebe',
              table: { displayName: 'Table 1', displayNumber: '1' },
              orders: [{ items: [] }],
            },
            roomSession: null,
            outsideOrder: null,
          },
        ]),
      },
    };
    const billingReads = new BillingReadsService(
      prisma,
      { requireBranch: jest.fn().mockResolvedValue({ branchId: BRANCH_ID }) } as any,
      { assertCan: jest.fn() } as any,
      {} as any,
    );

    const res = await billingReads.listCashierBillRequests(USER_ID);
    expect(res.data).toHaveLength(2);
    expect(res.data[0].tableDisplayName).toBe('1 · Customer 1');
    expect(res.data[0].customerName).toBe('Customer 1');
    expect(res.data[1].tableDisplayName).toBe('1 · Abebe');
    expect(res.data[1].customerName).toBe('Abebe');
  });

  it('should reject stale version or closed session on customer rename', async () => {
    const { service, prisma } = createSessionHarness({ allowMulti: true });
    prisma.tableSession.findFirst.mockResolvedValueOnce({
      id: 'sess-stale',
      tableId: TABLE_ID,
      branchId: BRANCH_ID,
      status: 'OPEN',
      customerName: 'Customer 1',
      primaryWaiterMembershipId: WAITER_ID,
      closedAt: null,
      version: 5,
      table: { displayName: 'Table 1', displayNumber: '1', location: { name: 'Main Hall' } },
      primaryWaiter: { employeeDisplayName: 'Hana' },
      assignments: [],
    });

    await expect(
      service.updateCustomerName(USER_ID, 'sess-stale', {
        customerName: 'Updated',
        expectedVersion: 2,
      }),
    ).rejects.toThrow(ConflictException);

    prisma.tableSession.findFirst.mockResolvedValueOnce({
      id: 'sess-closed',
      tableId: TABLE_ID,
      branchId: BRANCH_ID,
      status: 'CLOSED',
      customerName: 'Customer 1',
      primaryWaiterMembershipId: WAITER_ID,
      closedAt: new Date('2026-12-30T11:00:00Z'),
      version: 2,
      table: { displayName: 'Table 1', displayNumber: '1', location: { name: 'Main Hall' } },
      primaryWaiter: { employeeDisplayName: 'Hana' },
      assignments: [],
    });

    await expect(
      service.updateCustomerName(USER_ID, 'sess-closed', {
        customerName: 'Updated',
      }),
    ).rejects.toThrow(UnprocessableEntityException);
  });

  it('should offer asNewTab on move collision and disambiguate colliding Customer 1 when moving asNewTab', async () => {
    const SOURCE_TABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const TARGET_TABLE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sourceUpdatePayloads: any[] = [];
    const occupancySyncCounts: any[] = [];

    const tx = {
      tableSession: {
        update: jest.fn().mockImplementation(({ data }: any) => {
          sourceUpdatePayloads.push(data);
          return Promise.resolve({ id: 'sess-src', ...data });
        }),
        count: jest.fn().mockResolvedValue(0),
        findFirstOrThrow: jest.fn().mockImplementation(() =>
          Promise.resolve({
            id: 'sess-src',
            tableId: TARGET_TABLE,
            status: 'OPEN',
            sessionKind: 'DINE_IN',
            customerName:
              sourceUpdatePayloads[0]?.customerName ?? 'Customer 1',
            customerPhone: null,
            primaryWaiterMembershipId: WAITER_ID,
            guestCount: 1,
            openedAt: new Date('2026-12-30T10:00:00Z'),
            closedAt: null,
            businessDate: new Date('2026-12-30T00:00:00Z'),
            version: 2,
            table: {
              displayName: 'Table 1',
              displayNumber: '1',
              location: { name: 'Main Hall' },
            },
            primaryWaiter: { employeeDisplayName: 'Hana' },
          }),
        ),
      },
      diningTable: {
        update: jest.fn().mockImplementation((args: any) => {
          occupancySyncCounts.push(args);
          return Promise.resolve(args);
        }),
      },
    };

    const prisma: any = {
      tableSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-src',
          tableId: SOURCE_TABLE,
          branchId: BRANCH_ID,
          status: 'OPEN',
          customerName: 'Customer 1',
          primaryWaiterMembershipId: WAITER_ID,
          guestCount: 1,
          version: 1,
          table: { displayName: 'Table 2', displayNumber: '2', location: { name: 'Main Hall' } },
          primaryWaiter: { employeeDisplayName: 'Hana' },
        }),
      },
      diningTable: {
        findFirst: jest.fn().mockResolvedValue({
          id: TARGET_TABLE,
          branchId: BRANCH_ID,
          location: { code: 'MAIN', name: 'Main Hall' },
          sessions: [
            {
              id: 'sess-target-1',
              tableId: TARGET_TABLE,
              status: 'ACTIVE_ORDER',
              customerName: 'Customer 1',
              guestCount: 1,
              primaryWaiterMembershipId: WAITER_ID,
              primaryWaiterShiftSessionId: SHIFT_ID,
              bill: null,
              table: { displayName: 'Table 1', displayNumber: '1', location: { name: 'Main Hall' } },
              primaryWaiter: { employeeDisplayName: 'Hana' },
            },
          ],
        }),
      },
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue({
          allowMultipleSessionsPerTable: true,
        }),
      },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };

    const access: any = {
      requireSessionActor: jest.fn().mockResolvedValue({
        userId: USER_ID,
        tenantId: TENANT_ID,
        branchId: BRANCH_ID,
        staffMembershipId: WAITER_ID,
        roleCode: 'WAITER',
      }),
      assertCanManageSession: jest.fn().mockResolvedValue(undefined),
      assertSessionTransferable: jest.fn(),
      getBranchTimeZone: jest.fn().mockResolvedValue('Africa/Addis_Ababa'),
      resolveCoverageWaiterOpenShift: jest.fn().mockResolvedValue(null),
    };
    const reads = new FloorReadsService(prisma, {} as any, access);
    const idempotency: any = {
      requireIdempotencyKey: jest.fn(),
      findIdempotent: jest.fn(),
      storeIdempotent: jest.fn(),
    };
    const service = new FloorSessionsService(
      prisma,
      {} as any,
      access,
      reads,
      idempotency,
    );

    // Case 5a: occupied target throws TABLE_MERGE_CONFIRM_REQUIRED with allowNewTabMove
    await expect(
      service.moveSession(USER_ID, 'sess-src', {
        targetTableId: TARGET_TABLE,
        expectedVersion: 1,
      }),
    ).rejects.toThrow(ConflictException);

    // Case 5b: move with asNewTab preserves separation and disambiguates Customer 1 -> Customer 2
    const moved = await service.moveSession(USER_ID, 'sess-src', {
      targetTableId: TARGET_TABLE,
      expectedVersion: 1,
      asNewTab: true,
    });
    expect(sourceUpdatePayloads[0]).toMatchObject({
      tableId: TARGET_TABLE,
      customerName: 'Customer 2',
    });
    expect(moved.customerName).toBe('Customer 2');
    expect(occupancySyncCounts[0]).toMatchObject({
      where: { id: SOURCE_TABLE },
      data: expect.objectContaining({ status: 'AVAILABLE' }),
    });
    expect(occupancySyncCounts[1]).toMatchObject({
      where: { id: TARGET_TABLE },
      data: expect.objectContaining({ status: 'OCCUPIED' }),
    });
  });

  it('should aggregate multi-waiter open sessions per table in FloorReadsService and format station/active bills', async () => {
    const WAITER_2 = '77777777-7777-4777-8777-777777777777';
    const prisma: any = {
      tableSession: { findMany: jest.fn().mockResolvedValue([]) },
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue({
          allowMultipleSessionsPerTable: true,
        }),
      },
      tableLocation: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'loc-1', code: 'MAIN', name: 'Main Hall', sortOrder: 1, isVip: false },
        ]),
      },
      diningTable: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: TABLE_ID,
            displayName: 'Table 8',
            displayNumber: '8',
            locationId: 'loc-1',
            status: 'OCCUPIED',
            isVip: false,
            version: 2,
            location: { name: 'Main Hall', code: 'MAIN', isVip: false, sortOrder: 1 },
            sessions: [
              {
                id: 'sess-a',
                status: 'ACTIVE_ORDER',
                customerName: 'Customer 1',
                openedAt: new Date('2026-12-30T09:00:00Z'),
                guestCount: 1,
                primaryWaiterMembershipId: WAITER_ID,
                version: 1,
                primaryWaiter: { employeeDisplayName: 'Hana' },
                orderItems: [{ state: 'IN_PREPARATION' }],
              },
              {
                id: 'sess-b',
                status: 'BILL_REQUESTED',
                customerName: 'Abebe',
                openedAt: new Date('2026-12-30T09:10:00Z'),
                guestCount: 2,
                primaryWaiterMembershipId: WAITER_2,
                version: 3,
                primaryWaiter: { employeeDisplayName: 'Dawit' },
                orderItems: [{ state: 'READY' }, { state: 'READY' }],
              },
            ],
          },
        ]),
      },
      diningTableShiftCoverage: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const access: any = {
      resolveBranchBusinessDay: jest.fn().mockResolvedValue({
        now: new Date('2026-12-30T10:00:00Z'),
        timeZone: 'Africa/Addis_Ababa',
        cutoffHour: 0,
        dayCode: 'Wed',
        ymd: '2026-12-30',
        businessDate: new Date('2026-12-30T00:00:00Z'),
        waiterFloorMode: 'SHIFT',
      }),
      resolveActiveShiftDefinitionId: jest.fn().mockResolvedValue(null),
    };

    const reads = new FloorReadsService(prisma, {} as any, access);
    const floorForDawit = await reads.loadFloor({
      tenantId: TENANT_ID,
      branchId: BRANCH_ID,
      staffMembershipId: WAITER_2,
      roleCode: 'WAITER',
    } as any);

    expect(floorForDawit.allowMultipleSessionsPerTable).toBe(true);
    expect(floorForDawit.data).toHaveLength(1);
    const t8 = floorForDawit.data[0];
    expect(t8.openSessionCount).toBe(2);
    expect(t8.mine).toBe(true);
    expect(t8.tableSessionId).toBe('sess-b');
    expect(t8.readyItemCount).toBe(2);
    expect(t8.sessions?.map((s) => s.customerName)).toEqual([
      'Customer 1',
      'Abebe',
    ]);

    // Check Station KDS label + Cashier Active Bills on same table
    expect(
      callPickupLabel({
        sessionKind: 'DINE_IN',
        customerName: 'Abebe',
        table: { displayName: 'Table 8', displayNumber: '8' },
      }),
    ).toBe('8 · Abebe');

    const billingPrisma: any = {
      bill: {
        count: jest.fn().mockResolvedValue(2),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'b-1',
            billNumber: 'MAIN-20261230-0001',
            status: 'GENERATED',
            currencyCode: 'ETB',
            subtotalAmount: '150.00',
            cancelledAmount: '0.00',
            totalAmount: '150.00',
            amountPaid: '0.00',
            tableSessionId: 'sess-a',
            roomSessionId: null,
            outsideOrderId: null,
            generatedAt: new Date('2026-12-30T10:00:00Z'),
            paidAt: null,
            version: 1,
            lines: [],
            tenant: { displayName: 'Fanaye', entitlements: [] },
            branch: { name: 'Main' },
            generatedBy: { employeeDisplayName: 'Cashier', user: null },
            tableSession: {
              version: 1,
              customerName: 'Customer 1',
              table: { displayName: 'Table 8', displayNumber: '8' },
              primaryWaiter: { employeeDisplayName: 'Hana', user: null },
            },
            roomSession: null,
            outsideOrder: null,
          },
          {
            id: 'b-2',
            billNumber: 'MAIN-20261230-0002',
            status: 'GENERATED',
            currencyCode: 'ETB',
            subtotalAmount: '380.00',
            cancelledAmount: '0.00',
            totalAmount: '380.00',
            amountPaid: '0.00',
            tableSessionId: 'sess-b',
            roomSessionId: null,
            outsideOrderId: null,
            generatedAt: new Date('2026-12-30T10:05:00Z'),
            paidAt: null,
            version: 3,
            lines: [],
            tenant: { displayName: 'Fanaye', entitlements: [] },
            branch: { name: 'Main' },
            generatedBy: { employeeDisplayName: 'Cashier', user: null },
            tableSession: {
              version: 3,
              customerName: 'Abebe',
              table: { displayName: 'Table 8', displayNumber: '8' },
              primaryWaiter: { employeeDisplayName: 'Dawit', user: null },
            },
            roomSession: null,
            outsideOrder: null,
          },
        ]),
      },
    };
    const billingReads = new BillingReadsService(
      billingPrisma,
      { requireBranch: jest.fn().mockResolvedValue({ branchId: BRANCH_ID }) } as any,
      { assertCan: jest.fn() } as any,
      {} as any,
    );
    const active = await billingReads.listCashierActiveBills(USER_ID);
    expect(active.data.map((b) => [b.billNumber, b.tableDisplayName, b.waiterName])).toEqual([
      ['MAIN-20261230-0001', '8 · Customer 1', 'Hana'],
      ['MAIN-20261230-0002', '8 · Abebe', 'Dawit'],
    ]);
  });

  it('should persist allowMultipleSessionsPerTable in branch settings for manager/owner and block waiter', async () => {
    const upsertCalls: any[] = [];
    const prisma: any = {
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue({
          chefAssignmentEnabled: false,
          stationInventoryEnabled: false,
          blockOrdersOnZeroStock: false,
          allowMultipleSessionsPerTable: false,
          waiterCanGenerateBill: false,
          dispatcherCanGenerateBill: false,
          waiterFloorMode: 'SHIFT',
          businessDayCutoffHour: 0,
        }),
        upsert: jest.fn().mockImplementation(({ update }: any) => {
          upsertCalls.push(update);
          return Promise.resolve({
            chefAssignmentEnabled: false,
            stationInventoryEnabled: false,
            blockOrdersOnZeroStock: false,
            allowMultipleSessionsPerTable: Boolean(
              update.allowMultipleSessionsPerTable,
            ),
            waiterCanGenerateBill: false,
            dispatcherCanGenerateBill: false,
            waiterFloorMode: 'SHIFT',
            businessDayCutoffHour: 0,
          });
        }),
      },
      tenantEntitlement: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    const access: any = {
      requireBranch: jest
        .fn()
        .mockResolvedValueOnce({
          tenantId: TENANT_ID,
          branchId: BRANCH_ID,
          roleCode: 'WAITER',
        })
        .mockResolvedValue({
          tenantId: TENANT_ID,
          branchId: BRANCH_ID,
          roleCode: 'MANAGER',
        }),
    };

    const settingsService = new StationsSettingsService(prisma, access);

    await expect(
      settingsService.updateChefSettings(USER_ID, {
        allowMultipleSessionsPerTable: true,
      }),
    ).rejects.toThrow(ForbiddenException);

    const updated = await settingsService.updateChefSettings(USER_ID, {
      allowMultipleSessionsPerTable: true,
    });
    expect(upsertCalls[0]).toEqual({ allowMultipleSessionsPerTable: true });
    expect(updated.allowMultipleSessionsPerTable).toBe(true);
  });
});
