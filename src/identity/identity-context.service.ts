import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import bcrypt from 'bcryptjs';
import { CaslAbilityFactory } from '../casl/casl-ability.factory';
import { PrismaService } from '../database/prisma.service';
import {
  getLocalHardwareFingerprint,
  readLocalDesktopLicense,
  SignedDesktopLicense,
  verifyDesktopLicense,
  verifyDesktopLicenseSignature,
  writeLocalDesktopLicense,
} from '../sync/desktop-license.util';
import {
  AuthAbilityRuleDto,
  AuthContextDto,
  AuthWorkspaceDto,
} from './dto/auth-context.dto';
import {
  loadRoleAccessGrants,
  permissionsFromRoleAccessGrants,
} from '../common/role-access-grants';
import {
  MARKET_REPORTER_ROLE_CODE,
  PLATFORM_ROLE_CODE,
} from './identity.constants';
import { pinLookupHash } from '../auth/pin-lookup.util';

export interface PinTenantMatch {
  userId: string;
  email?: string;
  displayName: string;
  tenantId: string;
  tenantName: string;
  role: string;
}

@Injectable()
export class IdentityContextService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly caslAbilityFactory?: CaslAbilityFactory,
  ) {}

  async getByUserId(
    userId: string,
    options?: {
      ignorePlatformRoles?: boolean;
      membershipId?: string;
      impersonatedBy?: string;
    },
  ): Promise<AuthContextDto> {
    const user = await this.prisma.appUser.findUnique({
      where: { id: String(userId) },
      include: {
        platformRoles: { where: { status: 'ACTIVE' } },
        preferredBranch: true,
        staffMemberships: {
          where: { status: 'ACTIVE' },
          include: {
            tenant: true,
            branchAssignments: {
              where: { status: 'ACTIVE', releasedAt: null },
              include: { branch: true },
            },
            roleAssignments: {
              where: { status: 'ACTIVE', revokedAt: null },
              include: {
                role: {
                  include: {
                    permissions: {
                      where: { allowed: true },
                      include: { permission: true },
                    },
                  },
                },
              },
            },
            stationAssignments: {
              where: { status: 'ACTIVE', releasedAt: null },
              include: { station: true },
            },
            shiftSessions: {
              where: { state: 'OPEN', clockOutAt: null },
              orderBy: { clockInAt: 'desc' },
              take: 1,
            },
          },
        },
      },
    });

    if (!user || user.accountStatus !== 'ACTIVE') {
      throw new UnauthorizedException();
    }

    const isPlatformAdmin =
      !options?.ignorePlatformRoles &&
      user.platformRoles.some((role) => role.roleCode === PLATFORM_ROLE_CODE);
    const isMarketReporter =
      !options?.ignorePlatformRoles &&
      !isPlatformAdmin &&
      user.platformRoles.some(
        (role) => role.roleCode === MARKET_REPORTER_ROLE_CODE,
      );
    const membership =
      (options?.membershipId
        ? user.staffMemberships.find((m) => m.id === options.membershipId)
        : undefined) ??
      user.staffMemberships[0] ??
      null;
    const roleAssignment = membership?.roleAssignments[0] ?? null;
    const branchAssignment = membership?.branchAssignments[0] ?? null;
    const stationAssignment = membership?.stationAssignments[0] ?? null;
    const openShift = membership?.shiftSessions[0] ?? null;
    const roleCode = isPlatformAdmin
      ? PLATFORM_ROLE_CODE
      : isMarketReporter
        ? MARKET_REPORTER_ROLE_CODE
        : (roleAssignment?.role?.code ?? 'NONE');

    let hasMainWarehouse = false;
    let featureInventory = true;
    let featureCentralWarehouseOn = true;
    let featureTelegramBackup = true;
    let featureAiAdvisor = true;
    let featureOutsideOrders = true;
    if (membership?.tenantId) {
      const [mainWarehouse, profileEnt] = await Promise.all([
        this.prisma.inventoryLocation.findFirst({
          where: {
            tenantId: membership.tenantId,
            type: 'MAIN_WAREHOUSE',
            status: 'ACTIVE',
          },
          select: { id: true },
        }),
        this.prisma.tenantEntitlement.findFirst({
          where: {
            tenantId: membership.tenantId,
            entitlementKey: 'TENANT_PROFILE',
            effectiveTo: null,
          },
          select: { valueJson: true },
        }),
      ]);
      hasMainWarehouse = Boolean(mainWarehouse);
      const val = profileEnt?.valueJson;
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        featureInventory = rec.featureInventory !== false;
        featureCentralWarehouseOn = rec.featureCentralWarehouse !== false;
        featureTelegramBackup = rec.featureTelegramBackup !== false;
        featureAiAdvisor = rec.featureAiAdvisor !== false;
        featureOutsideOrders = rec.featureOutsideOrders !== false;
      }
    }
    const isCentralStoreManager =
      roleCode === 'STORE_MANAGER' &&
      hasMainWarehouse &&
      featureCentralWarehouseOn;

    let branchId = branchAssignment?.branchId ?? null;
    let branchName =
      branchAssignment?.branch?.name ?? membership?.tenant.displayName ?? null;
    let serviceMode = branchAssignment?.branch?.serviceMode ?? null;

    const preferredId = user.preferredBranchId;
    if (preferredId && membership?.tenantId) {
      const preferredOk =
        roleCode === 'OWNER_ADMIN' || isCentralStoreManager
          ? user.preferredBranch?.tenantId === membership.tenantId &&
            user.preferredBranch?.status === 'ACTIVE'
          : membership.branchAssignments.some(
              (a) => a.branchId === preferredId,
            );
      if (preferredOk && user.preferredBranch) {
        branchId = user.preferredBranch.id;
        branchName = user.preferredBranch.name;
        serviceMode = user.preferredBranch.serviceMode;
      }
    } else if (isCentralStoreManager) {
      branchName = 'Central Warehouse';
    }

    if (!branchId && membership?.tenantId) {
      const defaultBranch = await this.prisma.branch.findFirst({
        where: { tenantId: membership.tenantId, status: 'ACTIVE' },
        orderBy: { createdAt: 'asc' },
      });
      if (defaultBranch) {
        branchId = defaultBranch.id;
        branchName = defaultBranch.name;
        serviceMode = defaultBranch.serviceMode;
      }
    }

    const workspaces: AuthWorkspaceDto[] = [];
    if (isPlatformAdmin) {
      workspaces.push({
        workspace: PLATFORM_ROLE_CODE,
        roleCode: PLATFORM_ROLE_CODE,
        tenantId: null,
        branchId: null,
        staffMembershipId: null,
      });
    } else if (isMarketReporter) {
      workspaces.push({
        workspace: MARKET_REPORTER_ROLE_CODE,
        roleCode: MARKET_REPORTER_ROLE_CODE,
        tenantId: null,
        branchId: null,
        staffMembershipId: null,
      });
    }
    for (const entry of user.staffMemberships) {
      const code = entry.roleAssignments[0]?.role?.code ?? 'NONE';
      let entryBranchId = entry.branchAssignments[0]?.branchId ?? null;
      if (!entryBranchId && entry.tenantId) {
        const defaultBranch = await this.prisma.branch.findFirst({
          where: { tenantId: entry.tenantId, status: 'ACTIVE' },
          orderBy: { createdAt: 'asc' },
        });
        if (defaultBranch) {
          entryBranchId = defaultBranch.id;
        }
      }
      workspaces.push({
        workspace: code,
        roleCode: code,
        tenantId: entry.tenantId,
        branchId: entryBranchId,
        staffMembershipId: entry.id,
      });
    }

    let permissions =
      roleAssignment?.role?.permissions?.map((item) => item.permission?.code)?.filter(Boolean) ??
      [];

    if (isMarketReporter) {
      const platformPerms = await this.prisma.platformRolePermission.findMany({
        where: { roleCode: MARKET_REPORTER_ROLE_CODE, enabled: true },
        select: { permissionCode: true },
      });
      permissions = platformPerms.map((p) => p.permissionCode);
    }

    let roomsEnabled = false;
    let waiterCanGenerateBill = false;
    let waiterDetailHistoryEnabled = true;
    let customerCreditEnabled = false;
    let dispatcherCanGenerateBill = false;
    let waiterFloorMode: 'SHIFT' | 'ROSTER' = 'SHIFT';
    let businessDayCutoffHour = 0;
    let stationInventoryEnabled = false;
    if (branchId) {
      const [roomCount, branchSettings, roleAccess] = await Promise.all([
        this.prisma.hotelRoom.count({
          where: {
            branchId,
            archivedAt: null,
          },
        }),
        this.prisma.branchSettings.findUnique({
          where: { branchId },
          select: {
            waiterCanGenerateBill: true,
            dispatcherCanGenerateBill: true,
            customerCreditEnabled: true,
            waiterFloorMode: true,
            businessDayCutoffHour: true,
            stationInventoryEnabled: true,
          },
        }),
        membership?.tenantId &&
        (roleCode === 'SUPERVISOR' ||
          roleCode === 'CASHIER' ||
          roleCode === 'FNB_MANAGER' ||
          roleCode === 'STORE_MANAGER')
          ? loadRoleAccessGrants(
              this.prisma,
              membership.tenantId,
              branchId,
            )
          : Promise.resolve(null),
      ]);
      roomsEnabled = roomCount > 0;
      waiterCanGenerateBill = Boolean(branchSettings?.waiterCanGenerateBill);
      customerCreditEnabled = Boolean(branchSettings?.customerCreditEnabled);
      dispatcherCanGenerateBill = Boolean(
        branchSettings?.dispatcherCanGenerateBill,
      );
      if (membership?.tenantId) {
        const historyEnt = await this.prisma.tenantEntitlement.findFirst({
          where: {
            tenantId: membership.tenantId,
            entitlementKey: 'WAITER_DETAIL_HISTORY_BY_BRANCH',
          },
          orderBy: { createdAt: 'desc' },
        });
        const historyMap =
          (historyEnt?.valueJson as Record<string, boolean> | null) ?? {};
        if (branchId in historyMap) {
          waiterDetailHistoryEnabled = Boolean(historyMap[branchId]);
        }
      }
      waiterFloorMode =
        branchSettings?.waiterFloorMode === 'ROSTER' ? 'ROSTER' : 'SHIFT';
      businessDayCutoffHour = Math.max(
        0,
        Math.min(23, branchSettings?.businessDayCutoffHour ?? 0),
      );
      stationInventoryEnabled = Boolean(
        branchSettings?.stationInventoryEnabled,
      );
      if (roleAccess) {
        const granted = permissionsFromRoleAccessGrants(roleCode, roleAccess);
        if (granted.length) {
          permissions = [...new Set([...permissions, ...granted])];
        }
      }
    }

    const baseContext: AuthContextDto = {
      userId: user.id,
      displayName: membership?.employeeDisplayName || user.displayName,
      email: user.email,
      phone: user.phone,
      tenantId: membership?.tenantId ?? null,
      tenantName:
        membership?.tenant?.displayName ??
        membership?.tenant?.legalName ??
        null,
      impersonatedBy: options?.impersonatedBy ?? null,
      branchId,
      branchName,
      serviceMode,
      roomsEnabled,
      waiterCanGenerateBill,
      waiterDetailHistoryEnabled,
      customerCreditEnabled,
      dispatcherCanGenerateBill,
      hasMainWarehouse,
      featureInventory,
      featureCentralWarehouse: featureCentralWarehouseOn,
      featureTelegramBackup,
      featureAiAdvisor,
      featureOutsideOrders,
      stationInventoryEnabled,
      staffMembershipId: membership?.id ?? null,
      roleCode,
      stationId: stationAssignment?.stationId ?? null,
      stationCode: stationAssignment?.station?.code ?? null,
      stationName: stationAssignment?.station?.name ?? null,
      shiftSessionId: openShift?.id ?? null,
      waiterFloorMode,
      businessDayCutoffHour,
      permissions,
      workspaces,
    };

    const abilityFactory = this.caslAbilityFactory ?? new CaslAbilityFactory();
    const abilityRules: AuthAbilityRuleDto[] = abilityFactory
      .createForUser(baseContext)
      .rules.map((r) => ({
        action: r.action,
        ...(r.subject !== undefined ? { subject: r.subject } : {}),
        ...(r.inverted ? { inverted: true } : {}),
      }));

    return {
      ...baseContext,
      abilityRules,
    };
  }

  async findEmailByIdentifier(identifier: string): Promise<string | null> {
    const value = identifier.trim();
    if (value.includes('@')) {
      const user = await this.prisma.appUser.findFirst({
        where: { email: { equals: value, mode: 'insensitive' } },
        select: { email: true },
      });
      return user?.email ?? null;
    }

    const compact = value.replace(/[\s-]/g, '');
    const phones = new Set<string>([value, compact]);
    if (compact.startsWith('0') && compact.length === 10) {
      phones.add(`+251${compact.slice(1)}`);
    }
    if (compact.startsWith('251') && !compact.startsWith('+')) {
      phones.add(`+${compact}`);
    }
    if (compact.startsWith('+251')) {
      phones.add(compact);
    }

    const user = await this.prisma.appUser.findFirst({
      where: {
        phone: { in: [...phones] },
      },
      select: { email: true },
    });
    return user?.email ?? null;
  }

  private async resolveTenantId(
    tenantIdentifier?: string,
  ): Promise<string | null> {
    const trimmed = tenantIdentifier?.trim();
    if (!trimmed) return null;

    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        trimmed,
      );

    const tenant = await this.prisma.tenant.findFirst({
      where: {
        status: 'ACTIVE',
        OR: [
          ...(isUuid ? [{ id: trimmed }] : []),
          { displayName: { equals: trimmed, mode: 'insensitive' } },
          { legalName: { equals: trimmed, mode: 'insensitive' } },
          {
            sites: { some: { slug: { equals: trimmed, mode: 'insensitive' } } },
          },
        ],
      },
      select: { id: true },
    });

    return tenant?.id ?? null;
  }

  async findUserByPin(
    pin: string,
    staffId?: string,
    tenantIdentifier?: string,
  ): Promise<string | null> {
    const trimmedPin = pin.trim();
    if (!trimmedPin) return null;

    // Always scope PIN checks to a paired restaurant (or an explicit staff pick).
    if (!staffId && !tenantIdentifier?.trim()) {
      throw new BadRequestException(
        'Restaurant pairing is required before PIN login.',
      );
    }

    const tenantId = tenantIdentifier?.trim()
      ? await this.resolveTenantId(tenantIdentifier)
      : null;

    if (tenantIdentifier?.trim() && !tenantId) {
      return null;
    }

    if (staffId) {
      const user = await this.prisma.appUser.findUnique({
        where: { id: staffId },
        include: {
          credential: true,
          staffMemberships: {
            where: {
              status: 'ACTIVE',
              ...(tenantId ? { tenantId } : {}),
            },
            take: 1,
          },
        },
      });
      if (
        !user ||
        user.accountStatus !== 'ACTIVE' ||
        !user.credential?.passwordHash ||
        user.staffMemberships.length === 0
      ) {
        return null;
      }
      const isMatch = await bcrypt.compare(
        trimmedPin,
        user.credential.passwordHash,
      );
      if (isMatch && !user.credential.pinLookupHash) {
        await this.prisma.userCredential
          .update({
            where: { userId: user.id },
            data: { pinLookupHash: pinLookupHash(trimmedPin) },
          })
          .catch(() => undefined);
      }
      return isMatch ? (user.email ?? null) : null;
    }

    const lookup = pinLookupHash(trimmedPin);
    const membershipInclude = {
      where: {
        status: 'ACTIVE' as const,
        tenantId: tenantId!,
      },
      include: {
        tenant: true,
        roleAssignments: {
          where: { status: 'ACTIVE' as const },
          include: { role: true },
        },
      },
    };

    // Fast path: indexed PIN fingerprint (O(1) candidates).
    let users = await this.prisma.appUser.findMany({
      where: {
        accountStatus: 'ACTIVE',
        credential: { is: { pinLookupHash: lookup } },
        staffMemberships: {
          some: { status: 'ACTIVE', tenantId: tenantId! },
        },
      },
      include: {
        credential: true,
        staffMemberships: membershipInclude,
      },
      take: 8,
    });

    // Legacy fallback: staff without pinLookupHash yet (bounded scan).
    if (users.length === 0) {
      users = await this.prisma.appUser.findMany({
        where: {
          accountStatus: 'ACTIVE',
          credential: { is: { pinLookupHash: null } },
          staffMemberships: {
            some: { status: 'ACTIVE', tenantId: tenantId! },
          },
        },
        include: {
          credential: true,
          staffMemberships: membershipInclude,
        },
        take: 64,
      });
    }

    const matches: PinTenantMatch[] = [];

    for (const user of users) {
      const cred = user.credential;
      if (cred?.passwordHash && user.email) {
        const isMatch = await bcrypt.compare(trimmedPin, cred.passwordHash);
        if (isMatch) {
          if (!cred.pinLookupHash) {
            await this.prisma.userCredential
              .update({
                where: { userId: user.id },
                data: { pinLookupHash: lookup },
              })
              .catch(() => undefined);
          }
          const membership = user.staffMemberships[0];
          const role = membership?.roleAssignments[0]?.role.code || 'WAITER';
          matches.push({
            userId: user.id,
            email: user.email,
            displayName: membership?.employeeDisplayName || user.displayName,
            tenantId: membership?.tenantId || '',
            tenantName:
              membership?.tenant.displayName ||
              membership?.tenant.legalName ||
              'Restaurant',
            role,
          });
        }
      }
    }

    if (matches.length === 1) {
      return matches[0].email ?? null;
    }

    if (matches.length > 1) {
      // Disambiguate without leaking emails/credentials.
      throw new ConflictException({
        statusCode: 409,
        error: 'MULTIPLE_TENANTS_FOUND',
        message: 'Multiple staff match this PIN. Please select your profile.',
        matches: matches.map((m) => ({
          userId: m.userId,
          displayName: m.displayName,
          tenantId: m.tenantId,
          tenantName: m.tenantName,
          role: m.role,
        })),
      });
    }

    return null;
  }

  async verifyTenant(identifier?: string) {
    const trimmed = identifier?.trim();

    // Case 1: If no identifier provided, check if there's only 1 active restaurant on this offline server!
    if (!trimmed) {
      const activeTenants = await this.prisma.tenant.findMany({
        where: { status: 'ACTIVE' },
        take: 2,
        select: {
          id: true,
          displayName: true,
          legalName: true,
          sites: { select: { slug: true }, take: 1 },
        },
      });

      if (activeTenants.length === 1) {
        const singleTenant = activeTenants[0];
        return {
          tenant: {
            id: singleTenant.id,
            name: singleTenant.displayName || singleTenant.legalName || 'Restaurant',
            slug:
              singleTenant.sites?.[0]?.slug ||
              (singleTenant.displayName
                ? singleTenant.displayName.toLowerCase().replace(/\s+/g, '-')
                : singleTenant.id),
          },
        };
      }

      throw new NotFoundException('Please provide the restaurant name.');
    }

    // Pairing accepts the restaurant name only. Slug and id stay internal.
    const matches = await this.prisma.tenant.findMany({
      where: {
        status: 'ACTIVE',
        OR: [
          { displayName: { equals: trimmed, mode: 'insensitive' } },
          { legalName: { equals: trimmed, mode: 'insensitive' } },
        ],
      },
      select: {
        id: true,
        displayName: true,
        legalName: true,
        sites: {
          select: {
            slug: true,
          },
          take: 1,
        },
      },
      take: 10,
    });

    if (matches.length > 1) {
      // If a renamed restaurant kept a stale legalName while exactly one
      // active restaurant has displayName equal to the requested name, use it.
      const exactDisplayMatches = matches.filter(
        (m) => m.displayName?.trim().toLowerCase() === trimmed.toLowerCase(),
      );
      if (exactDisplayMatches.length === 1) {
        matches.splice(0, matches.length, exactDisplayMatches[0]);
      } else {
        throw new ConflictException(
          'More than one restaurant uses that name. Ask your administrator to make the restaurant name unique.',
        );
      }
    }

    const tenant = matches[0] ?? null;

    // Remote Cloud fallback (if cloud sync URL is configured)
    if (!tenant) {
      const cloudUrl = (process.env.CLOUD_SYNC_URL || '').replace(/\/+$/, '');
      if (cloudUrl) {
        try {
          const cloudRes = await fetch(`${cloudUrl}/backend/v1/auth/verify-tenant?identifier=${encodeURIComponent(trimmed)}`);
          if (cloudRes.ok) {
            const data: any = await cloudRes.json();
            if (data?.tenant) {
              return data;
            }
          }
        } catch {}
      }
    }

    if (!tenant) {
      throw new NotFoundException(
        'Restaurant not found. Please check the exact restaurant name provided by your administrator.',
      );
    }

    return {
      tenant: {
        id: tenant.id,
        name: tenant.displayName || tenant.legalName || 'Restaurant',
        slug:
          tenant.sites?.[0]?.slug ||
          (tenant.displayName
            ? tenant.displayName.toLowerCase().replace(/\s+/g, '-')
            : tenant.id),
      },
    };
  }

  private readEnvSyncConfig(): {
    cloudUrl: string;
    token: string;
    tenantId: string;
  } {
    let cloudUrl = (process.env.CLOUD_SYNC_URL || '').trim();
    let token = (process.env.CLOUD_SYNC_TOKEN || '').trim();
    let tenantId = (process.env.TENANT_ID || '').trim();
    if (cloudUrl && token && tenantId) {
      return { cloudUrl: cloudUrl.replace(/\/+$/, ''), token, tenantId };
    }
    try {
      const envPath = path.resolve(process.cwd(), '.env');
      if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          const idx = line.indexOf('=');
          if (idx <= 0) continue;
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k === 'CLOUD_SYNC_URL' && !cloudUrl) cloudUrl = v;
          if (k === 'CLOUD_SYNC_TOKEN' && !token) token = v;
          if (k === 'TENANT_ID' && !tenantId) tenantId = v;
        }
      }
    } catch {
      // ignore fallback read failure
    }
    return {
      cloudUrl: cloudUrl.replace(/\/+$/, ''),
      token,
      tenantId,
    };
  }

  async assertLocalDesktopLicense(expectedTenantId?: string): Promise<void> {
    if (process.env.OFFLINE_DESKTOP !== 'true') {
      return;
    }

    const existingTenant = await this.prisma.tenant.findFirst({
      select: { id: true },
    });
    if (!existingTenant && !expectedTenantId) {
      return;
    }

    const tenantId = expectedTenantId || existingTenant?.id;
    let license = readLocalDesktopLicense();
    const { hardwareHash, deviceLabel } = getLocalHardwareFingerprint();
    let check = verifyDesktopLicense(license, hardwareHash, tenantId);

    // If locally suspended or lease expired, attempt a fast online check so Allow unlocks immediately
    if (!check.valid) {
      const envCfg = this.readEnvSyncConfig();
      const targetTenant = tenantId || envCfg.tenantId;
      if (envCfg.cloudUrl && envCfg.token && targetTenant) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 2500);
          const res = await fetch(
            `${envCfg.cloudUrl}/backend/v1/sync/license-check?tenantId=${encodeURIComponent(targetTenant)}`,
            {
              method: 'GET',
              headers: {
                Authorization: `Bearer ${envCfg.token}`,
                'x-sync-token': envCfg.token,
                'x-tenant-id': targetTenant,
                'x-hardware-hash': hardwareHash,
                'x-device-label': deviceLabel,
              },
              signal: controller.signal,
            },
          );
          clearTimeout(timer);
          if (res.ok) {
            const payload = (await res.json().catch(() => null)) as {
              signedLicense?: SignedDesktopLicense | null;
            } | null;
            if (payload?.signedLicense) {
              const sigCheck = verifyDesktopLicenseSignature(
                payload.signedLicense,
                hardwareHash,
                targetTenant,
              );
              if (sigCheck.valid) {
                writeLocalDesktopLicense(payload.signedLicense);
                license = payload.signedLicense;
                check = verifyDesktopLicense(license, hardwareHash, tenantId);
              }
            }
          }
        } catch {
          // Offline or unreachable — fall back to local check result
        }
      }
    }

    if (!check.valid) {
      throw new ForbiddenException(
        check.reason ||
          'Desktop license invalid or not authorized for this computer.',
      );
    }
  }
}
