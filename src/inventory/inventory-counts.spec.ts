import { BadRequestException, ConflictException } from '@nestjs/common';
import { InventoryCountsService } from './counts/inventory-counts.service';

describe('InventoryCountsService draft lifecycle', () => {
  const ctx = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    roleCode: 'MANAGER',
    staffMembershipId: 'member-1',
    shiftSessionId: null,
  };

  function makeService(prisma: Record<string, unknown>, central = false) {
    const access = {
      requireInventoryAccess: jest.fn().mockResolvedValue(ctx),
      hasCentralInventoryScope: jest.fn().mockResolvedValue(central),
    };
    const locations = {
      resolveLocationForWrite: jest.fn().mockResolvedValue({
        id: 'loc-1',
        branchId: 'branch-1',
        type: 'BRANCH_STORE',
      }),
      resolveScopedLocationId: jest.fn().mockResolvedValue('loc-1'),
    };
    const ingredients = {
      resolveCountIngredientIds: jest.fn().mockResolvedValue(['ing-1']),
      pickBalance: jest.fn().mockReturnValue({ onHandQty: 10 }),
    };
    const stock = {};
    return {
      service: new InventoryCountsService(
        prisma as never,
        access as never,
        locations as never,
        ingredients as never,
        stock as never,
      ),
      ingredients,
    };
  }

  it('should delete an existing DRAFT count and block deleting POSTED counts', async () => {
    const deleteFn = jest.fn().mockResolvedValue({ id: 'cnt-1' });
    const { service } = makeService({
      inventoryCountSession: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'cnt-1', status: 'DRAFT' })
          .mockResolvedValueOnce({ id: 'cnt-2', status: 'POSTED' }),
        delete: deleteFn,
      },
    });

    await expect(service.deleteCount('user-1', 'cnt-1')).resolves.toEqual({
      data: { id: 'cnt-1', deleted: true },
    });
    expect(deleteFn).toHaveBeenCalledWith({ where: { id: 'cnt-1' } });

    await expect(service.deleteCount('user-1', 'cnt-2')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('should auto-clean an empty 0-line DRAFT on startCount while rejecting non-empty DRAFTs', async () => {
    const deleteFn = jest.fn().mockResolvedValue({ id: 'dead-draft' });
    const createFn = jest.fn().mockResolvedValue({ id: 'fresh-draft' });
    const createManyFn = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      inventoryCountSession: { create: createFn },
      inventoryCountLine: { createMany: createManyFn },
    };

    const { service } = makeService({
      inventoryCountSession: {
        findFirst: jest
          .fn()
          // 1st call: dead 0-line draft
          .mockResolvedValueOnce({
            id: 'dead-draft',
            status: 'DRAFT',
            _count: { lines: 0 },
          })
          // getCount inside startCount after creating fresh-draft
          .mockResolvedValueOnce({
            id: 'fresh-draft',
            status: 'DRAFT',
            notes: null,
            createdAt: new Date('2026-12-29T07:00:00Z'),
            postedAt: null,
            lines: [],
          })
          // 2nd startCount call: non-empty draft exists
          .mockResolvedValueOnce({
            id: 'real-draft',
            status: 'DRAFT',
            _count: { lines: 4 },
          }),
        delete: deleteFn,
      },
      inventoryIngredient: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'ing-1',
            name: 'Teff Flour',
            unit: 'kg',
            balances: [{ locationId: 'loc-1', onHandQty: 40, updatedAt: new Date() }],
          },
        ]),
      },
      $transaction: jest.fn((cb: (t: typeof tx) => unknown) => cb(tx)),
    });

    await service.startCount('user-1', { scope: 'ALL' } as never);
    expect(deleteFn).toHaveBeenCalledWith({ where: { id: 'dead-draft' } });
    expect(createFn).toHaveBeenCalled();

    await expect(
      service.startCount('user-1', { scope: 'ALL' } as never),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
