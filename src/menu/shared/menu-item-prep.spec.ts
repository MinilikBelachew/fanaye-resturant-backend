import {
  menuItemAvailableOnBranch,
  menuItemMissingStation,
  packagingOrderFields,
} from './menu-item-prep';

describe('menu-item-prep', () => {
  it('should allow packaging items to sell without an online station', () => {
    expect(menuItemAvailableOnBranch('branch-1')).toEqual({
      OR: [
        { requiresPreparation: false },
        {
          requiresPreparation: true,
          station: { status: 'ACTIVE', branchId: 'branch-1' },
        },
      ],
    });
  });

  it('should treat packaging as available even when station is missing', () => {
    expect(
      menuItemMissingStation({ requiresPreparation: false, station: null }),
    ).toBe(false);
    expect(
      menuItemMissingStation({
        requiresPreparation: true,
        station: { status: 'ACTIVE' },
      }),
    ).toBe(false);
    expect(
      menuItemMissingStation({ requiresPreparation: true, station: null }),
    ).toBe(true);
  });

  it('should mark packaging order lines served with no station ticket', () => {
    const now = new Date('2027-01-01T09:00:00.000Z');
    expect(packagingOrderFields(now)).toMatchObject({
      originalPreparationStationId: null,
      currentPreparationStationId: null,
      stationNameSnapshot: 'Packaging',
      state: 'SERVED',
      servedAt: now,
    });
  });
});
