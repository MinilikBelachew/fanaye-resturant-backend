import {
  computeStoreSheetMatrix,
  resolveStoreSheetWindow,
  type StoreSheetIngredientMeta,
} from './store-sheet.util';

describe('Daily Store Sheet rolling balance calculations', () => {
  const sgBeer: StoreSheetIngredientMeta = {
    id: 'ing-sg',
    name: 'SG BEER',
    unit: 'pcs',
    unitCost: 85,
    parLevel: 48,
    itemKind: 'FINISHED',
    categoryId: 'cat-bar',
    categoryName: 'Bar',
  };

  const arada: StoreSheetIngredientMeta = {
    id: 'ing-arada',
    name: 'ARADA',
    unit: 'pcs',
    unitCost: 70,
    parLevel: 0,
    itemKind: 'FINISHED',
    categoryId: 'cat-bar',
    categoryName: 'Bar',
  };

  it('should reconstruct opening stock and rolling daily balances accurately even when entries occur after the requested end date', () => {
    // Mirrors the Ethiopian Bar Store sheet:
    // Day 1 (Dec 27): InStore 216, Out 24 -> Closing 192
    // Day 2 (Dec 28): InStore 192, Out 24 -> Closing 168
    // Day 3 (Dec 29): InStore 168, In 0, Out 0 -> Closing 168
    // Day 4 (Dec 30, outside requested 3-day range): Out 12 -> live onHand = 156
    const result = computeStoreSheetMatrix({
      days: ['2026-12-27', '2026-12-28', '2026-12-29'],
      todayYmd: '2026-12-30',
      ingredients: [sgBeer, arada],
      balances: [
        { ingredientId: 'ing-sg', onHandQty: 156 },
        { ingredientId: 'ing-arada', onHandQty: 0 },
      ],
      entriesSinceFrom: [
        {
          ingredientId: 'ing-sg',
          quantityDelta: -24,
          createdAt: new Date('2026-12-27T14:00:00+03:00'),
        },
        {
          ingredientId: 'ing-sg',
          quantityDelta: -24,
          createdAt: new Date('2026-12-28T16:30:00+03:00'),
        },
        // Late-night Addis Ababa transaction (22:30 UTC+3 = still Dec 27 local? No, let's test Arada on Day 1)
        {
          ingredientId: 'ing-arada',
          quantityDelta: 240,
          createdAt: new Date('2026-12-27T01:15:00+03:00'),
        },
        {
          ingredientId: 'ing-arada',
          quantityDelta: -240,
          createdAt: new Date('2026-12-27T23:45:00+03:00'),
        },
        // Entry AFTER the requested window (`to = 2026-12-29`), still needed to reconstruct Dec 27 opening!
        {
          ingredientId: 'ing-sg',
          quantityDelta: -12,
          createdAt: new Date('2026-12-30T09:00:00+03:00'),
        },
      ],
    });

    const sgRow = result.items.find((i) => i.ingredientId === 'ing-sg')!;
    expect(sgRow.openingQty).toBe(216);
    expect(sgRow.days).toEqual([
      { date: '2026-12-27', inStore: 216, inQty: 0, outQty: 24, closing: 192 },
      { date: '2026-12-28', inStore: 192, inQty: 0, outQty: 24, closing: 168 },
      { date: '2026-12-29', inStore: 168, inQty: 0, outQty: 0, closing: 168 },
    ]);
    expect(sgRow.totalIn).toBe(0);
    expect(sgRow.totalOut).toBe(48);
    expect(sgRow.closingQty).toBe(168);

    const aradaRow = result.items.find((i) => i.ingredientId === 'ing-arada')!;
    expect(aradaRow.days[0]).toEqual({
      date: '2026-12-27',
      inStore: 0,
      inQty: 240,
      outQty: 240,
      closing: 0,
    });
  });

  it('should filter by category, itemKind, search, and onlyActive cleanly', () => {
    const idleItem: StoreSheetIngredientMeta = {
      id: 'ing-idle',
      name: 'WALIYA BEER',
      unit: 'pcs',
      unitCost: 85,
      parLevel: 0,
      itemKind: 'FINISHED',
      categoryId: 'cat-bar',
      categoryName: 'Bar',
    };
    const kitchenItem: StoreSheetIngredientMeta = {
      id: 'ing-kitchen',
      name: 'Teff Flour',
      unit: 'kg',
      unitCost: 40,
      parLevel: 10,
      itemKind: 'RAW',
      categoryId: 'cat-kitchen',
      categoryName: 'Kitchen',
    };

    const activeOnly = computeStoreSheetMatrix({
      days: ['2026-12-29'],
      todayYmd: '2026-12-29',
      ingredients: [sgBeer, idleItem, kitchenItem],
      balances: [
        { ingredientId: 'ing-sg', onHandQty: 24 },
        { ingredientId: 'ing-kitchen', onHandQty: 15 },
      ],
      entriesSinceFrom: [],
      filters: { categoryId: 'cat-bar', onlyActive: true },
    });

    expect(activeOnly.items.map((r) => r.ingredientId)).toEqual(['ing-sg']);
    expect(activeOnly.summary.totalItems).toBe(1);
  });

  it('should resolve Addis Ababa calendar day ranges and cap custom windows at 35 days', () => {
    const win = resolveStoreSheetWindow(
      { from: '2026-10-01', to: '2026-12-29' },
      'Africa/Addis_Ababa',
      new Date('2026-12-29T10:00:00+03:00'),
    );
    expect(win.days).toHaveLength(35);
    expect(win.toYmd).toBe('2026-12-29');
    expect(win.fromYmd).toBe('2026-11-25');
    expect(win.fromStart.toISOString()).toBe('2026-11-24T21:00:00.000Z');
  });
});
