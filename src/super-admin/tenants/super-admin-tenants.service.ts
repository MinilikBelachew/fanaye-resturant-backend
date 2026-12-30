import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  CreateTenantDto,
  ListSuperAdminTenantsQueryDto,
  TenantDetailDto,
  TenantDetailResponseDto,
  TenantListResponseDto,
  TenantOptionsResponseDto,
  UpdateTenantDto,
} from '../dto/super-admin-dashboard.dto';
import {
  formatK,
} from '../shared/super-admin-format';
import {
  readProfile,
  TENANT_PROFILE_KEY,
  upsertTenantProfile,
} from '../shared/super-admin-profile';
import {
  ensureManagerRole,
  ensureOwnerRole,
  pickManagerMembership,
  pickOwnerMembership,
  upsertUserPassword,
  upsertUserPasswordHash,
} from '../shared/super-admin-credentials';
import {
  assertUniqueActiveTenantNames,
  resolveSyncedLegalName,
} from '../../identity/tenant-name.util';
import bcrypt from 'bcryptjs';
import { provisionDefaultMaterials } from '../../outside-orders/materials-catalog.constant';

@Injectable()
export class SuperAdminTenantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async getTenants(
    userId: string,
    query: ListSuperAdminTenantsQueryDto = {},
  ): Promise<TenantListResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const today = new Date(new Date().setUTCHours(0, 0, 0, 0));
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const search = query.search?.trim();
    const where: Prisma.TenantWhereInput = search
      ? {
          OR: [
            { displayName: { contains: search, mode: 'insensitive' } },
            { legalName: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {};

    let tenants: any[] = [];
    let todayBills: any[] = [];
    let total = 0;

    try {
      const [pageTenants, tenantTotal] = await Promise.all([
        this.prisma.tenant.findMany({
          where,
          include: {
            branches: {
              include: {
                diningTables: true,
                staffAssignments: true,
              },
            },
            subscriptions: {
              where: { subscriptionStatus: 'ACTIVE' },
              include: { plan: true },
            },
            staffMemberships: {
              include: {
                user: true,
                roleAssignments: {
                  where: { status: 'ACTIVE' },
                  include: { role: true },
                },
              },
            },
            diningTables: true,
            settings: true,
            entitlements: {
              where: {
                entitlementKey: TENANT_PROFILE_KEY,
                effectiveTo: null,
              },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        this.prisma.tenant.count({ where }),
      ]);
      tenants = pageTenants;
      total = tenantTotal;
      const tenantIds = tenants.map((t) => t.id);
      todayBills = tenantIds.length
        ? await this.prisma.bill.findMany({
            where: { businessDate: today, tenantId: { in: tenantIds } },
          })
        : [];
    } catch (e) {
      console.warn('SuperAdmin getTenants query error:', e);
    }

    const tenantGmvMap = new Map<string, number>();
    for (const b of todayBills) {
      const current = tenantGmvMap.get(b.tenantId) || 0;
      tenantGmvMap.set(b.tenantId, current + Number(b.totalAmount));
    }

    const result: TenantDetailDto[] = tenants.map((t) => {
      const gmv = tenantGmvMap.get(t.id) || 0;
      const primaryBranch = t.branches?.[0];
      const planName = t.subscriptions?.[0]?.plan?.name || '—';
      const managerMembership = pickManagerMembership(
        t.staffMemberships || [],
      );
      const managerName =
        managerMembership?.employeeDisplayName ||
        managerMembership?.user?.displayName ||
        '—';
      const managerEmail = managerMembership?.user?.email || '';
      const managerPhone = managerMembership?.user?.phone || '';

      const ownerMembership = pickOwnerMembership(
        t.staffMemberships || [],
      );
      const ownerName =
        ownerMembership?.employeeDisplayName ||
        ownerMembership?.user?.displayName ||
        '';
      const ownerEmail = ownerMembership?.user?.email || '';
      const ownerPhone = ownerMembership?.user?.phone || '';

      const branchesList = (t.branches || []).map((b: any) => ({
        id: b.id,
        name: b.name,
        displayCode: b.displayCode || 'MAIN',
        status: b.status,
        timezone: b.timezone,
        tablesCount: b.diningTables?.length || 0,
        staffCount: b.staffAssignments?.length || 0,
      }));

      const profile = readProfile(t.entitlements);
      const slug = (t.displayName || t.legalName || 'tenant')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

      return {
        id: t.id,
        name: t.displayName || t.legalName || 'Restaurant',
        legalName: t.legalName ?? undefined,
        slug,
        plan: planName,
        city: profile.city || '—',
        area: profile.area || '—',
        address: profile.address || primaryBranch?.name || '—',
        phone: profile.contactPhone || managerPhone || '—',
        email: profile.contactEmail || managerEmail || '—',
        manager: managerName,
        managerEmail: managerEmail || undefined,
        managerPhone: managerPhone || undefined,
        owner: ownerName || undefined,
        ownerEmail: ownerEmail || undefined,
        ownerPhone: ownerPhone || undefined,
        hours: profile.hours || '—',
        concept: profile.concept || '—',
        branches: t.branches?.length || 0,
        tableCount: t.diningTables?.length || 0,
        staffCount: t.staffMemberships?.length || 0,
        gmvToday: gmv,
        gmvTodayFormatted: formatK(gmv),
        status: t.status,
        active: t.status === 'ACTIVE',
        provisionedAt: t.createdAt
          ? t.createdAt.toLocaleDateString('en-GB', {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
          })
          : '—',
        branchesList,
        enabledPaymentBankKeys: t.settings?.enabledPaymentBankKeys ?? [
          'cbe',
          'telebirr',
          'dashen',
          'awash',
          'boa',
          'cbebirr',
          'other',
        ],
      };
    });

    return {
      data: result,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit) || 1),
      },
    };
  }

  async getTenantOptions(userId: string): Promise<TenantOptionsResponseDto> {
    await this.access.verifySuperAdminAccess(userId);
    const tenants = await this.prisma.tenant.findMany({
      select: {
        id: true,
        displayName: true,
        legalName: true,
        status: true,
        branches: {
          select: { id: true, name: true, displayCode: true },
          orderBy: { name: 'asc' },
        },
        entitlements: {
          where: {
            entitlementKey: TENANT_PROFILE_KEY,
            effectiveTo: null,
          },
          take: 1,
          select: { entitlementKey: true, valueJson: true },
        },
      },
      orderBy: { displayName: 'asc' },
    });

    return {
      data: tenants.map((t) => {
        const profile = readProfile(t.entitlements);
        return {
          id: t.id,
          name: t.displayName || t.legalName || 'Restaurant',
          city: profile.city || undefined,
          status: t.status,
          branchesList: t.branches.map((b) => ({
            id: b.id,
            name: b.name,
            displayCode: b.displayCode || 'MAIN',
          })),
        };
      }),
    };
  }

  async getTenantById(
    userId: string,
    tenantId: string,
  ): Promise<TenantDetailResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const tenantInclude = {
      branches: {
        include: {
          diningTables: true,
          staffAssignments: true,
        },
      },
      subscriptions: {
        where: { subscriptionStatus: 'ACTIVE' },
        include: { plan: true },
      },
      staffMemberships: {
        include: {
          user: true,
          roleAssignments: {
            where: { status: 'ACTIVE' },
            include: { role: true },
          },
        },
      },
      diningTables: true,
      settings: true,
      entitlements: {
        where: {
          entitlementKey: TENANT_PROFILE_KEY,
          effectiveTo: null,
        },
      },
    } as const;

    let dbTenant: any = null;
    try {
      dbTenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        include: tenantInclude,
      });
    } catch {
      dbTenant = null;
    }

    if (!dbTenant) {
      const candidates = await this.prisma.tenant.findMany({
        select: { id: true, displayName: true, legalName: true },
      });
      const match = candidates.find((t) => {
        const name = t.displayName || t.legalName || 'Restaurant';
        const slug = (t.displayName || t.legalName || 'tenant')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '');
        return (
          slug === tenantId || name.toLowerCase() === tenantId.toLowerCase()
        );
      });
      if (match) {
        dbTenant = await this.prisma.tenant.findUnique({
          where: { id: match.id },
          include: tenantInclude,
        });
      }
    }

    if (!dbTenant) {
      throw new UnauthorizedException(`Tenant ${tenantId} not found`);
    }

    const profile = readProfile(dbTenant.entitlements);
      const planName = dbTenant.subscriptions[0]?.plan?.name || '—';
      const managerMembership = pickManagerMembership(
        dbTenant.staffMemberships,
      );
      const today = new Date(new Date().setUTCHours(0, 0, 0, 0));
      const todayBills = await this.prisma.bill.findMany({
        where: { tenantId: dbTenant.id, businessDate: today },
        select: { totalAmount: true },
      });
      const gmv = todayBills.reduce((s, b) => s + Number(b.totalAmount), 0);
      const slug = (dbTenant.displayName || dbTenant.legalName || 'tenant')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      const managerEmail = managerMembership?.user?.email || '';
      const managerPhone = managerMembership?.user?.phone || '';
      const ownerMembership = pickOwnerMembership(
        dbTenant.staffMemberships || [],
      );
      const ownerName =
        ownerMembership?.employeeDisplayName ||
        ownerMembership?.user?.displayName ||
        '';
      const ownerEmail = ownerMembership?.user?.email || '';
      const ownerPhone = ownerMembership?.user?.phone || '';
      const detail: TenantDetailDto = {
        id: dbTenant.id,
        name: dbTenant.displayName || dbTenant.legalName || 'Restaurant',
        legalName: dbTenant.legalName ?? undefined,
        slug,
        plan: planName,
        city: profile.city || '—',
        area: profile.area || '—',
        address: profile.address || '—',
        phone: profile.contactPhone || managerPhone || '—',
        email: profile.contactEmail || managerEmail || '—',
        manager:
          managerMembership?.employeeDisplayName ||
          managerMembership?.user?.displayName ||
          '—',
        managerEmail: managerEmail || undefined,
        managerPhone: managerPhone || undefined,
        owner: ownerName || undefined,
        ownerEmail: ownerEmail || undefined,
        ownerPhone: ownerPhone || undefined,
        hours: profile.hours || '—',
        concept: profile.concept || '—',
        branches: dbTenant.branches.length,
        tableCount: dbTenant.diningTables.length,
        staffCount: dbTenant.staffMemberships.length,
        gmvToday: gmv,
        gmvTodayFormatted: formatK(gmv),
        status: dbTenant.status,
        active: dbTenant.status === 'ACTIVE',
        provisionedAt: dbTenant.createdAt.toLocaleDateString('en-GB', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        }),
        branchesList: dbTenant.branches.map((b) => ({
          id: b.id,
          name: b.name,
          displayCode: b.displayCode || 'MAIN',
          status: b.status,
          timezone: b.timezone,
          tablesCount: b.diningTables.length,
          staffCount: b.staffAssignments.length,
        })),
        enabledPaymentBankKeys: dbTenant.settings?.enabledPaymentBankKeys ?? [
          'cbe',
          'telebirr',
          'dashen',
          'awash',
          'boa',
          'cbebirr',
          'other',
        ],
      };

    return { data: detail };
  }

  async createTenant(
    userId: string,
    dto: CreateTenantDto,
  ): Promise<TenantDetailResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const displayName = (dto.name || '').trim();
    if (!displayName) {
      throw new BadRequestException('Restaurant brand name is required.');
    }

    const legalName = (dto.legalName || displayName).trim();
    await assertUniqueActiveTenantNames(this.prisma, {
      displayName,
      legalName,
    });

    const planCode = (dto.planCode || '').trim().toUpperCase();
    if (!planCode) {
      throw new BadRequestException('Select a subscription plan.');
    }
    const plan = await this.prisma.subscriptionPlan.findFirst({
      where: { code: planCode, status: 'ACTIVE' },
    });
    if (!plan) {
      throw new BadRequestException(`Unknown or inactive plan "${planCode}".`);
    }

    const ownerPasswordHash = dto.ownerPassword?.trim()
      ? await bcrypt.hash(dto.ownerPassword.trim().slice(0, 72), 10)
      : null;
    const managerPasswordHash = dto.managerPassword?.trim()
      ? await bcrypt.hash(dto.managerPassword.trim().slice(0, 72), 10)
      : null;

    let createdTenant: { id: string };
    try {
      createdTenant = await this.prisma.$transaction(
        async (tx) => {
          // 1. Create Tenant
          const tenant = await tx.tenant.create({
            data: {
              displayName,
              legalName: (dto.legalName || displayName).trim(),
              status: 'ACTIVE',
              defaultTimezone: 'Africa/Addis_Ababa',
              currencyCode: 'ETB',
              activatedAt: new Date(),
              settings: {
                create: {
                  calendarPreference: 'ETHIOPIAN',
                  defaultShiftGraceMinutes: 15,
                  waiterMayClosePaidTable: true,
                  cashierMayCollectCustomerPayment: false,
                  enabledPaymentBankKeys:
                    dto.enabledPaymentBankKeys?.length
                      ? dto.enabledPaymentBankKeys.map((k) =>
                          k.trim().toLowerCase(),
                        )
                      : [
                          'cbe',
                          'telebirr',
                          'dashen',
                          'awash',
                          'boa',
                          'cbebirr',
                          'other',
                        ],
                },
              },
            },
          });

          // 2. Create primary Branch
          const branchCode = (
            dto.branchCode || displayName.slice(0, 3).toUpperCase() + '-1'
          ).slice(0, 40);
          const branch = await tx.branch.create({
            data: {
              tenantId: tenant.id,
              name: (dto.branchName || `${displayName} Main Branch`).trim(),
              displayCode: branchCode,
              timezone: 'Africa/Addis_Ababa',
              serviceMode:
                dto.serviceMode === 'BAKERY' ? 'BAKERY' : 'RESTAURANT',
              status: 'ACTIVE',
              businessDayCutoff: new Date('1970-01-01T04:00:00Z'),
              settings: {
                create: {
                  tenant: { connect: { id: tenant.id } },
                  shiftEndWarningMinutes: 15,
                },
              },
            },
          });

          // 3. Create Subscription
          await tx.tenantSubscription.create({
            data: {
              tenantId: tenant.id,
              planId: plan.id,
              subscriptionStatus: 'ACTIVE',
              effectiveFrom: new Date(),
            },
          });

          const isBakery = dto.serviceMode === 'BAKERY';

          // 4. Create Preparation Stations (presets + custom), or Counter for bakery
          let createdStationCount = 1;
          if (isBakery) {
            await tx.preparationStation.create({
              data: {
                tenantId: tenant.id,
                branchId: branch.id,
                name: 'Counter',
                code: 'COUNTER',
                status: 'ACTIVE',
                sortOrder: 0,
              },
            });
          } else {
            const presetStations = [
              { name: 'Kitchen Station', code: 'KITCHEN', sortOrder: 0 },
              { name: 'Barista Station', code: 'BARISTA', sortOrder: 1 },
              { name: 'Cakes & Pastry', code: 'CAKES', sortOrder: 2 },
              { name: 'Soft Drinks & Bar', code: 'SOFT_DRINKS', sortOrder: 3 },
            ];
            const nameByCode = new Map(
              presetStations.map((st) => [st.code, st.name]),
            );
            for (const custom of dto.customStations ?? []) {
              const code = custom.code.trim().toUpperCase();
              if (code) nameByCode.set(code, custom.name.trim() || code);
            }
            const selectedCodes = (
              dto.activeStations?.length
                ? dto.activeStations
                : presetStations.map((s) => s.code)
            )
              .map((code) => code.trim().toUpperCase())
              .filter(Boolean);
            const uniqueCodes = [...new Set(selectedCodes)];
            createdStationCount = uniqueCodes.length;

            await tx.preparationStation.createMany({
              data: uniqueCodes.map((code, index) => {
                const name = nameByCode.get(code) || code.replace(/_/g, ' ');
                return {
                  tenantId: tenant.id,
                  branchId: branch.id,
                  name: name.slice(0, 120),
                  code: code.slice(0, 60),
                  status: 'ACTIVE',
                  sortOrder: index,
                };
              }),
            });
          }

          // 5. Create default Table Location & Dining Tables
          const location = await tx.tableLocation.create({
            data: {
              tenantId: tenant.id,
              branchId: branch.id,
              name: isBakery ? 'Counter' : 'Main Dining Floor',
              code: isBakery ? 'COUNTER' : 'MAIN_FLOOR',
              status: 'ACTIVE',
              sortOrder: 0,
            },
          });

          const tableCount = isBakery
            ? 1
            : Math.min(Math.max(dto.tableCount || 16, 1), 60);
          await tx.diningTable.createMany({
            data: Array.from({ length: tableCount }, (_, idx) => {
              const i = idx + 1;
              return {
                tenantId: tenant.id,
                branchId: branch.id,
                locationId: location.id,
                displayName: isBakery ? 'Counter' : `Table ${i}`,
                displayNumber: isBakery ? 'C' : String(i),
                status: 'AVAILABLE',
                sortOrder: i,
              };
            }),
          });

          // 6. Create Owner AppUser & Staff Membership if ownerName is provided
          let ownerUserId: string | null = null;
          let ownerMembershipId: string | null = null;

          if (dto.ownerName?.trim()) {
            const ownerEmail = dto.ownerEmail?.trim() || undefined;
            const ownerPhone = dto.ownerPhone?.trim() || undefined;

            const ownerByEmail = ownerEmail
              ? await tx.appUser.findFirst({ where: { email: ownerEmail } })
              : null;
            const ownerByPhone = ownerPhone
              ? await tx.appUser.findFirst({ where: { phone: ownerPhone } })
              : null;

            if (
              ownerByEmail &&
              ownerByPhone &&
              ownerByEmail.id !== ownerByPhone.id
            ) {
              throw new ConflictException(
                'Owner email and phone belong to two different existing accounts.',
              );
            }

            let ownerUser = ownerByEmail || ownerByPhone;

            if (!ownerUser) {
              ownerUser = await tx.appUser.create({
                data: {
                  displayName: dto.ownerName.trim(),
                  email: ownerEmail || null,
                  phone: ownerPhone || null,
                  accountStatus: 'ACTIVE',
                  preferredBranchId: branch.id,
                },
              });
            } else {
              ownerUser = await tx.appUser.update({
                where: { id: ownerUser.id },
                data: {
                  displayName: dto.ownerName.trim(),
                  accountStatus: 'ACTIVE',
                  ...(ownerEmail ? { email: ownerEmail } : {}),
                  ...(ownerPhone ? { phone: ownerPhone } : {}),
                  preferredBranchId: ownerUser.preferredBranchId ?? branch.id,
                },
              });
            }

            if (ownerPasswordHash) {
              await upsertUserPasswordHash(
                tx,
                ownerUser.id,
                ownerPasswordHash,
              );
            }

            const ownerMembership = await tx.tenantStaffMembership.create({
              data: {
                tenantId: tenant.id,
                userId: ownerUser.id,
                employeeDisplayName: dto.ownerName.trim(),
                status: 'ACTIVE',
                joinedAt: new Date(),
              },
            });

            await ensureOwnerRole(tx, tenant.id, ownerMembership.id);
            ownerUserId = ownerUser.id;
            ownerMembershipId = ownerMembership.id;
          }

          // 7. Create Manager AppUser & Staff Membership if email or managerName is provided
          if (dto.managerEmail || dto.managerName) {
            const explicitManagerEmail = dto.managerEmail?.trim() || undefined;
            const fallbackEmail = `manager.${tenant.id.slice(0, 6)}@restaurant.et`;
            const phone = dto.managerPhone?.trim() || dto.phone;

            const managerByEmail = explicitManagerEmail
              ? await tx.appUser.findFirst({
                where: { email: explicitManagerEmail },
              })
              : null;
            const managerByPhone = phone
              ? await tx.appUser.findFirst({ where: { phone } })
              : null;

            if (
              managerByEmail &&
              managerByPhone &&
              managerByEmail.id !== managerByPhone.id
            ) {
              throw new ConflictException(
                'Manager email and phone belong to two different existing accounts.',
              );
            }

            let managerUser = managerByEmail || managerByPhone;

            if (!managerUser) {
              managerUser = await tx.appUser.create({
                data: {
                  displayName: dto.managerName || 'Restaurant Manager',
                  email: explicitManagerEmail || fallbackEmail,
                  phone,
                  accountStatus: 'ACTIVE',
                },
              });
            } else {
              managerUser = await tx.appUser.update({
                where: { id: managerUser.id },
                data: {
                  displayName: dto.managerName || managerUser.displayName,
                  accountStatus: 'ACTIVE',
                  ...(explicitManagerEmail
                    ? { email: explicitManagerEmail }
                    : {}),
                  ...(phone ? { phone } : {}),
                },
              });
            }

            if (managerPasswordHash && managerUser.id !== ownerUserId) {
              await upsertUserPasswordHash(
                tx,
                managerUser.id,
                managerPasswordHash,
              );
            }

            let managerMembershipId: string;
            if (ownerUserId && ownerMembershipId && managerUser.id === ownerUserId) {
              managerMembershipId = ownerMembershipId;
            } else {
              const managerMembership = await tx.tenantStaffMembership.create({
                data: {
                  tenantId: tenant.id,
                  userId: managerUser.id,
                  employeeDisplayName: dto.managerName || 'Restaurant Manager',
                  status: 'ACTIVE',
                  joinedAt: new Date(),
                },
              });
              managerMembershipId = managerMembership.id;
            }

            await tx.branchStaffAssignment.create({
              data: {
                tenantId: tenant.id,
                branchId: branch.id,
                staffMembershipId: managerMembershipId,
                status: 'ACTIVE',
              },
            });

            await ensureManagerRole(
              tx,
              tenant.id,
              branch.id,
              managerMembershipId,
            );
          }

          await upsertTenantProfile(tx, tenant.id, userId, {
            city: dto.city,
            area: dto.area,
            address: dto.address,
            hours: dto.hours,
            concept: dto.concept,
            contactPhone: dto.phone,
            contactEmail: dto.email,
          });

          // 8. Log audit event
          await tx.auditEvent.create({
            data: {
              tenantId: tenant.id,
              branchId: branch.id,
              actorUserId: userId,
              action: 'TENANT_PROVISIONED',
              entityType: 'TENANT',
              entityId: tenant.id,
              reason: `Provisioned tenant ${displayName} with ${tableCount} tables and ${createdStationCount} stations.`,
            },
          });

          // 9. Auto-provision default returnable materials (bulk)
          await provisionDefaultMaterials(tx, tenant.id, branch.id);

          // 10. Provision single default Main Menu so Cloud and Offline never split items
          await tx.menu.create({
            data: {
              tenantId: tenant.id,
              branchId: branch.id,
              name: 'Main Menu',
              status: 'ACTIVE',
              periods: {
                create: [
                  {
                    tenantId: tenant.id,
                    name: 'All day',
                    startLocalTime: new Date('1970-01-01T07:00:00.000Z'),
                    endLocalTime: new Date('1970-01-01T23:00:00.000Z'),
                    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
                    status: 'ACTIVE',
                    sortOrder: 0,
                  },
                ],
              },
              categories: {
                create: [
                  {
                    tenantId: tenant.id,
                    name: 'Kitchen',
                    sortOrder: 0,
                    status: 'ACTIVE',
                  },
                  {
                    tenantId: tenant.id,
                    name: 'Barista',
                    sortOrder: 1,
                    status: 'ACTIVE',
                  },
                  {
                    tenantId: tenant.id,
                    name: 'Cakes',
                    sortOrder: 2,
                    status: 'ACTIVE',
                  },
                  {
                    tenantId: tenant.id,
                    name: 'Soft Drinks',
                    sortOrder: 3,
                    status: 'ACTIVE',
                  },
                ],
              },
            },
          });

          return tenant;
        },
        { timeout: 60_000, maxWait: 15_000 },
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof ForbiddenException ||
        error instanceof NotFoundException ||
        error instanceof UnauthorizedException
      ) {
        throw error;
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const target = Array.isArray(error.meta?.target)
          ? (error.meta?.target as string[]).join(', ')
          : String(error.meta?.target || 'field');
        throw new ConflictException(
          `Could not provision tenant: ${target} is already in use.`,
        );
      }
      throw error;
    }

    return this.getTenantById(userId, createdTenant.id);
  }

  async updateTenant(
    userId: string,
    tenantId: string,
    dto: UpdateTenantDto,
  ): Promise<TenantDetailResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const existing = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        branches: { orderBy: { createdAt: 'asc' } },
        subscriptions: {
          where: { subscriptionStatus: 'ACTIVE' },
          include: { plan: true },
        },
        staffMemberships: {
          include: {
            user: true,
            roleAssignments: {
              where: { status: 'ACTIVE' },
              include: { role: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!existing) {
      throw new UnauthorizedException(`Tenant ${tenantId} not found`);
    }

    const displayName = dto.name?.trim();
    if (displayName !== undefined && displayName.length < 2) {
      throw new BadRequestException('Restaurant brand name is required.');
    }

    const nextLegalName = resolveSyncedLegalName({
      oldDisplayName: existing.displayName,
      oldLegalName: existing.legalName,
      newDisplayName: displayName,
      requestedLegalName: dto.legalName,
    });

    const isChangingName =
      (displayName !== undefined &&
        displayName.toLowerCase() !==
          existing.displayName.trim().toLowerCase()) ||
      (nextLegalName !== undefined &&
        (nextLegalName ?? '').toLowerCase() !==
          (existing.legalName?.trim() || '').toLowerCase());

    if (isChangingName) {
      await assertUniqueActiveTenantNames(this.prisma, {
        displayName: displayName ?? existing.displayName,
        legalName:
          nextLegalName !== undefined ? nextLegalName : existing.legalName,
        excludeTenantId: tenantId,
      });
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        if (displayName || nextLegalName !== undefined) {
          await tx.tenant.update({
            where: { id: tenantId },
            data: {
              ...(displayName ? { displayName } : {}),
              ...(nextLegalName !== undefined
                ? { legalName: nextLegalName }
                : {}),
            },
          });
        }

        if (dto.enabledPaymentBankKeys?.length) {
          await tx.tenantSettings.upsert({
            where: { tenantId },
            create: {
              tenantId,
              enabledPaymentBankKeys: dto.enabledPaymentBankKeys.map((k) =>
                k.trim().toLowerCase(),
              ),
            },
            update: {
              enabledPaymentBankKeys: dto.enabledPaymentBankKeys.map((k) =>
                k.trim().toLowerCase(),
              ),
            },
          });
        }

        const primaryBranch = existing.branches[0];
        if (primaryBranch && (dto.branchName || dto.branchCode !== undefined)) {
          await tx.branch.update({
            where: { id: primaryBranch.id },
            data: {
              ...(dto.branchName?.trim()
                ? { name: dto.branchName.trim() }
                : {}),
              ...(dto.branchCode !== undefined
                ? { displayCode: dto.branchCode?.trim() || null }
                : {}),
            },
          });
        }

        if (dto.planCode?.trim()) {
          const planCode = dto.planCode.trim().toUpperCase();
          const plan = await tx.subscriptionPlan.findFirst({
            where: { code: planCode, status: 'ACTIVE' },
          });
          if (!plan) {
            throw new BadRequestException(
              `Unknown or inactive plan "${planCode}".`,
            );
          }
          if (plan) {
            const activeSub = existing.subscriptions[0];
            if (activeSub) {
              if (activeSub.planId !== plan.id) {
                await tx.tenantSubscription.update({
                  where: { id: activeSub.id },
                  data: {
                    // DB check allows: TRIAL | ACTIVE | PAST_DUE | SUSPENDED | CANCELLED
                    subscriptionStatus: 'CANCELLED',
                    effectiveTo: new Date(),
                  },
                });
                await tx.tenantSubscription.create({
                  data: {
                    tenantId,
                    planId: plan.id,
                    subscriptionStatus: 'ACTIVE',
                    effectiveFrom: new Date(),
                  },
                });
              }
            } else {
              await tx.tenantSubscription.create({
                data: {
                  tenantId,
                  planId: plan.id,
                  subscriptionStatus: 'ACTIVE',
                  effectiveFrom: new Date(),
                },
              });
            }
          }
        }

        await upsertTenantProfile(tx, tenantId, userId, {
          city: dto.city,
          area: dto.area,
          address: dto.address,
          hours: dto.hours,
          concept: dto.concept,
          contactPhone: dto.phone,
          contactEmail: dto.email,
        });

        if (dto.removeManager) {
          const membership = pickManagerMembership(
            existing.staffMemberships,
          );
          if (membership) {
            await tx.staffRoleAssignment.updateMany({
              where: { staffMembershipId: membership.id, status: 'ACTIVE' },
              data: { status: 'INACTIVE', revokedAt: new Date() },
            });
            await tx.branchStaffAssignment.updateMany({
              where: { staffMembershipId: membership.id, status: 'ACTIVE' },
              data: { status: 'INACTIVE', releasedAt: new Date() },
            });
            await tx.tenantStaffMembership.update({
              where: { id: membership.id },
              data: { status: 'INACTIVE', deactivatedAt: new Date() },
            });
          }
        } else {
          const wantsManagerUpdate =
            dto.managerName ||
            dto.managerEmail ||
            dto.managerPhone ||
            dto.managerPassword;

          if (wantsManagerUpdate) {
            const membership = pickManagerMembership(
              existing.staffMemberships,
            );
            const managerName =
              dto.managerName?.trim() ||
              membership?.employeeDisplayName ||
              membership?.user?.displayName ||
              'Restaurant Manager';
            const managerEmail =
              dto.managerEmail?.trim() ||
              membership?.user?.email ||
              `manager.${tenantId.slice(0, 6)}@restaurant.et`;
            const managerPhone =
              dto.managerPhone?.trim() || membership?.user?.phone || undefined;

            if (dto.managerEmail?.trim()) {
              const emailTaken = await tx.appUser.findFirst({
                where: {
                  email: dto.managerEmail.trim(),
                  NOT: membership?.userId ? { id: membership.userId } : undefined,
                },
              });
              if (emailTaken) {
                throw new ConflictException({
                  message:
                    'That manager email is already used by another account.',
                  field: 'managerEmail',
                });
              }
            }

            if (managerPhone) {
              const phoneTaken = await tx.appUser.findFirst({
                where: {
                  phone: managerPhone,
                  NOT: membership?.userId ? { id: membership.userId } : undefined,
                },
              });
              if (phoneTaken) {
                throw new ConflictException({
                  message:
                    'That manager phone is already used by another account.',
                  field: 'managerPhone',
                });
              }
            }

            if (!membership) {
              let managerUser = await tx.appUser.findFirst({
                where: { email: managerEmail },
              });
              if (!managerUser) {
                managerUser = await tx.appUser.create({
                  data: {
                    displayName: managerName,
                    email: managerEmail,
                    phone: managerPhone,
                    accountStatus: 'ACTIVE',
                  },
                });
              } else {
                managerUser = await tx.appUser.update({
                  where: { id: managerUser.id },
                  data: {
                    displayName: managerName,
                    phone: managerPhone || managerUser.phone,
                  },
                });
              }

              const createdMembership = await tx.tenantStaffMembership.create({
                data: {
                  tenantId,
                  userId: managerUser.id,
                  employeeDisplayName: managerName,
                  status: 'ACTIVE',
                  joinedAt: new Date(),
                },
              });

              if (primaryBranch) {
                await tx.branchStaffAssignment.create({
                  data: {
                    tenantId,
                    branchId: primaryBranch.id,
                    staffMembershipId: createdMembership.id,
                    status: 'ACTIVE',
                  },
                });
                await ensureManagerRole(
                  tx,
                  tenantId,
                  primaryBranch.id,
                  createdMembership.id,
                );
              }

              if (dto.managerPassword?.trim()) {
                await upsertUserPassword(
                  tx,
                  managerUser.id,
                  dto.managerPassword.trim(),
                );
              }
            } else {
              await tx.appUser.update({
                where: { id: membership.userId },
                data: {
                  displayName: managerName,
                  ...(dto.managerEmail?.trim()
                    ? { email: dto.managerEmail.trim() }
                    : {}),
                  ...(managerPhone ? { phone: managerPhone } : {}),
                },
              });

              await tx.tenantStaffMembership.update({
                where: { id: membership.id },
                data: {
                  employeeDisplayName: managerName,
                  status: 'ACTIVE',
                  deactivatedAt: null,
                },
              });

              if (primaryBranch) {
                const activeBranchAssign =
                  await tx.branchStaffAssignment.findFirst({
                    where: {
                      tenantId,
                      branchId: primaryBranch.id,
                      staffMembershipId: membership.id,
                      status: 'ACTIVE',
                    },
                  });
                if (!activeBranchAssign) {
                  await tx.branchStaffAssignment.create({
                    data: {
                      tenantId,
                      branchId: primaryBranch.id,
                      staffMembershipId: membership.id,
                      status: 'ACTIVE',
                    },
                  });
                }
                await ensureManagerRole(
                  tx,
                  tenantId,
                  primaryBranch.id,
                  membership.id,
                );
              }

              if (dto.managerPassword?.trim()) {
                await upsertUserPassword(
                  tx,
                  membership.userId,
                  dto.managerPassword.trim(),
                );
              }
            }
          }
        }

        if (dto.removeOwner) {
          const membership = pickOwnerMembership(
            existing.staffMemberships,
          );
          if (membership) {
            await tx.staffRoleAssignment.updateMany({
              where: { staffMembershipId: membership.id, status: 'ACTIVE' },
              data: { status: 'INACTIVE', revokedAt: new Date() },
            });
            await tx.tenantStaffMembership.update({
              where: { id: membership.id },
              data: { status: 'INACTIVE', deactivatedAt: new Date() },
            });
          }
        } else {
          const wantsOwnerUpdate =
            dto.ownerName ||
            dto.ownerEmail ||
            dto.ownerPhone ||
            dto.ownerPassword;

          if (wantsOwnerUpdate) {
            const membership = pickOwnerMembership(
              existing.staffMemberships,
            );
            const ownerName =
              dto.ownerName?.trim() ||
              membership?.employeeDisplayName ||
              membership?.user?.displayName ||
              'Restaurant Owner';
            const ownerEmail =
              dto.ownerEmail?.trim() ||
              membership?.user?.email ||
              `owner.${tenantId.slice(0, 6)}@restaurant.et`;
            const ownerPhone =
              dto.ownerPhone?.trim() || membership?.user?.phone || undefined;

            if (dto.ownerEmail?.trim()) {
              const emailTaken = await tx.appUser.findFirst({
                where: {
                  email: dto.ownerEmail.trim(),
                  NOT: membership?.userId ? { id: membership.userId } : undefined,
                },
              });
              if (emailTaken) {
                throw new ConflictException({
                  message:
                    'That owner email is already used by another account.',
                  field: 'ownerEmail',
                });
              }
            }

            if (ownerPhone) {
              const phoneTaken = await tx.appUser.findFirst({
                where: {
                  phone: ownerPhone,
                  NOT: membership?.userId ? { id: membership.userId } : undefined,
                },
              });
              if (phoneTaken) {
                throw new ConflictException({
                  message:
                    'That owner phone is already used by another account.',
                  field: 'ownerPhone',
                });
              }
            }

            if (!membership) {
              let ownerUser = await tx.appUser.findFirst({
                where: { email: ownerEmail },
              });
              if (!ownerUser) {
                ownerUser = await tx.appUser.create({
                  data: {
                    displayName: ownerName,
                    email: ownerEmail,
                    phone: ownerPhone,
                    accountStatus: 'ACTIVE',
                  },
                });
              } else {
                ownerUser = await tx.appUser.update({
                  where: { id: ownerUser.id },
                  data: {
                    displayName: ownerName,
                    phone: ownerPhone || ownerUser.phone,
                  },
                });
              }

              const createdMembership = await tx.tenantStaffMembership.create({
                data: {
                  tenantId,
                  userId: ownerUser.id,
                  employeeDisplayName: ownerName,
                  status: 'ACTIVE',
                  joinedAt: new Date(),
                },
              });

              await ensureOwnerRole(tx, tenantId, createdMembership.id);

              if (dto.ownerPassword?.trim()) {
                await upsertUserPassword(
                  tx,
                  ownerUser.id,
                  dto.ownerPassword.trim(),
                );
              }
            } else {
              await tx.appUser.update({
                where: { id: membership.userId },
                data: {
                  displayName: ownerName,
                  ...(dto.ownerEmail?.trim()
                    ? { email: dto.ownerEmail.trim() }
                    : {}),
                  ...(ownerPhone ? { phone: ownerPhone } : {}),
                },
              });

              await tx.tenantStaffMembership.update({
                where: { id: membership.id },
                data: {
                  employeeDisplayName: ownerName,
                  status: 'ACTIVE',
                  deactivatedAt: null,
                },
              });

              await ensureOwnerRole(tx, tenantId, membership.id);

              if (dto.ownerPassword?.trim()) {
                await upsertUserPassword(
                  tx,
                  membership.userId,
                  dto.ownerPassword.trim(),
                );
              }
            }
          }
        }

        await tx.auditEvent.create({
          data: {
            tenantId,
            branchId: existing.branches[0]?.id,
            actorUserId: userId,
            action: 'TENANT_UPDATED',
            entityType: 'TENANT',
            entityId: tenantId,
            reason: `Updated tenant ${displayName || existing.displayName}`,
          },
        });
      });
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const target = Array.isArray(error.meta?.target)
          ? (error.meta?.target as string[]).join(', ')
          : String(error.meta?.target || 'field');
        throw new ConflictException(
          `Could not update tenant: ${target} is already in use.`,
        );
      }
      throw error;
    }

    return this.getTenantById(userId, tenantId);
  }
}
