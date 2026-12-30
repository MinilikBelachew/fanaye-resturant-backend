import { ConflictException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Ensures no other ACTIVE tenant already claims either displayName or legalName
 * (case-insensitive) so terminal and waiter-app pairing never hits a 409 name collision.
 */
export async function assertUniqueActiveTenantNames(
  prisma: PrismaClient | Prisma.TransactionClient,
  opts: {
    displayName?: string | null;
    legalName?: string | null;
    excludeTenantId?: string;
  },
): Promise<void> {
  const candidates = [opts.displayName, opts.legalName]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));

  if (candidates.length === 0) return;

  const uniqueLower = [...new Set(candidates.map((value) => value.toLowerCase()))];
  const collision = await prisma.tenant.findFirst({
    where: {
      status: 'ACTIVE',
      ...(opts.excludeTenantId ? { id: { not: opts.excludeTenantId } } : {}),
      OR: uniqueLower.flatMap((name) => [
        { displayName: { equals: name, mode: 'insensitive' } },
        { legalName: { equals: name, mode: 'insensitive' } },
      ]),
    },
    select: {
      id: true,
      displayName: true,
      legalName: true,
    },
  });

  if (collision) {
    throw new ConflictException(
      `Another active restaurant ("${collision.displayName}") already uses that name. Choose a unique Brand Name and Legal Name.`,
    );
  }
}

/**
 * When a restaurant is renamed and its legalName was still identical to the old
 * displayName (the default set on creation), sync legalName to the new name so
 * the old name does not linger in tenant lookup.
 */
export function resolveSyncedLegalName(params: {
  oldDisplayName: string;
  oldLegalName?: string | null;
  newDisplayName?: string;
  requestedLegalName?: string;
}): string | null | undefined {
  const oldDisplay = params.oldDisplayName.trim();
  const oldLegal = params.oldLegalName?.trim() || '';
  const newDisplay = params.newDisplayName?.trim();
  const nameChanged =
    Boolean(newDisplay) &&
    newDisplay!.toLowerCase() !== oldDisplay.toLowerCase();

  let nextLegal: string | null | undefined =
    params.requestedLegalName !== undefined
      ? params.requestedLegalName.trim() || null
      : undefined;

  if (nameChanged && newDisplay) {
    const requestedMatchesOldBrand =
      nextLegal !== undefined &&
      nextLegal !== null &&
      nextLegal.toLowerCase() === oldDisplay.toLowerCase();
    const storedMatchedOldBrand =
      !oldLegal || oldLegal.toLowerCase() === oldDisplay.toLowerCase();

    if (
      (nextLegal === undefined && storedMatchedOldBrand) ||
      requestedMatchesOldBrand
    ) {
      nextLegal = newDisplay;
    }
  }

  return nextLegal;
}
