import { Prisma } from '@prisma/client';

export const TENANT_PROFILE_KEY = 'TENANT_PROFILE';

export type TenantProfileJson = {
  city?: string;
  area?: string;
  address?: string;
  hours?: string;
  concept?: string;
  contactPhone?: string;
  contactEmail?: string;
};

export function asProfileJson(value: unknown): TenantProfileJson {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as TenantProfileJson;
}

export function readProfile(
  entitlements?: Array<{ entitlementKey: string; valueJson: unknown }> | null,
): TenantProfileJson {
  const row = entitlements?.find(
    (e) => e.entitlementKey === TENANT_PROFILE_KEY,
  );
  return asProfileJson(row?.valueJson);
}

export async function upsertTenantProfile(
  tx: Prisma.TransactionClient,
  tenantId: string,
  actorUserId: string,
  patch: TenantProfileJson,
): Promise<void> {
    const cleaned: TenantProfileJson = {};
    for (const [key, value] of Object.entries(patch)) {
      if (typeof value === 'string' && value.trim()) {
        cleaned[key as keyof TenantProfileJson] = value.trim();
      }
    }
    if (Object.keys(cleaned).length === 0) return;

    const existing = await tx.tenantEntitlement.findFirst({
      where: {
        tenantId,
        entitlementKey: TENANT_PROFILE_KEY,
        effectiveTo: null,
      },
    });

    if (existing) {
      await tx.tenantEntitlement.update({
        where: { id: existing.id },
        data: {
          valueJson: {
            ...asProfileJson(existing.valueJson),
            ...cleaned,
          },
          changedByUserId: actorUserId,
        },
      });
      return;
    }

    await tx.tenantEntitlement.create({
      data: {
        tenantId,
        entitlementKey: TENANT_PROFILE_KEY,
        valueJson: cleaned,
        effectiveFrom: new Date(),
        changedByUserId: actorUserId,
      },
    });
}
