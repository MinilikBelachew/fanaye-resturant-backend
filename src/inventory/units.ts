import { createHash } from 'crypto';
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
  /** Fixed pack sizes → pcs (named by count so 20 vs 24 crates never collide). */
  pack6: { family: 'count', toBase: 6 },
  pack12: { family: 'count', toBase: 12 },
  crate12: { family: 'count', toBase: 12 },
  crate20: { family: 'count', toBase: 20 },
  crate24: { family: 'count', toBase: 24 },
};

/** Global catalog rows for sized pack/crate units (tenantId null). */
export const SIZED_PACK_INVENTORY_UNITS: Array<{
  code: string;
  name: string;
  category: string;
  sortOrder: number;
}> = [
  { code: 'pack6', name: 'Pack 6', category: 'pack', sortOrder: 140 },
  { code: 'pack12', name: 'Pack 12', category: 'pack', sortOrder: 141 },
  { code: 'crate12', name: 'Crate 12', category: 'pack', sortOrder: 142 },
  { code: 'crate20', name: 'Crate 20', category: 'pack', sortOrder: 143 },
  { code: 'crate24', name: 'Crate 24', category: 'pack', sortOrder: 144 },
];

function deterministicUnitId(code: string): string {
  const h = createHash('md5').update(`inventory-unit:${code}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Ensures sized pack/crate global units exist so existing DBs get them without a full reseed.
 * Looks up by code (tenantId null) to avoid duplicate globals with different ids.
 */
export async function ensureSizedPackUnits(db: {
  inventoryUnit: {
    findFirst(
      args: Prisma.InventoryUnitFindFirstArgs,
    ): Promise<{ id: string } | null>;
    create(args: Prisma.InventoryUnitCreateArgs): Promise<unknown>;
    update(args: Prisma.InventoryUnitUpdateArgs): Promise<unknown>;
  };
}): Promise<void> {
  for (const unit of SIZED_PACK_INVENTORY_UNITS) {
    const existing = await db.inventoryUnit.findFirst({
      where: { code: unit.code, tenantId: null },
      select: { id: true },
    });
    if (existing) {
      await db.inventoryUnit.update({
        where: { id: existing.id },
        data: {
          name: unit.name,
          category: unit.category,
          sortOrder: unit.sortOrder,
          status: 'ACTIVE',
        },
      });
      continue;
    }
    await db.inventoryUnit.create({
      data: {
        id: deterministicUnitId(unit.code),
        tenantId: null,
        code: unit.code,
        name: unit.name,
        category: unit.category,
        sortOrder: unit.sortOrder,
        status: 'ACTIVE',
      },
    });
  }
}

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
 * Synchronously converts qty from fromUnit into baseUnit using preloaded pairs.
 * Returns null when units have no built-in or custom conversion path.
 */
export function convertQtyUsingPairs(
  qty: number,
  fromUnit: string | null | undefined,
  baseUnit: string,
  pairs: UnitConversionPairRow[],
): number | null {
  if (fromUnit == null || fromUnit === '') return qty;
  if (fromUnit === baseUnit) return qty;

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

  return null;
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

  const converted = convertQtyUsingPairs(qty, fromUnit, baseUnit, pairs);
  if (converted != null) return converted;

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
