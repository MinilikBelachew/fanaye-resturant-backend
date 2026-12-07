import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/**
 * Unit conversion engine.
 *
 * Base units per family: kg (mass), L (volume), pcs (count).
 * Lookup order for fromUnit -> baseUnit:
 *   1. tenant custom conversion pairs (InventoryUnitConversion)
 *   2. built-in fixed factors (same family only)
 *   3. reject — cross-family conversion without a custom pair is invalid.
 */
export interface UnitFamilyEntry {
  family: 'mass' | 'volume' | 'count';
  toBase: number;
}

export const BUILT_IN_UNIT_FACTORS: Record<string, UnitFamilyEntry> = {
  kg: { family: 'mass', toBase: 1 },
  g: { family: 'mass', toBase: 0.001 },
  L: { family: 'volume', toBase: 1 },
  ml: { family: 'volume', toBase: 0.001 },
  pcs: { family: 'count', toBase: 1 },
  dozen: { family: 'count', toBase: 12 },
};

export function builtInFactor(fromUnit: string, toUnit: string): number | null {
  const a = BUILT_IN_UNIT_FACTORS[fromUnit];
  const b = BUILT_IN_UNIT_FACTORS[toUnit];
  if (!a || !b || a.family !== b.family) return null;
  return a.toBase / b.toBase;
}

export interface UnitConversionPairRow {
  fromUnit: string;
  toUnit: string;
  factor: unknown;
}

export interface UnitConversionLookupDb {
  inventoryUnitConversion: {
    findFirst(
      args: Prisma.InventoryUnitConversionFindFirstArgs,
    ): Promise<UnitConversionPairRow | null>;
    findMany(
      args: Prisma.InventoryUnitConversionFindManyArgs,
    ): Promise<UnitConversionPairRow[]>;
  };
}

/**
 * Converts qty from fromUnit into baseUnit.
 * Omitted/empty fromUnit means the value is already in baseUnit.
 */
export async function toBaseQty(
  db: UnitConversionLookupDb,
  tenantId: string,
  qty: number,
  fromUnit: string | null | undefined,
  baseUnit: string,
  contextLabel?: string,
): Promise<number> {
  if (fromUnit == null || fromUnit === '') return qty;
  if (fromUnit === baseUnit) return qty;

  const pairs = await db.inventoryUnitConversion.findMany({
    where: { tenantId, status: 'ACTIVE' },
  });

  // BFS across tenant custom pairs AND built-in same-family conversions
  const visited = new Set<string>([baseUnit]);
  const queue: Array<{ unit: string; factorToBase: number }> = [
    { unit: baseUnit, factorToBase: 1 },
  ];

  // Note: queue runs from baseUnit -> neighbors.
  // Here factorToBase stores: 1 currentUnit = factorToBase * baseUnit.
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.unit === fromUnit) {
      return qty * current.factorToBase;
    }

    // Check built-in family neighbors (e.g. pcs <-> dozen, kg <-> g)
    const builtInCurrent = BUILT_IN_UNIT_FACTORS[current.unit];
    if (builtInCurrent) {
      for (const [neighbor, entry] of Object.entries(BUILT_IN_UNIT_FACTORS)) {
        if (entry.family !== builtInCurrent.family || visited.has(neighbor)) {
          continue;
        }
        // 1 neighbor = (entry.toBase / builtInCurrent.toBase) * current.unit
        const ratio = entry.toBase / builtInCurrent.toBase;
        visited.add(neighbor);
        queue.push({ unit: neighbor, factorToBase: current.factorToBase * ratio });
      }
    }

    // Check custom conversion neighbors
    for (const pair of pairs) {
      const f = Number(pair.factor);
      if (!(f > 0)) continue;
      // pair means: 1 pair.fromUnit = f * pair.toUnit
      if (pair.toUnit === current.unit && !visited.has(pair.fromUnit)) {
        visited.add(pair.fromUnit);
        queue.push({
          unit: pair.fromUnit,
          factorToBase: current.factorToBase * f,
        });
      }
      if (pair.fromUnit === current.unit && !visited.has(pair.toUnit)) {
        visited.add(pair.toUnit);
        queue.push({
          unit: pair.toUnit,
          factorToBase: current.factorToBase / f,
        });
      }
    }
  }

  throw new BadRequestException(
    `Cannot convert ${fromUnit} to ${baseUnit}${
      contextLabel ? ` (${contextLabel})` : ''
    }. Units must be in the same family or have a custom conversion configured.`,
  );
}

/**
 * Unit codes that can be converted to baseUnit:
 * built-in same-family units plus any reachable tenant custom pairs.
 */
export async function compatibleUnitCodes(
  db: UnitConversionLookupDb,
  tenantId: string,
  baseUnit: string,
): Promise<string[]> {
  const pairs = await db.inventoryUnitConversion.findMany({
    where: { tenantId, status: 'ACTIVE' },
  });
  const codes = new Set<string>([baseUnit]);
  const queue: string[] = [baseUnit];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const base = BUILT_IN_UNIT_FACTORS[current];
    if (base) {
      for (const [code, entry] of Object.entries(BUILT_IN_UNIT_FACTORS)) {
        if (entry.family === base.family && !codes.has(code)) {
          codes.add(code);
          queue.push(code);
        }
      }
    }
    for (const pair of pairs) {
      if (!(Number(pair.factor) > 0)) continue;
      if (pair.fromUnit === current && !codes.has(pair.toUnit)) {
        codes.add(pair.toUnit);
        queue.push(pair.toUnit);
      }
      if (pair.toUnit === current && !codes.has(pair.fromUnit)) {
        codes.add(pair.fromUnit);
        queue.push(pair.fromUnit);
      }
    }
  }
  return [...codes];
}

/** Rounds a converted qty to 4 decimals (balance precision). */
export function roundQty(n: number): number {
  return Math.round(n * 10000) / 10000;
}
