import { Prisma } from '@prisma/client';

export function money(
  val: Prisma.Decimal | number | string | null | undefined,
): string {
  if (val == null) return '0.00';
  return Number(val).toFixed(2);
}
