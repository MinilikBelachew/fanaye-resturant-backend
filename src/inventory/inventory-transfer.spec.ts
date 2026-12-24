import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { InventoryService } from './inventory.service';

jest.mock('../realtime/ops-notify.service', () => ({
  OpsNotifyService: jest.fn(),
}));

const owner = {
  userId: 'owner-1',
  tenantId: 'tenant-1',
  branchId: 'branch-1',
  roleCode: 'OWNER_ADMIN',
};

function inventoryService(prisma: Record<string, unknown>, context = owner) {
  return new InventoryService(
    prisma as never,
    { getByUserId: jest.fn().mockResolvedValue(context) } as never,
    { can: jest.fn().mockReturnValue(true) } as never,
    { broadcast: jest.fn() } as never,
  );
}

describe('inventory transfers', () => {
  it('should refuse to send stock when the restaurant has no main warehouse', async () => {
    const inventory = inventoryService({
      inventoryLocation: { findFirst: jest.fn().mockResolvedValue(null) },
    });

    await expect(
      inventory.createAndSendTransfer('owner-1', {
        toLocationId: '22222222-2222-4222-8222-222222222221',
        lines: [
          {
            ingredientId: '33333333-3333-4333-8333-333333333333',
            quantity: 2,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('should refuse to ship from a location that is not the main warehouse', async () => {
    const inventory = inventoryService({
      inventoryLocation: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'main',
            type: 'MAIN_WAREHOUSE',
            status: 'ACTIVE',
          })
          .mockResolvedValueOnce({
            id: 'branch-store',
            tenantId: 'tenant-1',
            type: 'BRANCH_STORE',
            status: 'ACTIVE',
          }),
      },
    });

    await expect(
      inventory.createAndSendTransfer('owner-1', {
        fromLocationId: 'branch-store',
        toLocationId: '22222222-2222-4222-8222-222222222221',
        lines: [
          {
            ingredientId: '33333333-3333-4333-8333-333333333333',
            quantity: 2,
          },
        ],
      }),
    ).rejects.toThrow(
      'Phase 2 transfers must ship from the main warehouse.',
    );
  });

  it('should hide a destination store that belongs to another restaurant', async () => {
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'main',
        type: 'MAIN_WAREHOUSE',
        status: 'ACTIVE',
      })
      .mockResolvedValueOnce({
        id: 'main',
        tenantId: 'tenant-1',
        type: 'MAIN_WAREHOUSE',
        status: 'ACTIVE',
      })
      .mockResolvedValueOnce(null);
    const inventory = inventoryService({
      inventoryLocation: { findFirst },
    });

    await expect(
      inventory.createAndSendTransfer('owner-1', {
        toLocationId: '44444444-4444-4444-8444-444444444444',
        lines: [
          {
            ingredientId: '33333333-3333-4333-8333-333333333333',
            quantity: 2,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: '44444444-4444-4444-8444-444444444444',
          tenantId: 'tenant-1',
        }),
      }),
    );
  });

  it('should stop a waiter from sending warehouse transfers', async () => {
    const inventory = inventoryService(
      {},
      {
        userId: 'waiter-1',
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        roleCode: 'WAITER',
      },
    );

    await expect(
      inventory.createAndSendTransfer('waiter-1', {
        toLocationId: '22222222-2222-4222-8222-222222222221',
        lines: [
          {
            ingredientId: '33333333-3333-4333-8333-333333333333',
            quantity: 2,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('should refuse to accept a transfer that is already received', async () => {
    const inventory = inventoryService({
      inventoryTransfer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'transfer-1',
          status: 'RECEIVED',
          toLocation: { branchId: 'branch-1' },
          lines: [],
        }),
      },
    });

    await expect(
      inventory.acceptTransfer('owner-1', 'transfer-1', {}),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
