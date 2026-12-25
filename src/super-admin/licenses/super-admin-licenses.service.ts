import {
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  DesktopLicenseStatusResponseDto,
  ListOfflineAccessQueryDto,
  OfflineAccessListResponseDto,
  OfflineAccessTenantItemDto,
  ResetDesktopLicenseResponseDto,
  SetTenantOfflineAccessDto,
} from '../dto/super-admin-dashboard.dto';
import {
  TENANT_PROFILE_KEY,
} from '../shared/super-admin-profile';
import { DESKTOP_DEVICE_LICENSE_KEY } from '../../sync/desktop-license.util';

@Injectable()
export class SuperAdminLicensesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  private formatDesktopLicenseStatus(
    rows: Array<{
      effectiveTo: Date | null;
      effectiveFrom: Date;
      valueJson: any;
    }>,
  ) {
    const active = rows.find((r) => r.effectiveTo === null);
    const val = (active?.valueJson ?? {}) as {
      hardwareHash?: string;
      deviceLabel?: string;
      activatedAt?: string;
      lastSeenAt?: string;
      suspended?: boolean;
      suspendedAt?: string;
      suspendedReason?: string;
    };

    const hash = val.hardwareHash || '';
    const hardwareHashPreview =
      hash.length > 12 ? `${hash.slice(0, 6)}...${hash.slice(-6)}` : hash;

    const bound = Boolean(active && hash);
    const suspended = Boolean(active && val.suspended);
    const accessStatus: 'ALLOWED' | 'SUSPENDED' | 'UNBOUND' = suspended
      ? 'SUSPENDED'
      : bound
        ? 'ALLOWED'
        : 'UNBOUND';

    return {
      bound,
      suspended,
      accessStatus,
      suspendedAt: val.suspendedAt || undefined,
      suspendedReason: val.suspendedReason || undefined,
      lastSeenAt: val.lastSeenAt || undefined,
      hardwareHashPreview: hardwareHashPreview || undefined,
      deviceLabel: val.deviceLabel || undefined,
      activatedAt: bound
        ? val.activatedAt || active?.effectiveFrom?.toISOString() || undefined
        : undefined,
      historyCount: rows.length,
    };
  }

  async listOfflineAccessTenants(
    userId: string,
    query: ListOfflineAccessQueryDto,
  ): Promise<OfflineAccessListResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit) || 20)));
    const search = query.search?.trim().toLowerCase() || '';
    const status = query.status ?? 'ALL';
    // Expired licenses still place a tenant in the offline scope. Only the
    // newest active license determines its current access status.
    const [result] = await this.prisma.$queryRaw<{
      ids: string[]; total: number; totalOfflineTenants: number;
      allowedCount: number; suspendedCount: number; boundDevicesCount: number;
    }[]>(Prisma.sql`
      WITH licenses AS (
        SELECT DISTINCT ON (tenant_id) tenant_id,
          CASE WHEN effective_to IS NULL THEN value_json END AS device
        FROM tenant_entitlements WHERE entitlement_key = ${DESKTOP_DEVICE_LICENSE_KEY}
        ORDER BY tenant_id, (effective_to IS NULL) DESC, created_at DESC, id DESC
      ), access AS (
        SELECT t.id, t.created_at, l.tenant_id IS NOT NULL AS offline,
          coalesce(l.device->>'hardwareHash', '') <> '' AS bound,
          CASE WHEN l.device->'suspended' = 'true'::jsonb THEN 'SUSPENDED'
               WHEN coalesce(l.device->>'hardwareHash', '') <> '' THEN 'ALLOWED'
               ELSE 'UNBOUND' END AS state,
          (${search} = '' OR strpos(lower(coalesce(nullif(t.display_name, ''), t.legal_name, 'Restaurant')), ${search}) > 0
            OR strpos(lower(l.device->>'deviceLabel'), ${search}) > 0
            OR strpos(lower(coalesce((SELECT slug FROM tenant_sites WHERE tenant_id = t.id
                 ORDER BY id LIMIT 1), left(t.id::text, 8))), ${search}) > 0
            OR strpos(lower((SELECT value_json->>'city' FROM tenant_entitlements
                 WHERE tenant_id = t.id AND entitlement_key = ${TENANT_PROFILE_KEY}
                   AND effective_to IS NULL ORDER BY created_at DESC, id DESC LIMIT 1)), ${search}) > 0
          ) AS matched
        FROM tenants t LEFT JOIN licenses l ON t.id = l.tenant_id
      ), filtered AS (
        SELECT id, created_at FROM access WHERE matched AND (offline OR ${query.scope === 'all'})
          AND (${status} = 'ALL' OR state = ${status})
      )
      SELECT count(*) FILTER (WHERE offline)::int AS "totalOfflineTenants",
        count(*) FILTER (WHERE state = 'ALLOWED')::int AS "allowedCount",
        count(*) FILTER (WHERE state = 'SUSPENDED')::int AS "suspendedCount",
        count(*) FILTER (WHERE bound)::int AS "boundDevicesCount",
        (SELECT count(*)::int FROM filtered) AS total,
        ARRAY(SELECT id FROM filtered ORDER BY created_at DESC, id DESC
          LIMIT ${limit} OFFSET ${(page - 1) * limit}) AS ids
      FROM access
    `);
    const { ids, total, ...summary } = result;
    const tenants = await this.prisma.tenant.findMany({
        where: { id: { in: ids } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          displayName: true,
          legalName: true,
          createdAt: true,
          sites: { take: 1, orderBy: { id: 'asc' }, select: { slug: true } },
          _count: { select: {
            branches: { where: { status: 'ACTIVE' } },
            entitlements: { where: { entitlementKey: DESKTOP_DEVICE_LICENSE_KEY } },
          } },
          subscriptions: {
            where: { subscriptionStatus: 'ACTIVE' },
            take: 1,
            include: { plan: { select: { name: true, code: true } } },
          },
          entitlements: {
            where: {
              entitlementKey: { in: [TENANT_PROFILE_KEY, DESKTOP_DEVICE_LICENSE_KEY] },
              effectiveTo: null,
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { entitlementKey: true, valueJson: true, effectiveFrom: true, effectiveTo: true },
          },
        },
      });

    const data: OfflineAccessTenantItemDto[] = tenants.map((t) => {
      const lic = this.formatDesktopLicenseStatus(
        t.entitlements.filter(e => e.entitlementKey === DESKTOP_DEVICE_LICENSE_KEY),
      );
      const profile = (t.entitlements.find(e => e.entitlementKey === TENANT_PROFILE_KEY)?.valueJson ?? {}) as { city?: string };
      return {
        tenantId: t.id,
        tenantName: t.displayName || t.legalName || 'Restaurant',
        slug: t.sites[0]?.slug || t.id.slice(0, 8),
        city: profile.city || undefined,
        plan:
          t.subscriptions[0]?.plan?.name ||
          t.subscriptions[0]?.plan?.code ||
          'Standard',
        branchCount: t._count.branches,
        bound: lic.bound,
        suspended: lic.suspended,
        accessStatus: lic.accessStatus,
        deviceLabel: lic.deviceLabel,
        hardwareHashPreview: lic.hardwareHashPreview,
        activatedAt: lic.activatedAt,
        lastSeenAt: lic.lastSeenAt,
        suspendedAt: lic.suspendedAt,
        suspendedReason: lic.suspendedReason,
        historyCount: t._count.entitlements,
      };
    });

    return {
      summary,
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit) || 1),
      },
    };
  }

  async setTenantOfflineAccess(
    userId: string,
    tenantId: string,
    dto: SetTenantOfflineAccessDto,
  ): Promise<DesktopLicenseStatusResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, displayName: true },
    });
    if (!tenant) {
      throw new NotFoundException(`Tenant ${tenantId} not found`);
    }

    const active = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId,
        entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
        effectiveTo: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    const nowIso = new Date().toISOString();
    const prevVal = (active?.valueJson ?? {}) as Record<string, any>;
    const nextVal = {
      ...prevVal,
      hardwareHash: prevVal.hardwareHash || '',
      deviceLabel: prevVal.deviceLabel || '',
      suspended: Boolean(dto.suspended),
      suspendedAt: dto.suspended ? nowIso : null,
      suspendedReason: dto.suspended
        ? dto.reason?.trim() ||
        'Offline POS access suspended by platform administrator.'
        : null,
    };

    if (active) {
      await this.prisma.tenantEntitlement.update({
        where: { id: active.id },
        data: {
          valueJson: nextVal,
          changedByUserId: userId,
        },
      });
    } else {
      await this.prisma.tenantEntitlement.create({
        data: {
          tenantId,
          entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
          valueJson: nextVal,
          effectiveFrom: new Date(),
          changedByUserId: userId,
        },
      });
    }

    await this.prisma.auditEvent.create({
      data: {
        tenantId,
        actorUserId: userId,
        action: dto.suspended
          ? 'OFFLINE_ACCESS_SUSPENDED'
          : 'OFFLINE_ACCESS_ALLOWED',
        entityType: 'TENANT',
        entityId: tenantId,
        reason: dto.suspended
          ? `Suspended offline POS access for ${tenant.displayName}${dto.reason?.trim() ? `: ${dto.reason.trim()}` : ''}`
          : `Allowed offline POS access for ${tenant.displayName}`,
      },
    });

    return this.getTenantDesktopLicense(userId, tenantId);
  }

  async getTenantDesktopLicense(
    userId: string,
    tenantId: string,
  ): Promise<DesktopLicenseStatusResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const rows = await this.prisma.tenantEntitlement.findMany({
      where: {
        tenantId,
        entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
      },
      orderBy: { createdAt: 'desc' },
    });

    const formatted = this.formatDesktopLicenseStatus(rows);

    return {
      data: {
        bound: formatted.bound,
        suspended: formatted.suspended,
        suspendedAt: formatted.suspendedAt,
        suspendedReason: formatted.suspendedReason,
        lastSeenAt: formatted.lastSeenAt,
        hardwareHashPreview: formatted.hardwareHashPreview,
        deviceLabel: formatted.deviceLabel,
        activatedAt: formatted.activatedAt,
        historyCount: formatted.historyCount,
      },
    };
  }

  async resetTenantDesktopLicense(
    userId: string,
    tenantId: string,
  ): Promise<ResetDesktopLicenseResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const result = await this.prisma.tenantEntitlement.updateMany({
      where: {
        tenantId,
        entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
        effectiveTo: null,
      },
      data: {
        effectiveTo: new Date(),
        changedByUserId: userId,
      },
    });

    await this.prisma.auditEvent.create({
      data: {
        tenantId,
        actorUserId: userId,
        action: 'DESKTOP_LICENSE_RESET',
        entityType: 'TENANT',
        entityId: tenantId,
        reason: `Reset desktop offline device binding (${result.count} active binding(s) revoked).`,
      },
    });

    return {
      ok: true,
      revokedCount: result.count,
    };
  }
}
