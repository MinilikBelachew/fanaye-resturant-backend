import { Prisma } from '@prisma/client';

/** Snapshot name stored on packaging order lines (foil, box). */
export const PACKAGING_STATION_NAME = 'Packaging';

/** Menu items waiters can sell on this branch: kitchen dishes on an online station, or packaging with no station. */
export function menuItemAvailableOnBranch(
  branchId: string,
): Prisma.MenuItemWhereInput {
  return {
    OR: [
      { requiresPreparation: false },
      {
        requiresPreparation: true,
        station: { status: 'ACTIVE', branchId },
      },
    ],
  };
}

export function menuItemMissingStation(item: {
  requiresPreparation: boolean;
  station: { status: string } | null;
}): boolean {
  if (!item.requiresPreparation) return false;
  return !item.station || item.station.status !== 'ACTIVE';
}

export function packagingOrderFields(now: Date) {
  return {
    originalPreparationStationId: null as string | null,
    currentPreparationStationId: null as string | null,
    stationNameSnapshot: PACKAGING_STATION_NAME,
    expectedPrepMinutesSnapshot: 0,
    state: 'SERVED' as const,
    queuedAt: null as Date | null,
    servedAt: now,
  };
}
