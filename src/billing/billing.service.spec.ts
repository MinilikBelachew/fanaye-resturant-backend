import {
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createBillingServiceForTests } from './billing-test.helpers';
import { BillingLinesService } from './lines/billing-lines.service';
import { checkPayment, lockSeat } from './financial-guard';

jest.mock('../realtime/ops-notify.service', () => ({
  OpsNotifyService: jest.fn(),
}));

const manager = {
  userId: 'manager-1',
  tenantId: 'tenant-1',
  branchId: 'branch-1',
  roleCode: 'MANAGER',
  staffMembershipId: 'member-1',
  shiftSessionId: 'shift-1',
};

function billingService(prisma: Record<string, unknown>, dailyClose?: unknown) {
  return createBillingServiceForTests(
    prisma,
    { getByUserId: jest.fn().mockResolvedValue(manager) },
    { broadcast: jest.fn() },
    dailyClose ?? {
      assertBusinessDayNotLocked: jest.fn().mockResolvedValue(undefined),
    },
    {},
    {
      can: jest.fn().mockReturnValue(true),
      assertCan: jest.fn(),
    },
    {},
    {},
  );
}

describe('billing payment rules', () => {
  it('should stop cashiers from collecting cash on a bill', async () => {
    const billing = createBillingServiceForTests(
      {
        idempotencyCommand: { findUnique: jest.fn().mockResolvedValue(null) },
        bill: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'bill-1',
            status: 'GENERATED',
            creditCustomerId: null,
          }),
        },
      },
      {
        getByUserId: jest.fn().mockResolvedValue({
          ...manager,
          roleCode: 'CASHIER',
        }),
      },
      {},
      {},
      {},
      { can: jest.fn().mockReturnValue(true), assertCan: jest.fn() },
      {},
      {},
    );

    await expect(
      billing.payCash(
        'cashier-1',
        'bill-1',
        { amount: '100.00', cashTendered: '100.00', expectedBillVersion: 1 },
        'cash-1',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('should not collect payment for a bill from another branch', async () => {
    const billing = billingService({
      idempotencyCommand: { findUnique: jest.fn().mockResolvedValue(null) },
      bill: { findFirst: jest.fn().mockResolvedValue(null) },
    });

    await expect(
      billing.payCash(
        'manager-1',
        'bill-other-branch',
        { amount: '100.00', cashTendered: '100.00', expectedBillVersion: 1 },
        'cash-2',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('should reject a second collection after the bill is already paid', async () => {
    const billing = billingService({
      idempotencyCommand: { findUnique: jest.fn().mockResolvedValue(null) },
      bill: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bill-1',
          status: 'PAID',
          totalAmount: new Prisma.Decimal('100.00'),
          amountPaid: new Prisma.Decimal('100.00'),
          businessDate: new Date('2026-12-19'),
          tableSession: {
            primaryWaiterMembershipId: 'member-1',
            sessionKind: 'DINE_IN',
          },
          roomSession: null,
          outsideOrder: null,
        }),
      },
    });

    await expect(
      billing.payCash(
        'manager-1',
        'bill-1',
        { amount: '100.00', cashTendered: '100.00', expectedBillVersion: 1 },
        'cash-3',
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('should reject cash collection when the business day is locked', async () => {
    const billing = billingService(
      {
        idempotencyCommand: { findUnique: jest.fn().mockResolvedValue(null) },
        bill: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'bill-1',
            status: 'GENERATED',
            totalAmount: new Prisma.Decimal('100.00'),
            amountPaid: new Prisma.Decimal('0.00'),
            businessDate: new Date('2026-12-19'),
            tableSession: {
              primaryWaiterMembershipId: 'member-1',
              sessionKind: 'DINE_IN',
            },
            roomSession: null,
            outsideOrder: null,
          }),
        },
      },
      {
        assertBusinessDayNotLocked: jest
          .fn()
          .mockRejectedValue(new Error('DAILY_CLOSE_LOCKED')),
      },
    );

    await expect(
      billing.payCash(
        'manager-1',
        'bill-1',
        { amount: '100.00', cashTendered: '100.00', expectedBillVersion: 1 },
        'cash-4',
      ),
    ).rejects.toThrow('DAILY_CLOSE_LOCKED');
  });

  it('should reject a payment that is more than the remaining balance', async () => {
    const billing = billingService({
      idempotencyCommand: { findUnique: jest.fn().mockResolvedValue(null) },
      bill: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bill-1',
          status: 'GENERATED',
          totalAmount: new Prisma.Decimal('100.00'),
          amountPaid: new Prisma.Decimal('0.00'),
          businessDate: new Date('2026-12-19'),
          tableSession: {
            primaryWaiterMembershipId: 'member-1',
            sessionKind: 'DINE_IN',
          },
          roomSession: null,
          outsideOrder: null,
        }),
      },
    });

    await expect(
      billing.payCash(
        'manager-1',
        'bill-1',
        { amount: '150.00', cashTendered: '150.00', expectedBillVersion: 1 },
        'cash-5',
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'PAYMENT_AMOUNT_INVALID' }),
    });
  });
});

describe('billing financial guard', () => {
  it('should reject payment when the bill version is stale', async () => {
    const tx = {
      bill: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'bill-1',
            branchId: 'branch-1',
            businessDate: new Date('2026-12-19'),
            tableSessionId: 'session-1',
          })
          .mockResolvedValueOnce({
            id: 'bill-1',
            version: 3,
            status: 'GENERATED',
            lines: [],
            payments: [],
            totalAmount: new Prisma.Decimal('0'),
            amountPaid: new Prisma.Decimal('0'),
          }),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      operationalDailyClose: {
        findUnique: jest.fn().mockResolvedValue({ status: 'OPEN' }),
      },
    };

    await expect(checkPayment(tx as never, 'bill-1', 2)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'BILL_CHANGED_RELOAD' }),
    });
  });

  it('should reject writes after the business day is locked', async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      operationalDailyClose: {
        findUnique: jest.fn().mockResolvedValue({ status: 'LOCKED' }),
      },
    };

    await expect(
      lockSeat(tx as never, {
        branchId: 'branch-1',
        businessDate: new Date('2026-12-19'),
        tableSessionId: 'session-1',
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'DAILY_CLOSE_LOCKED' }),
    });
  });

  it('should allocate billNumber past gapped sequences inside a transaction lock', async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      branch: {
        findUnique: jest.fn().mockResolvedValue({
          displayCode: 'BOLE',
          name: 'Bole Branch',
        }),
      },
      bill: {
        findMany: jest.fn().mockResolvedValue([
          { billNumber: 'BOLE-20261219-0001' },
          { billNumber: 'BOLE-20261219-0003' },
        ]),
        count: jest.fn().mockResolvedValue(2),
      },
    };
    const lines = new BillingLinesService({} as never);
    const next = await lines.nextBillNumber(
      'branch-1',
      new Date(2026, 11, 19),
      tx as never,
    );

    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(next).toBe('BOLE-20261219-0004');
  });
});
