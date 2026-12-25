import { Prisma } from '@prisma/client';

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

/** Appends "typed qty unit → base qty unit" to a ledger note when a conversion happened. */
export function withConversionNote(
  note: string | null | undefined,
  typedQty: number,
  typedUnit: string | null | undefined,
  baseQty: Prisma.Decimal,
  baseUnit: string,
): string | null {
  const converted =
    typedUnit != null && typedUnit !== '' && typedUnit !== baseUnit;
  if (!converted) return note?.trim() || null;
  const suffix = `${typedQty} ${typedUnit} → ${num(baseQty)} ${baseUnit}`;
  return note?.trim() ? `${note.trim()} · ${suffix}` : suffix;
}
