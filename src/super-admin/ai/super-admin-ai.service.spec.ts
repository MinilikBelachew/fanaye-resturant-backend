import { ForbiddenException } from '@nestjs/common';
import { SuperAdminAiExecutors } from './super-admin-ai-executors';
import { SuperAdminAiService } from './super-admin-ai.service';

describe('SuperAdminAiService & SuperAdminAiExecutors', () => {
  const TENANT_ID = '11111111-1111-4111-8111-111111111111';

  it('should reject non-super-admin users before calling AI or reading data', async () => {
    const access = {
      verifySuperAdminAccess: jest
        .fn()
        .mockRejectedValue(
          new ForbiddenException('Platform super-admin access required.'),
        ),
    };
    const svc = new SuperAdminAiService(
      {} as never,
      { get: () => undefined } as never,
      access as never,
      {} as never,
    );

    await expect(
      svc.chat('user-1', { message: 'Show Abebe sales' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('should break down Cash vs Telebirr and daily close mismatches cleanly', async () => {
    const prisma = {
      tenant: {
        findUnique: jest.fn().mockResolvedValue({
          id: TENANT_ID,
          displayName: 'Abebe Restaurant',
          legalName: 'Abebe PLC',
        }),
      },
      payment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'p1',
            businessDate: new Date('2026-12-30T00:00:00.000Z'),
            method: 'CASH',
            bankProvider: null,
            transferChannel: null,
            status: 'COMPLETED',
            amount: 4200,
            branch: { name: 'Main Branch' },
            bill: { billNumber: 'B-101' },
            collector: { employeeDisplayName: 'Hana' },
            receipt: null,
          },
          {
            id: 'p2',
            businessDate: new Date('2026-12-30T00:00:00.000Z'),
            method: 'TRANSFER',
            bankProvider: 'telebirr',
            transferChannel: 'TELEBIRR',
            status: 'COMPLETED',
            amount: 3150,
            branch: { name: 'Main Branch' },
            bill: { billNumber: 'B-102' },
            collector: { employeeDisplayName: 'Dawit' },
            receipt: { id: 'r1', capturedAt: new Date() },
          },
        ]),
      },
      roomStayPayment: { findMany: jest.fn().mockResolvedValue([]) },
      butcherySale: { findMany: jest.fn().mockResolvedValue([]) },
      operationalDailyClose: {
        findMany: jest.fn().mockResolvedValue([
          {
            businessDate: new Date('2026-12-30T00:00:00.000Z'),
            status: 'DRAFT',
            branch: { name: 'Main Branch' },
            grossOrderValue: 7350,
            cancelledValue: 0,
            netBilledSales: 7350,
            cashSales: 4200,
            verifiedTransferSales: 3150,
            pendingTransferAmount: 0,
            suspiciousTransferAmount: 0,
            cashierExpectedCash: 4200,
            cashierCountedCash: 3900,
            cashierVariance: -300,
            undroppedWaiterCash: 300,
            blockingIssuesJson: ['Cashier shortage ETB 300'],
          },
        ]),
      },
      cashierReconciliation: {
        findMany: jest.fn().mockResolvedValue([
          {
            businessDate: new Date('2026-12-30T00:00:00.000Z'),
            branch: { name: 'Main Branch' },
            expectedCashAmount: 4200,
            countedCashAmount: 3900,
            varianceAmount: -300,
            cashierComment: 'Waiter Dawit still holds 300 ETB',
            status: 'SUBMITTED',
          },
        ]),
      },
      cashDrop: { findMany: jest.fn().mockResolvedValue([]) },
      cashDropDispute: { findMany: jest.fn().mockResolvedValue([]) },
      manualFinanceEntry: { findMany: jest.fn().mockResolvedValue([]) },
      billReopenRequest: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const executors = new SuperAdminAiExecutors(prisma as never);
    const out = (await executors.getPaymentAndMismatchAudit({
      tenantId: TENANT_ID,
      date: '2026-12-30',
    })) as Record<string, any>;

    expect(out.restaurant.name).toBe('Abebe Restaurant');
    expect(out.billPaymentsByChannel.totalCollectedETB).toBe(7350);
    expect(out.billPaymentsByChannel.channels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'cash', amountETB: 4200 }),
        expect.objectContaining({ key: 'telebirr', amountETB: 3150 }),
      ]),
    );
    expect(out.dailyCloses[0].cashierVarianceETB).toBe(-300);
    expect(out.cashierReconciliations[0].discrepancyType).toBe('SHORTAGE');
  });

  it('should read both audit_events and recent entity creations', async () => {
    const now = new Date('2026-12-30T11:00:00.000Z');
    const prisma = {
      auditEvent: {
        findMany: jest.fn().mockResolvedValue([
          {
            occurredAt: now,
            action: 'TENANT_UPDATED',
            entityType: 'TENANT',
            entityId: TENANT_ID,
            reason: 'Renamed branch',
            actorPlatformRole: 'PLATFORM_SUPER_ADMIN',
            actorRestaurantRole: null,
            previousStateJson: null,
            newStateJson: null,
            metadataJson: null,
            tenant: { displayName: 'Abebe Restaurant' },
            branch: null,
            actorUser: { displayName: 'Ops Admin', email: 'admin@restorch.et' },
            actorStaff: null,
          },
        ]),
      },
      menuItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            name: 'Special Tibs',
            currentPrice: 650,
            status: 'ACTIVE',
            createdAt: now,
            tenant: { displayName: 'Abebe Restaurant' },
            station: { name: 'Kitchen' },
          },
        ]),
      },
      inventoryIngredient: { findMany: jest.fn().mockResolvedValue([]) },
      tenantStaffMembership: { findMany: jest.fn().mockResolvedValue([]) },
      tenant: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const executors = new SuperAdminAiExecutors(prisma as never);
    const logs = (await executors.getAuditAndCreationLogs({})) as Record<
      string,
      any
    >;

    expect(logs.auditEvents).toHaveLength(1);
    expect(logs.auditEvents[0].actor).toBe('Ops Admin');
    expect(logs.recentEntityCreations.menuItemsCreated[0].name).toBe(
      'Special Tibs',
    );
  });

  it('should orchestrate OpenAI function calling tools cleanly', async () => {
    const access = { verifySuperAdminAccess: jest.fn().mockResolvedValue(undefined) };
    const executors = {
      executeTool: jest.fn().mockResolvedValue({
        count: 1,
        restaurants: [{ tenantId: TENANT_ID, name: 'Abebe Restaurant' }],
      }),
    };
    const createMock = jest
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call-1',
                  type: 'function',
                  function: {
                    name: 'find_restaurants',
                    arguments: '{"query":"Abebe"}',
                  },
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Abebe Restaurant collected ETB 4,200 Cash and ETB 3,150 Telebirr.',
            },
          },
        ],
      });

    const svc = new SuperAdminAiService(
      { tenant: { findUnique: jest.fn() } } as never,
      { get: () => undefined } as never,
      access as never,
      executors as never,
    );

    const res = await svc.chat(
      'sa-1',
      { message: 'What are Abebe sales today?' },
      { chat: { completions: { create: createMock } } } as never,
    );

    expect(executors.executeTool).toHaveBeenCalledWith('find_restaurants', {
      query: 'Abebe',
    });
    expect(res.toolsUsed).toEqual(['find_restaurants']);
    expect(res.toolRounds).toBe(1);
    expect(res.reply).toContain('Abebe Restaurant');
  });
});
