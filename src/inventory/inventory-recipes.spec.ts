import { UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { InventoryRecipesService } from './recipes/inventory-recipes.service';
import { InventoryIngredientsService } from './catalog/inventory-ingredients.service';

describe('InventoryRecipesService zero-stock safeguard', () => {
  function makeRecipesService(opts: {
    stationInventoryEnabled?: boolean;
    blockOrdersOnZeroStock?: boolean;
    rawBalanceRows?: Record<string, number>;
    recipeLines?: Array<{
      ingredientId: string;
      name: string;
      unit: string;
      qtyPerServing: number;
      standardYieldPercent?: number | null;
    }>;
  }) {
    const locations = {
      isStationInventoryEnabled: jest
        .fn()
        .mockResolvedValue(Boolean(opts.stationInventoryEnabled)),
      findStationStoreForStation: jest.fn().mockResolvedValue({
        id: 'loc-station-1',
        name: 'Kitchen Store',
      }),
      ensureDefaultLocation: jest.fn().mockResolvedValue({
        id: 'loc-branch-1',
        name: 'Bole Store',
      }),
    };
    const stock = {
      applyDelta: jest.fn().mockResolvedValue({}),
    };
    const lockOrder: string[] = [];
    const tx = {
      inventoryLedgerEntry: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      menuItemRecipeLine: {
        findMany: jest.fn().mockResolvedValue(
          (opts.recipeLines ?? []).map((line) => ({
            ingredientId: line.ingredientId,
            quantityPerServing: new Prisma.Decimal(line.qtyPerServing),
            unit: line.unit,
            ingredient: {
              name: line.name,
              unit: line.unit,
              standardYieldPercent:
                line.standardYieldPercent != null
                  ? new Prisma.Decimal(line.standardYieldPercent)
                  : null,
            },
          })),
        ),
      },
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue({
          blockOrdersOnZeroStock: Boolean(opts.blockOrdersOnZeroStock),
        }),
      },
      orderItem: {
        findUnique: jest.fn().mockResolvedValue({
          currentPreparationStationId: 'station-1',
          itemNameSnapshot: 'Special Tibs',
        }),
      },
      menuItem: {
        findUnique: jest.fn().mockResolvedValue({
          preparationStationId: 'station-1',
          name: 'Special Tibs',
        }),
      },
      $queryRaw: jest.fn().mockImplementation((sql: Prisma.Sql) => {
        const values = (sql as unknown as { values?: unknown[] }).values ?? [];
        const ingredientId = String(values[1] ?? '');
        lockOrder.push(ingredientId);
        const qty = opts.rawBalanceRows?.[ingredientId];
        if (qty === undefined) return Promise.resolve([]);
        return Promise.resolve([{ on_hand_qty: new Prisma.Decimal(qty) }]);
      }),
    };

    return {
      service: new InventoryRecipesService(
        {} as never,
        locations as never,
        stock as never,
      ),
      tx,
      stock,
      locations,
      lockOrder,
    };
  }

  const orderItem = {
    id: 'oi-1',
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    menuItemId: 'menu-1',
    quantity: 1,
  };

  it('should allow negative depletion when blockOrdersOnZeroStock is false', async () => {
    const { service, tx, stock } = makeRecipesService({
      blockOrdersOnZeroStock: false,
      recipeLines: [
        { ingredientId: 'ing-beef', name: 'Beef', unit: 'kg', qtyPerServing: 0.5 },
      ],
    });

    await expect(
      service.depleteForOrderItem(tx as never, orderItem, 'member-1'),
    ).resolves.toBeUndefined();
    expect(stock.applyDelta).toHaveBeenCalledTimes(1);
    expect(Number(stock.applyDelta.mock.calls[0][3])).toBe(-0.5);
  });

  it('should reject orders with 422 INSUFFICIENT_INGREDIENT_STOCK when blockOrdersOnZeroStock is true and balance row is missing', async () => {
    const { service, tx, stock } = makeRecipesService({
      blockOrdersOnZeroStock: true,
      rawBalanceRows: {},
      recipeLines: [
        { ingredientId: 'ing-beef', name: 'Beef', unit: 'kg', qtyPerServing: 0.5 },
      ],
    });

    let thrown: unknown;
    try {
      await service.depleteForOrderItem(tx as never, orderItem, 'member-1');
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(UnprocessableEntityException);
    const resp = (thrown as UnprocessableEntityException).getResponse() as Record<
      string,
      unknown
    >;
    expect(resp.status).toBe(422);
    expect(resp.code).toBe('INSUFFICIENT_INGREDIENT_STOCK');
    expect(resp.message).toBe(
      'Not enough "Beef" at Bole Store for "Special Tibs" (have 0 kg, need 0.5 kg).',
    );
    expect(stock.applyDelta).not.toHaveBeenCalled();
  });

  it('should aggregate duplicate ingredient recipe lines and lock rows in ascending ingredientId order', async () => {
    const { service, tx, stock, lockOrder } = makeRecipesService({
      stationInventoryEnabled: true,
      blockOrdersOnZeroStock: true,
      rawBalanceRows: {
        'ing-a': 1,
        'ing-z': 5,
      },
      recipeLines: [
        { ingredientId: 'ing-z', name: 'Onion', unit: 'kg', qtyPerServing: 0.5 },
        { ingredientId: 'ing-a', name: 'Butter', unit: 'kg', qtyPerServing: 0.6 },
        { ingredientId: 'ing-a', name: 'Butter', unit: 'kg', qtyPerServing: 0.6 },
      ],
    });

    let thrown: unknown;
    try {
      await service.depleteForOrderItem(tx as never, orderItem, 'member-1');
    } catch (err) {
      thrown = err;
    }

    expect(lockOrder).toEqual(['ing-a', 'ing-z'].slice(0, lockOrder.length));
    expect(thrown).toBeInstanceOf(UnprocessableEntityException);
    const resp = (thrown as UnprocessableEntityException).getResponse() as Record<
      string,
      unknown
    >;
    expect(resp.message).toBe(
      'Not enough "Butter" at Kitchen Store for "Special Tibs" (have 1 kg, need 1.2 kg).',
    );
    expect(stock.applyDelta).not.toHaveBeenCalled();
  });

  it('should deplete from station store when blockOrdersOnZeroStock is true and station balance covers need', async () => {
    const { service, tx, stock, lockOrder } = makeRecipesService({
      stationInventoryEnabled: true,
      blockOrdersOnZeroStock: true,
      rawBalanceRows: {
        'ing-a': 2,
        'ing-z': 1,
      },
      recipeLines: [
        { ingredientId: 'ing-z', name: 'Garlic', unit: 'kg', qtyPerServing: 0.2 },
        { ingredientId: 'ing-a', name: 'Butter', unit: 'kg', qtyPerServing: 0.5 },
      ],
    });

    await service.depleteForOrderItem(tx as never, orderItem, 'member-1');

    expect(lockOrder).toEqual(['ing-a', 'ing-z']);
    expect(stock.applyDelta).toHaveBeenCalledTimes(2);
    expect(stock.applyDelta.mock.calls[0][1].locationId).toBe('loc-station-1');
  });
});

describe('InventoryIngredientsService negative balance visibility', () => {
  it('should return negativeCount summary and isNegativeStock flags in listBalances', async () => {
    const queryRaw = jest.fn().mockResolvedValue([
      {
        ids: ['ing-neg', 'ing-ok'],
        total: 2,
        low: 1,
        negtotal: 1,
        value: '200.00',
        lowvalue: '-100.00',
      },
    ]);
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'ing-neg',
        name: 'Butter',
        unit: 'kg',
        itemKind: 'RAW',
        unitCost: new Prisma.Decimal(100),
        standardYieldPercent: null,
        parLevel: new Prisma.Decimal(5),
        status: 'ACTIVE',
        imageUrl: null,
        categoryId: null,
        category: null,
        updatedAt: new Date('2026-12-30T00:00:00Z'),
        balances: [
          {
            locationId: '22222222-2222-2222-2222-222222222222',
            onHandQty: new Prisma.Decimal(-1),
            updatedAt: new Date('2026-12-30T00:00:00Z'),
          },
        ],
      },
      {
        id: 'ing-ok',
        name: 'Salt',
        unit: 'kg',
        itemKind: 'RAW',
        unitCost: new Prisma.Decimal(10),
        standardYieldPercent: null,
        parLevel: new Prisma.Decimal(2),
        status: 'ACTIVE',
        imageUrl: null,
        categoryId: null,
        category: null,
        updatedAt: new Date('2026-12-30T00:00:00Z'),
        balances: [
          {
            locationId: '22222222-2222-2222-2222-222222222222',
            onHandQty: new Prisma.Decimal(30),
            updatedAt: new Date('2026-12-30T00:00:00Z'),
          },
        ],
      },
    ]);
    const prisma = {
      $transaction: jest.fn((cb: (tx: unknown) => unknown) =>
        cb({
          $queryRaw: queryRaw,
          inventoryIngredient: { findMany },
        }),
      ),
    };
    const access = {
      requireInventoryAccess: jest.fn().mockResolvedValue({
        userId: 'u-1',
        tenantId: '11111111-1111-1111-1111-111111111111',
        branchId: 'branch-1',
      }),
    };
    const locations = {
      resolveScopedLocationId: jest.fn().mockResolvedValue('22222222-2222-2222-2222-222222222222'),
    };
    const service = new InventoryIngredientsService(
      prisma as never,
      access as never,
      {} as never,
      locations as never,
    );

    const result = await service.listBalances('u-1', { negativeOnly: 'true' } as never);
    expect(result.summary.negativeCount).toBe(1);
    expect(result.data[0].isNegativeStock).toBe(true);
    expect(result.data[1].isNegativeStock).toBe(false);
    const sqlArg = queryRaw.mock.calls[0][0] as { values?: unknown[] };
    expect(sqlArg.values).toContain(true);
  });
});
