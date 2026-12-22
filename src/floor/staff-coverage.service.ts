
function validateStrongPassword(password: string): string | null {
  if (password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must contain at least one uppercase letter (A-Z).';
  }
  if (!/[a-z]/.test(password)) {
    return 'Password must contain at least one lowercase letter (a-z).';
  }
  if (!/[0-9]/.test(password)) {
    return 'Password must contain at least one number (0-9).';
  }
  return null;
}
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { CaslService } from '../casl/casl.service';
import { businessDayCode } from '../common/business-date';
import { loadBranchFloorSettings } from '../common/waiter-floor-access';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import { SYSTEM_ROLE_PERMISSIONS } from '../backup/system-roles.constants';
import {
  actorMayAssignTables,
  loadFloorGrants,
} from '../common/floor-grants';
import { pinLookupHash } from '../auth/pin-lookup.util';
import {
  CreateAdminStaffDto,
  CreateShiftDefinitionDto,
  ResetAdminStaffPasswordDto,
  ResetAdminStaffPinDto,
  SetWaiterTableCoverageDto,
  UpdateAdminStaffDto,
  UpdateShiftDefinitionDto,
} from './dto/staff-coverage.dto';
import {
  AdminShiftDefinitionDto,
  AdminShiftDefinitionListResponseDto,
  AdminShiftDefinitionResponseDto,
  AdminShiftFloorResponseDto,
  AdminStaffDetailResponseDto,
  AdminStaffListResponseDto,
  AdminStaffMemberDto,
  AdminStaffMemberResponseDto,
  AdminWaiterCoverageResponseDto,
} from './dto/staff-coverage-response.dto';

const ROLE_LABELS: Record<string, string> = {
  OWNER_ADMIN: 'Owner / Tenant Admin',
  MANAGER: 'Manager',
  CASHIER: 'Cashier',
  WAITER: 'Waiter',
  STATION_OPERATOR: 'Station operator',
  DISPATCHER: 'Dispatcher',
  STORE_MANAGER: 'Store manager',
  FNB_MANAGER: 'F&B Manager',
  CHEF: 'Chef',
  BUTCHER: 'Butcher',
  PURCHASER: 'Purchaser',
  SUPERVISOR: 'Supervisor',
};

const UI_ROLE_TO_CODE: Record<string, string> = {
  waiter: 'WAITER',
  manager: 'MANAGER',
  fnb_manager: 'FNB_MANAGER',
  fnbManager: 'FNB_MANAGER',
  cashier: 'CASHIER',
  owner: 'OWNER_ADMIN',
  kitchen: 'STATION_OPERATOR',
  barista: 'STATION_OPERATOR',
  cakes: 'STATION_OPERATOR',
  soft_drinks: 'STATION_OPERATOR',
  dispatcher: 'DISPATCHER',
  store_manager: 'STORE_MANAGER',
  storeManager: 'STORE_MANAGER',
  driver: 'DRIVER',
  DRIVER: 'DRIVER',
  WAITER: 'WAITER',
  MANAGER: 'MANAGER',
  CASHIER: 'CASHIER',
  OWNER_ADMIN: 'OWNER_ADMIN',
  STATION_OPERATOR: 'STATION_OPERATOR',
  DISPATCHER: 'DISPATCHER',
  STORE_MANAGER: 'STORE_MANAGER',
  FNB_MANAGER: 'FNB_MANAGER',
  receptionist: 'RECEPTIONIST',
  RECEPTIONIST: 'RECEPTIONIST',
  chef: 'CHEF',
  CHEF: 'CHEF',
  butcher: 'BUTCHER',
  BUTCHER: 'BUTCHER',
  purchaser: 'PURCHASER',
  PURCHASER: 'PURCHASER',
  supervisor: 'SUPERVISOR',
  SUPERVISOR: 'SUPERVISOR',
};

const UI_ROLE_TO_STATION_CODE: Record<string, string> = {
  kitchen: 'KITCHEN',
  barista: 'BARISTA',
  cakes: 'CAKES',
  soft_drinks: 'SOFT_DRINKS',
};

const WEEKDAY_ORDER = [
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
  'Sun',
] as const;

const DEFAULT_WORKING_DAYS = [
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
] as const;

function normalizeWorkingDays(days?: string[] | null): string[] {
  if (!days || days.length === 0) {
    return [...DEFAULT_WORKING_DAYS];
  }
  const selected = new Set(days);
  return WEEKDAY_ORDER.filter((day) => selected.has(day));
}

type DayShiftInput = { dayCode: string; shiftDefinitionId: string };

function normalizeExplicitDayShifts(
  dayShifts: DayShiftInput[],
): DayShiftInput[] {
  const byDay = new Map<string, string>();
  for (const row of dayShifts) {
    if (
      (WEEKDAY_ORDER as readonly string[]).includes(row.dayCode) &&
      row.shiftDefinitionId
    ) {
      byDay.set(row.dayCode, row.shiftDefinitionId);
    }
  }
  return WEEKDAY_ORDER.filter((day) => byDay.has(day)).map((dayCode) => ({
    dayCode,
    shiftDefinitionId: byDay.get(dayCode)!,
  }));
}

/** Legacy: one shift applied to every working day. */
function dayShiftsFromLegacy(
  workingDays?: string[] | null,
  shiftDefinitionId?: string | null,
): DayShiftInput[] {
  if (!shiftDefinitionId) return [];
  return normalizeWorkingDays(workingDays).map((dayCode) => ({
    dayCode,
    shiftDefinitionId,
  }));
}

@Injectable()
export class StaffCoverageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async listStaff(
    userId: string,
    opts?: {
      scope?: string;
      branchId?: string;
      page?: number;
      limit?: number;
      search?: string;
      roleGroup?: string;
    },
  ): Promise<AdminStaffListResponseDto> {
    const context = await this.requireCoverageActor(userId);
    const { branchIds, scopeAll } = await this.resolveStaffScope(context, opts);
    const centralStoreActive =
      scopeAll && context.tenantId
        ? await this.isCentralWarehouseActive(context.tenantId)
        : false;
    const crossBranchRoles = centralStoreActive
      ? ['OWNER_ADMIN', 'STORE_MANAGER', 'PURCHASER']
      : ['OWNER_ADMIN'];

    const membershipWhere = scopeAll
      ? {
          tenantId: context.tenantId!,
          status: 'ACTIVE' as const,
          OR: [
            {
              branchAssignments: {
                some: {
                  branchId: { in: branchIds },
                  status: 'ACTIVE',
                },
              },
            },
            {
              roleAssignments: {
                some: {
                  status: 'ACTIVE',
                  role: { code: { in: crossBranchRoles } },
                },
              },
            },
          ],
        }
      : {
          tenantId: context.tenantId!,
          status: 'ACTIVE' as const,
          branchAssignments: {
            some: {
              branchId: { in: branchIds },
              status: 'ACTIVE',
            },
          },
        };

    const search = opts?.search?.trim();
    const roleGroup = opts?.roleGroup?.trim();
    const searchWhere = search
      ? {
          OR: [
            {
              employeeDisplayName: {
                contains: search,
                mode: 'insensitive' as const,
              },
            },
            { user: { email: { contains: search, mode: 'insensitive' as const } } },
            { user: { phone: { contains: search, mode: 'insensitive' as const } } },
          ],
        }
      : {};
    const roleWhere =
      roleGroup === 'waiters'
        ? {
            roleAssignments: {
              some: { status: 'ACTIVE', role: { code: 'WAITER' } },
            },
          }
        : roleGroup === 'stations'
          ? {
              roleAssignments: {
                some: { status: 'ACTIVE', role: { code: 'STATION_OPERATOR' } },
              },
            }
          : roleGroup === 'management'
            ? {
                roleAssignments: {
                  some: {
                    status: 'ACTIVE',
                    role: {
                      code: {
                        in: [
                          'OWNER_ADMIN',
                          'MANAGER',
                          'SUPERVISOR',
                          'FNB_MANAGER',
                          'CASHIER',
                          'STORE_MANAGER',
                        ],
                      },
                    },
                  },
                },
              }
            : {};
    const listWhere = {
      AND: [membershipWhere, searchWhere, roleWhere],
    };
    const countWhere = { AND: [membershipWhere, searchWhere] };
    const page = Math.max(Number(opts?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(opts?.limit) || 20, 1), 100);

    const [memberships, shifts, total, waitersCount, stationCount, matched] =
      await Promise.all([
      this.prisma.tenantStaffMembership.findMany({
        where: listWhere,
        include: {
          user: {
            include: {
              credential: true,
              photo: { select: { id: true, path: true } },
            },
          },
          roleAssignments: {
            where: { status: 'ACTIVE' },
            include: { role: true },
            orderBy: { grantedAt: 'desc' },
            take: 1,
          },
          branchAssignments: {
            where: {
              status: 'ACTIVE',
              ...(scopeAll ? {} : { branchId: { in: branchIds } }),
            },
            include: {
              branch: { select: { id: true, name: true } },
            },
            orderBy: { assignedAt: 'asc' },
          },
          stationAssignments: {
            where: {
              status: 'ACTIVE',
              branchId: { in: branchIds },
              releasedAt: null,
            },
            include: { station: true },
            orderBy: { assignedAt: 'desc' },
            take: 1,
          },
          shiftTableCoverages: {
            where: { branchId: { in: branchIds } },
            include: {
              shiftDefinition: true,
              table: { include: { location: true } },
            },
          },
          dayShifts: {
            include: { shiftDefinition: true },
            orderBy: { dayCode: 'asc' },
          },
          shiftAssignments: {
            where: {
              status: 'SCHEDULED',
              ...(scopeAll ? {} : { branchId: { in: branchIds } }),
            },
            include: { definition: true },
            orderBy: { createdAt: 'desc' },
            take: 5,
          },
        },
        orderBy: [{ employeeDisplayName: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      scopeAll
        ? Promise.resolve([])
        : this.prisma.shiftDefinition.findMany({
            where: { branchId: branchIds[0], status: 'ACTIVE' },
            orderBy: { startLocalTime: 'asc' },
          }),
      this.prisma.tenantStaffMembership.count({ where: countWhere }),
      this.prisma.tenantStaffMembership.count({
            where: {
              AND: [
                membershipWhere,
                searchWhere,
                {
                  roleAssignments: {
                    some: { status: 'ACTIVE', role: { code: 'WAITER' } },
                  },
                },
              ],
            },
          }),
      this.prisma.tenantStaffMembership.count({
            where: {
              AND: [
                membershipWhere,
                searchWhere,
                {
                  roleAssignments: {
                    some: {
                      status: 'ACTIVE',
                      role: { code: 'STATION_OPERATOR' },
                    },
                  },
                },
              ],
            },
          }),
      this.prisma.tenantStaffMembership.count({ where: listWhere }),
    ]);

    return {
      data: memberships.map((member) => this.toStaffDto(member)),
      shifts: shifts.map((shift) => this.toShiftDto(shift)),
      pagination: {
        page,
        limit,
        total: matched,
        totalPages: Math.max(1, Math.ceil(matched / limit)),
      },
      counts: {
        total,
        waiters: waitersCount,
        stations: stationCount,
        management: Math.max(0, total - waitersCount - stationCount),
      },
    };
  }

  async getStaffDetail(
    userId: string,
    membershipId: string,
  ): Promise<AdminStaffDetailResponseDto> {
    const context = await this.requireAdmin(userId);
    await this.requireTenantStaffAccess(context, membershipId);
    const workingBranchId = await this.resolveMembershipBranchId(
      context,
      membershipId,
    );

    const member = await this.loadStaffMember(
      context,
      membershipId,
      workingBranchId,
    );
    const base = this.toStaffDto(member);
    const tablesCoveredCount = base.shiftCoverages.reduce(
      (sum, coverage) => sum + coverage.tables.length,
      0,
    );

    return {
      data: {
        ...base,
        joinedAt: member.joinedAt?.toISOString() ?? null,
        createdAt: member.createdAt.toISOString(),
        tablesCoveredCount,
        shiftsCoveredCount: base.shiftCoverages.length,
        ...this.hrFieldsFromMember(member as Record<string, unknown>),
      },
    };
  }

  async createStaff(
    userId: string,
    dto: CreateAdminStaffDto,
  ): Promise<AdminStaffMemberResponseDto> {
    const context = await this.requireAdmin(userId);
    const roleCode = this.resolveRoleCode(dto.role);
    this.assertCanAssignRole(context.roleCode, roleCode);
    let role = await this.prisma.restaurantRole.findUnique({
      where: { code: roleCode },
    });
    if (!role && roleCode === 'CHEF') {
      role = await this.prisma.restaurantRole.upsert({
        where: { code: 'CHEF' },
        update: {},
        create: { id: 10, code: 'CHEF', name: 'Chef' },
      });
    }
    if (!role && roleCode === 'FNB_MANAGER') {
      role = await this.ensureFnbManagerRole(this.prisma);
    }
    if (!role && roleCode === 'PURCHASER') {
      role = await this.ensurePurchaserRole(this.prisma);
    }
    if (roleCode === 'SUPERVISOR') {
      role = await this.ensureSupervisorRole(this.prisma);
    }
    if (!role) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { role: 'invalid' },
      });
    }

    const targetBranchId = await this.resolveCreateBranchId(
      context,
      dto.branchId,
    );

    const name = dto.name.trim();
    const phone = dto.phone?.trim() || null;
    let email = dto.email?.trim().toLowerCase() || null;
    if (!email && !phone) {
      const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '.')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 24);
      email = `${slug || 'staff'}.${Date.now().toString(36)}@fanaye.local`;
    }

    if (email) {
      const existingEmail = await this.prisma.appUser.findFirst({
        where: { email },
      });
      if (existingEmail) {
        throw new ConflictException({
          status: 409,
          errors: { email: 'already_exists' },
          message: 'A user with this email already exists.',
        });
      }
    }
    if (phone) {
      const existingPhone = await this.prisma.appUser.findFirst({
        where: { phone },
      });
      if (existingPhone) {
        throw new ConflictException({
          status: 409,
          errors: { phone: 'already_exists' },
          message: 'A user with this phone already exists.',
        });
      }
    }

    const stationId =
      roleCode === 'STATION_OPERATOR'
        ? await this.resolveStationId(
            context,
            dto.preparationStationId,
            dto.stationCode || UI_ROLE_TO_STATION_CODE[dto.role],
            targetBranchId,
          )
        : null;

    let passwordHash: string;
    let credentialPinLookup: string | null = null;
    if (
      ['MANAGER', 'OWNER_ADMIN', 'FNB_MANAGER'].includes(roleCode) ||
      (roleCode === 'STORE_MANAGER' && Boolean(dto.password?.trim()))
    ) {
      const rawPassword = dto.password?.trim();
      if (!rawPassword) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: {
            password:
              'A password is required for Manager, F&B Manager, and Owner accounts.',
          },
        });
      }
      const strongErr = validateStrongPassword(rawPassword);
      if (strongErr) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { password: strongErr },
        });
      }
      passwordHash = await bcrypt.hash(rawPassword.slice(0, 72), 10);
    } else {
      const rawPin = dto.pin?.trim() || '1234';
      await this.verifyPinUniqueInTenant(context.tenantId!, rawPin);
      passwordHash = await bcrypt.hash(rawPin.slice(0, 72), 10);
      credentialPinLookup = pinLookupHash(rawPin);
    }

    const centralStoreActive =
      roleCode === 'STORE_MANAGER' || roleCode === 'PURCHASER'
        ? await this.isCentralWarehouseActive(context.tenantId!)
        : false;
    const isCrossBranchPurchaser =
      roleCode === 'PURCHASER' &&
      centralStoreActive &&
      context.roleCode === 'OWNER_ADMIN';

    const plannedDayShifts =
      dto.dayShifts !== undefined
        ? normalizeExplicitDayShifts(dto.dayShifts)
        : dayShiftsFromLegacy(dto.workingDays, dto.shiftDefinitionId);
    const plannedWorkingDays =
      plannedDayShifts.length > 0
        ? plannedDayShifts.map((row) => row.dayCode)
        : normalizeWorkingDays(dto.workingDays);

    const membershipId = await this.prisma.$transaction(async (tx) => {
      const user = await tx.appUser.create({
        data: {
          displayName: name,
          email,
          phone,
          accountStatus: dto.active === false ? 'INACTIVE' : 'ACTIVE',
          ...(dto.photoId ? { photoId: dto.photoId } : {}),
        },
      });

      await tx.userCredential.create({
        data: {
          userId: user.id,
          passwordHash,
          pinLookupHash: credentialPinLookup,
          authProvider: 'email',
        },
      });

      const membership = await tx.tenantStaffMembership.create({
        data: {
          tenantId: context.tenantId!,
          userId: user.id,
          employeeDisplayName: name,
          status: dto.active === false ? 'INACTIVE' : 'ACTIVE',
          workingDays: plannedWorkingDays,
          joinedAt: new Date(),
          ...(dto.hireDate ? { hireDate: new Date(dto.hireDate) } : {}),
        },
      });

      if (
        roleCode === 'DRIVER' ||
        (roleCode === 'STORE_MANAGER' && centralStoreActive) ||
        isCrossBranchPurchaser
      ) {
        const allBranches = await tx.branch.findMany({
          where: { tenantId: context.tenantId!, status: 'ACTIVE' },
          select: { id: true },
        });
        if (allBranches.length > 0) {
          await tx.branchStaffAssignment.createMany({
            data: allBranches.map((b) => ({
              tenantId: context.tenantId!,
              branchId: b.id,
              staffMembershipId: membership.id,
              status: 'ACTIVE',
            })),
          });
        } else {
          await tx.branchStaffAssignment.create({
            data: {
              tenantId: context.tenantId!,
              branchId: targetBranchId,
              staffMembershipId: membership.id,
              status: 'ACTIVE',
            },
          });
        }
      } else {
        await tx.branchStaffAssignment.create({
          data: {
            tenantId: context.tenantId!,
            branchId: targetBranchId,
            staffMembershipId: membership.id,
            status: 'ACTIVE',
          },
        });
      }

      await tx.staffRoleAssignment.create({
        data: {
          tenantId: context.tenantId!,
          staffMembershipId: membership.id,
          roleId: role.id,
          branchId:
            roleCode === 'OWNER_ADMIN' ||
            roleCode === 'DRIVER' ||
            (roleCode === 'STORE_MANAGER' && centralStoreActive) ||
            isCrossBranchPurchaser
              ? null
              : targetBranchId,
          status: 'ACTIVE',
          grantedByMembershipId: context.staffMembershipId,
        },
      });

      if (roleCode === 'DRIVER') {
        await tx.driver.create({
          data: {
            tenantId: context.tenantId!,
            displayName: name,
            phone: phone,
            licencePlate: (dto as any).licencePlate?.trim() || null,
            vehicleDesc: (dto as any).vehicleDesc?.trim() || null,
            registeredByMembershipId: membership.id,
            status: dto.active === false ? 'INACTIVE' : 'ACTIVE',
          },
        });
      }

      if (stationId) {
        await tx.stationStaffAssignment.create({
          data: {
            tenantId: context.tenantId!,
            branchId: targetBranchId,
            stationId,
            staffMembershipId: membership.id,
            status: 'ACTIVE',
          },
        });
      }

      if (phone || email) {
        const matchedTalent = await tx.talentProfile.findFirst({
          where: {
            status: { in: ['AVAILABLE', 'IN_PROCESS'] },
            OR: [
              ...(phone ? [{ phone }] : []),
              ...(email ? [{ email }] : []),
            ],
          },
        });
        if (matchedTalent) {
          const now = new Date();
          await tx.talentProfile.update({
            where: { id: matchedTalent.id },
            data: {
              status: 'HIRED',
              hiredByTenantId: context.tenantId!,
              hiredAt: now,
            },
          });
          const existingTalentReq = await tx.talentHireRequest.findFirst({
            where: {
              talentProfileId: matchedTalent.id,
              tenantId: context.tenantId!,
              status: { in: ['CONTACTED', 'INTERVIEWING'] },
            },
          });
          if (existingTalentReq) {
            await tx.talentHireRequest.update({
              where: { id: existingTalentReq.id },
              data: {
                status: 'HIRED',
                hiredAt: now,
                onboardedMembershipId: membership.id,
              },
            });
          } else {
            await tx.talentHireRequest.create({
              data: {
                talentProfileId: matchedTalent.id,
                tenantId: context.tenantId!,
                branchId: targetBranchId,
                requestedById: context.userId,
                status: 'HIRED',
                hiredAt: now,
                onboardedMembershipId: membership.id,
                notes: 'Auto-matched from manual staff creation',
              },
            });
          }
        }
      }

      await tx.auditEvent.create({
        data: {
          tenantId: context.tenantId!,
          branchId: targetBranchId,
          actorUserId: context.userId,
          actorStaffMembershipId: context.staffMembershipId,
          actorRestaurantRole: context.roleCode,
          entityType: 'STAFF_MEMBERSHIP',
          entityId: membership.id,
          action: 'CREATE_STAFF',
          newStateJson: {
            name,
            roleCode,
            email,
            phone,
            branchId: targetBranchId,
          },
        },
      });

      if (plannedDayShifts.length > 0) {
        await this.replaceStaffDayShifts(
          tx,
          context.tenantId!,
          membership.id,
          targetBranchId,
          plannedDayShifts,
          role.id,
        );
      }

      return membership.id;
    });

    if (roleCode === 'WAITER') {
      if (dto.tableCoverages && dto.tableCoverages.length > 0) {
        for (const coverage of dto.tableCoverages) {
          await this.setWaiterCoverage(userId, membershipId, {
            shiftDefinitionId: coverage.shiftDefinitionId,
            tableIds: coverage.tableIds,
            dayCode: coverage.dayCode,
            applyToAllDays: coverage.applyToAllDays,
          });
        }
      } else if (
        dto.shiftDefinitionId &&
        dto.tableIds &&
        dto.tableIds.length > 0
      ) {
        await this.setWaiterCoverage(userId, membershipId, {
          shiftDefinitionId: dto.shiftDefinitionId,
          tableIds: dto.tableIds,
          applyToAllDays: true,
        });
      }
    }

    const member = await this.loadStaffMember(
      context,
      membershipId,
      targetBranchId,
    );
    return { data: this.toStaffDto(member) };
  }

  async updateStaff(
    userId: string,
    membershipId: string,
    dto: UpdateAdminStaffDto,
  ): Promise<AdminStaffMemberResponseDto> {
    const context = await this.requireAdmin(userId);
    await this.requireTenantStaffAccess(context, membershipId);
    const workingBranchId = await this.resolveMembershipBranchId(
      context,
      membershipId,
    );
    const existing = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
      },
      include: {
        user: {
          include: {
            credential: true,
            photo: { select: { id: true, path: true } },
          },
        },
        roleAssignments: {
          where: { status: 'ACTIVE' },
          include: { role: true },
          take: 1,
        },
      },
    });
    if (!existing) {
      throw new NotFoundException('Staff member not found.');
    }

    if (dto.email?.trim()) {
      const email = dto.email.trim().toLowerCase();
      const clash = await this.prisma.appUser.findFirst({
        where: { email, NOT: { id: existing.userId } },
      });
      if (clash) {
        throw new ConflictException({
          status: 409,
          errors: { email: 'already_exists' },
          message: 'A user with this email already exists.',
        });
      }
    }
    if (dto.phone?.trim()) {
      const phone = dto.phone.trim();
      const clash = await this.prisma.appUser.findFirst({
        where: { phone, NOT: { id: existing.userId } },
      });
      if (clash) {
        throw new ConflictException({
          status: 409,
          errors: { phone: 'already_exists' },
          message: 'A user with this phone already exists.',
        });
      }
    }

    let nextRoleCode = existing.roleAssignments[0]?.role.code ?? 'WAITER';
    if (dto.role) {
      nextRoleCode = this.resolveRoleCode(dto.role);
      this.assertCanAssignRole(context.roleCode, nextRoleCode);
    }

    // Hash outside the DB transaction — bcrypt is slow and trips the 5s interactive timeout.
    const usesPasswordCredential =
      ['MANAGER', 'OWNER_ADMIN', 'FNB_MANAGER'].includes(nextRoleCode) ||
      (nextRoleCode === 'STORE_MANAGER' && Boolean(dto.password?.trim()));
    let credentialPasswordHash: string | null = null;
    let credentialPinLookup: string | null | undefined = undefined;
    if (usesPasswordCredential && dto.password?.trim()) {
      const strongErr = validateStrongPassword(dto.password.trim());
      if (strongErr) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { password: strongErr },
        });
      }
      credentialPasswordHash = await bcrypt.hash(
        dto.password.trim().slice(0, 72),
        10,
      );
      credentialPinLookup = null;
    } else if (!usesPasswordCredential && dto.pin?.trim()) {
      await this.verifyPinUniqueInTenant(
        context.tenantId!,
        dto.pin,
        existing.userId,
      );
      credentialPasswordHash = await bcrypt.hash(
        dto.pin.trim().slice(0, 72),
        10,
      );
      credentialPinLookup = pinLookupHash(dto.pin.trim());
    }

    await this.prisma.$transaction(async (tx) => {
      if (dto.name?.trim()) {
        await tx.tenantStaffMembership.update({
          where: { id: membershipId },
          data: { employeeDisplayName: dto.name.trim() },
        });
        await tx.appUser.update({
          where: { id: existing.userId },
          data: { displayName: dto.name.trim() },
        });
      }

      if (dto.active !== undefined) {
        await tx.tenantStaffMembership.update({
          where: { id: membershipId },
          data: {
            status: dto.active ? 'ACTIVE' : 'INACTIVE',
            deactivatedAt: dto.active ? null : new Date(),
          },
        });
        await tx.appUser.update({
          where: { id: existing.userId },
          data: {
            accountStatus: dto.active ? 'ACTIVE' : 'DISABLED',
          },
        });
        if (!dto.active) {
          await tx.diningTableShiftCoverage.deleteMany({
            where: { waiterMembershipId: membershipId },
          });
          await tx.diningTable.updateMany({
            where: { assignedWaiterMembershipId: membershipId },
            data: { assignedWaiterMembershipId: null },
          });
          await tx.stationStaffAssignment.updateMany({
            where: { staffMembershipId: membershipId, status: 'ACTIVE' },
            data: { status: 'INACTIVE', releasedAt: new Date() },
          });
          await tx.branchStaffAssignment.updateMany({
            where: { staffMembershipId: membershipId, status: 'ACTIVE' },
            data: { status: 'INACTIVE', releasedAt: new Date() },
          });
        }
      }

      if (dto.role) {
        if (nextRoleCode !== 'WAITER') {
          await tx.diningTableShiftCoverage.deleteMany({
            where: { waiterMembershipId: membershipId },
          });
          await tx.diningTable.updateMany({
            where: { assignedWaiterMembershipId: membershipId },
            data: { assignedWaiterMembershipId: null },
          });
        }
        if (nextRoleCode !== 'STATION_OPERATOR') {
          await tx.stationStaffAssignment.updateMany({
            where: { staffMembershipId: membershipId, status: 'ACTIVE' },
            data: { status: 'INACTIVE', releasedAt: new Date() },
          });
        }
      }

      if (dto.dayShifts !== undefined) {
        const planned = normalizeExplicitDayShifts(dto.dayShifts);
        const activeRole = existing.roleAssignments[0]?.role;
        await this.replaceStaffDayShifts(
          tx,
          context.tenantId!,
          membershipId,
          workingBranchId,
          planned,
          activeRole?.id ?? null,
        );
      } else if (dto.shiftDefinitionId !== undefined) {
        const planned = dayShiftsFromLegacy(
          dto.workingDays ?? existing.workingDays,
          dto.shiftDefinitionId,
        );
        const activeRole = existing.roleAssignments[0]?.role;
        await this.replaceStaffDayShifts(
          tx,
          context.tenantId!,
          membershipId,
          workingBranchId,
          planned,
          activeRole?.id ?? null,
        );
      } else if (dto.workingDays !== undefined) {
        // Days-only change: keep existing per-day shifts where possible
        const nextDays = normalizeWorkingDays(dto.workingDays);
        const existingDayRows = await tx.staffDayShift.findMany({
          where: { staffMembershipId: membershipId },
        });
        const byDay = new Map(
          existingDayRows.map((row) => [row.dayCode, row.shiftDefinitionId]),
        );
        const fallbackShiftId =
          existingDayRows[0]?.shiftDefinitionId ??
          (
            await tx.shiftAssignment.findFirst({
              where: {
                staffMembershipId: membershipId,
                branchId: workingBranchId,
                status: 'SCHEDULED',
                shiftDefinitionId: { not: null },
              },
              orderBy: { createdAt: 'desc' },
            })
          )?.shiftDefinitionId ??
          null;

        const planned: DayShiftInput[] = [];
        for (const dayCode of nextDays) {
          const shiftId = byDay.get(dayCode) ?? fallbackShiftId;
          if (shiftId) {
            planned.push({ dayCode, shiftDefinitionId: shiftId });
          }
        }

        if (planned.length > 0 || existingDayRows.length > 0) {
          const activeRole = existing.roleAssignments[0]?.role;
          await this.replaceStaffDayShifts(
            tx,
            context.tenantId!,
            membershipId,
            workingBranchId,
            planned,
            activeRole?.id ?? null,
          );
        } else {
          await tx.tenantStaffMembership.update({
            where: { id: membershipId },
            data: { workingDays: nextDays },
          });
        }
      }

      const hrPatch = this.buildHrPatch(dto);
      if (Object.keys(hrPatch).length > 0) {
        await tx.tenantStaffMembership.update({
          where: { id: membershipId },
          data: hrPatch,
        });
      }

      if (
        dto.email !== undefined ||
        dto.phone !== undefined ||
        dto.photoId !== undefined
      ) {
        await tx.appUser.update({
          where: { id: existing.userId },
          data: {
            ...(dto.email !== undefined
              ? { email: dto.email.trim().toLowerCase() || null }
              : {}),
            ...(dto.phone !== undefined
              ? { phone: dto.phone.trim() || null }
              : {}),
            ...(dto.photoId !== undefined
              ? { photoId: dto.photoId || null }
              : {}),
          },
        });
      }

      if (credentialPasswordHash) {
        if (existing.user.credential) {
          await tx.userCredential.update({
            where: { userId: existing.userId },
            data: {
              passwordHash: credentialPasswordHash,
              ...(credentialPinLookup !== undefined
                ? { pinLookupHash: credentialPinLookup }
                : {}),
            },
          });
        } else {
          await tx.userCredential.create({
            data: {
              userId: existing.userId,
              passwordHash: credentialPasswordHash,
              pinLookupHash: credentialPinLookup ?? null,
              authProvider: 'email',
            },
          });
        }
      }

      if (dto.role) {
        let role = await tx.restaurantRole.findUnique({
          where: { code: nextRoleCode },
        });
        if (!role && nextRoleCode === 'CHEF') {
          role = await tx.restaurantRole.upsert({
            where: { code: 'CHEF' },
            update: {},
            create: { id: 10, code: 'CHEF', name: 'Chef' },
          });
        }
        if (!role && nextRoleCode === 'FNB_MANAGER') {
          role = await this.ensureFnbManagerRole(tx);
        }
        if (!role && nextRoleCode === 'PURCHASER') {
          role = await this.ensurePurchaserRole(tx);
        }
        if (nextRoleCode === 'SUPERVISOR') {
          role = await this.ensureSupervisorRole(tx);
        }
        if (!role) {
          throw new UnprocessableEntityException({
            status: 422,
            errors: { role: 'invalid' },
          });
        }
        await tx.staffRoleAssignment.updateMany({
          where: { staffMembershipId: membershipId, status: 'ACTIVE' },
          data: { status: 'INACTIVE', revokedAt: new Date() },
        });
        await tx.staffRoleAssignment.create({
          data: {
            tenantId: context.tenantId!,
            staffMembershipId: membershipId,
            roleId: role.id,
            branchId: nextRoleCode === 'OWNER_ADMIN' ? null : workingBranchId,
            status: 'ACTIVE',
            grantedByMembershipId: context.staffMembershipId,
          },
        });

        if (nextRoleCode === 'STATION_OPERATOR') {
          const stationId = await this.resolveStationId(
            context,
            dto.preparationStationId,
            dto.stationCode ||
              (dto.role ? UI_ROLE_TO_STATION_CODE[dto.role] : undefined),
            workingBranchId,
          );
          await tx.stationStaffAssignment.updateMany({
            where: {
              staffMembershipId: membershipId,
              branchId: workingBranchId,
              status: 'ACTIVE',
            },
            data: { status: 'INACTIVE', releasedAt: new Date() },
          });
          if (stationId) {
            await tx.stationStaffAssignment.create({
              data: {
                tenantId: context.tenantId!,
                branchId: workingBranchId,
                stationId,
                staffMembershipId: membershipId,
                status: 'ACTIVE',
              },
            });
          }
        }
      }
    });

    if (dto.tableCoverages && dto.tableCoverages.length > 0) {
      for (const coverage of dto.tableCoverages) {
        await this.setWaiterCoverage(userId, membershipId, {
          shiftDefinitionId: coverage.shiftDefinitionId,
          tableIds: coverage.tableIds,
          dayCode: coverage.dayCode,
          applyToAllDays: coverage.applyToAllDays,
        });
      }
    }

    const member = await this.loadStaffMember(
      context,
      membershipId,
      workingBranchId,
    );
    return { data: this.toStaffDto(member) };
  }

  async deleteStaff(
    userId: string,
    membershipId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.requireAdmin(userId);
    await this.requireTenantStaffAccess(context, membershipId);

    const membership = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
      },
      include: {
        user: true,
        createdOrders: { take: 1 },
        collectedPayments: { take: 1 },
        cashierSessions: { take: 1 },
        shiftSessions: { take: 1 },
        shiftAssignments: { take: 1 },
        leaveRequests: { take: 1 },
        leaveBalances: { take: 1 },
        tableAssignments: { take: 1 },
        primaryTableSessions: { take: 1 },
        primaryRoomSessions: { take: 1 },
        checkedInRoomStays: { take: 1 },
        generatedBills: { take: 1 },
      },
    });

    if (!membership) {
      throw new NotFoundException('Staff member not found.');
    }

    await this.prisma.$transaction(async (tx) => {
      // Release table coverages and direct table assignments
      await tx.diningTableShiftCoverage.deleteMany({
        where: { waiterMembershipId: membershipId },
      });
      await tx.diningTable.updateMany({
        where: { assignedWaiterMembershipId: membershipId },
        data: { assignedWaiterMembershipId: null },
      });
      await tx.stationStaffAssignment.updateMany({
        where: { staffMembershipId: membershipId },
        data: { status: 'INACTIVE', releasedAt: new Date() },
      });
      await tx.branchStaffAssignment.updateMany({
        where: { staffMembershipId: membershipId },
        data: { status: 'INACTIVE', releasedAt: new Date() },
      });
      await tx.staffRoleAssignment.updateMany({
        where: { staffMembershipId: membershipId },
        data: { status: 'INACTIVE', revokedAt: new Date() },
      });
      await tx.staffDayShift.deleteMany({
        where: { staffMembershipId: membershipId },
      });

      const hasHistory =
        membership.createdOrders.length > 0 ||
        membership.collectedPayments.length > 0 ||
        membership.cashierSessions.length > 0 ||
        membership.shiftSessions.length > 0 ||
        membership.shiftAssignments.length > 0 ||
        membership.leaveRequests.length > 0 ||
        membership.leaveBalances.length > 0 ||
        membership.tableAssignments.length > 0 ||
        membership.primaryTableSessions.length > 0 ||
        membership.primaryRoomSessions.length > 0 ||
        membership.checkedInRoomStays.length > 0 ||
        membership.generatedBills.length > 0;

      if (!hasHistory) {
        await tx.stationStaffAssignment.deleteMany({
          where: { staffMembershipId: membershipId },
        });
        await tx.branchStaffAssignment.deleteMany({
          where: { staffMembershipId: membershipId },
        });
        await tx.staffRoleAssignment.deleteMany({
          where: { staffMembershipId: membershipId },
        });
        await tx.tenantStaffMembership.delete({
          where: { id: membershipId },
        });

        const otherMemberships = await tx.tenantStaffMembership.count({
          where: { userId: membership.userId },
        });
        if (otherMemberships === 0) {
          await tx.userCredential.deleteMany({
            where: { userId: membership.userId },
          });
          await tx.appUser.delete({
            where: { id: membership.userId },
          });
        }
      } else {
        await tx.tenantStaffMembership.update({
          where: { id: membershipId },
          data: {
            status: 'INACTIVE',
            deactivatedAt: new Date(),
          },
        });
        await tx.appUser.update({
          where: { id: membership.userId },
          data: {
            accountStatus: 'DISABLED',
          },
        });
      }
    });

    return {
      success: true,
      message: 'Staff member removed successfully.',
    };
  }

  async listShifts(
    userId: string,
  ): Promise<AdminShiftDefinitionListResponseDto> {
    const context = await this.requireCoverageActor(userId);
    const shifts = await this.prisma.shiftDefinition.findMany({
      where: { branchId: context.branchId!, status: 'ACTIVE' },
      orderBy: { startLocalTime: 'asc' },
    });
    return { data: shifts.map((shift) => this.toShiftDto(shift)) };
  }

  async shiftFloor(
    userId: string,
    shiftDefinitionId: string,
    dayCode?: string,
  ): Promise<AdminShiftFloorResponseDto> {
    const context = await this.requireCoverageActor(userId);
    const shift = await this.prisma.shiftDefinition.findFirst({
      where: {
        id: shiftDefinitionId,
        branchId: context.branchId!,
        status: 'ACTIVE',
      },
    });
    if (!shift) {
      throw new NotFoundException('Shift not found.');
    }

    const validDayCodes = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const floor = await loadBranchFloorSettings(
      this.prisma,
      context.branchId!,
    );
    const todayCode = businessDayCode(
      new Date(),
      floor.timezone,
      floor.businessDayCutoffHour,
    );
    const effectiveDayCode =
      dayCode && validDayCodes.includes(dayCode) ? dayCode : todayCode;

    const [locations, coverages] = await Promise.all([
      this.prisma.tableLocation.findMany({
        where: {
          branchId: context.branchId!,
          archivedAt: null,
          status: 'ACTIVE',
          // Legacy dispatcher fake tables — live calls use outside orders.
          NOT: { code: 'CALL_PICKUP' },
        },
        include: {
          tables: {
            where: { archivedAt: null },
            orderBy: [{ sortOrder: 'asc' }, { displayName: 'asc' }],
          },
        },
        orderBy: { sortOrder: 'asc' },
      }),
      this.prisma.diningTableShiftCoverage.findMany({
        where: {
          branchId: context.branchId!,
          shiftDefinitionId: shift.id,
          dayCode: effectiveDayCode,
          table: {
            location: { NOT: { code: 'CALL_PICKUP' } },
          },
          waiter: {
            status: 'ACTIVE',
            dayShifts: {
              some: {
                dayCode: effectiveDayCode,
                shiftDefinitionId: shift.id,
              },
            },
          },
        },
        include: { waiter: true },
      }),
    ]);

    const byTable = new Map(
      coverages.map((row) => [
        row.diningTableId,
        {
          id: row.waiterMembershipId,
          name: row.waiter.employeeDisplayName,
        },
      ]),
    );

    return {
      shiftDefinitionId: shift.id,
      shiftName: shift.name,
      dayCode: effectiveDayCode,
      startLocalTime: formatTime(shift.startLocalTime),
      endLocalTime: formatTime(shift.endLocalTime),
      locations: locations.map((location) => ({
        id: location.id,
        name: location.name,
        sortOrder: location.sortOrder,
        tables: location.tables.map((table) => {
          const assigned = byTable.get(table.id);
          return {
            tableId: table.id,
            displayName: table.displayName,
            displayNumber: table.displayNumber,
            locationId: location.id,
            locationName: location.name,
            assignedWaiterMembershipId: assigned?.id ?? null,
            assignedWaiterName: assigned?.name ?? null,
          };
        }),
      })),
    };
  }

  async createShift(
    userId: string,
    dto: CreateShiftDefinitionDto,
  ): Promise<AdminShiftDefinitionResponseDto> {
    const context = await this.requireAdmin(userId);
    const created = await this.prisma.shiftDefinition.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        name: dto.name.trim(),
        startLocalTime: timeToDate(dto.startLocalTime),
        endLocalTime: timeToDate(dto.endLocalTime),
        graceMinutes: dto.graceMinutes ?? 15,
        status: 'ACTIVE',
      },
    });
    return { data: this.toShiftDto(created) };
  }

  async updateShift(
    userId: string,
    shiftId: string,
    dto: UpdateShiftDefinitionDto,
  ): Promise<AdminShiftDefinitionResponseDto> {
    const context = await this.requireAdmin(userId);
    const existing = await this.prisma.shiftDefinition.findFirst({
      where: { id: shiftId, branchId: context.branchId! },
    });
    if (!existing) {
      throw new NotFoundException('Shift not found.');
    }
    // Always write provided times through timeToDate so HH:mm:ss from browsers
    // is normalized and Prisma persists a fresh TIME value.
    const updated = await this.prisma.shiftDefinition.update({
      where: { id: existing.id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.startLocalTime !== undefined
          ? { startLocalTime: timeToDate(dto.startLocalTime) }
          : {}),
        ...(dto.endLocalTime !== undefined
          ? { endLocalTime: timeToDate(dto.endLocalTime) }
          : {}),
        ...(dto.graceMinutes !== undefined
          ? { graceMinutes: dto.graceMinutes }
          : {}),
      },
    });
    return { data: this.toShiftDto(updated) };
  }

  async deleteShift(
    userId: string,
    shiftId: string,
  ): Promise<{ success: boolean }> {
    const context = await this.requireAdmin(userId);
    const existing = await this.prisma.shiftDefinition.findFirst({
      where: { id: shiftId, branchId: context.branchId! },
    });
    if (!existing) {
      throw new NotFoundException('Shift not found.');
    }
    await this.prisma.diningTableShiftCoverage.deleteMany({
      where: { shiftDefinitionId: existing.id },
    });
    await this.prisma.shiftDefinition.delete({
      where: { id: existing.id },
    });
    return { success: true };
  }

  async setWaiterCoverage(
    userId: string,
    waiterMembershipId: string,
    dto: SetWaiterTableCoverageDto,
  ): Promise<AdminWaiterCoverageResponseDto> {
    const context = await this.requireCoverageActor(userId);
    const workingBranchId = await this.resolveMembershipBranchId(
      context,
      waiterMembershipId,
    );
    await this.requireWaiter(context, waiterMembershipId, workingBranchId);

    const shift = await this.prisma.shiftDefinition.findFirst({
      where: {
        id: dto.shiftDefinitionId,
        branchId: workingBranchId,
        status: 'ACTIVE',
      },
    });
    if (!shift) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { shiftDefinitionId: 'invalid' },
      });
    }

    const uniqueTableIds = [...new Set(dto.tableIds)];
    if (uniqueTableIds.length > 0) {
      const tables = await this.prisma.diningTable.findMany({
        where: {
          id: { in: uniqueTableIds },
          branchId: workingBranchId,
          archivedAt: null,
        },
        select: { id: true },
      });
      if (tables.length !== uniqueTableIds.length) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { tableIds: 'invalid' },
        });
      }
    }

    // Resolve which day(s) this coverage applies to
    let targetDays: string[] = [];
    if (dto.applyToAllDays || !dto.dayCode) {
      // Find waiter's scheduled days for this shift if any, otherwise all working days
      const scheduledDays = await this.prisma.staffDayShift.findMany({
        where: {
          staffMembershipId: waiterMembershipId,
          shiftDefinitionId: shift.id,
        },
        select: { dayCode: true },
      });
      if (scheduledDays.length > 0) {
        targetDays = scheduledDays.map((d) => d.dayCode);
      } else {
        targetDays = [...WEEKDAY_ORDER];
      }
    } else {
      targetDays = [dto.dayCode];
    }

    await this.prisma.$transaction(async (tx) => {
      // Clear this waiter's previous rows for the shift on the target days
      await tx.diningTableShiftCoverage.deleteMany({
        where: {
          branchId: workingBranchId,
          shiftDefinitionId: shift.id,
          waiterMembershipId,
          dayCode: { in: targetDays },
        },
      });

      // Clear other waiters from these tables for this shift on these days
      if (uniqueTableIds.length > 0) {
        await tx.diningTableShiftCoverage.deleteMany({
          where: {
            branchId: workingBranchId,
            shiftDefinitionId: shift.id,
            diningTableId: { in: uniqueTableIds },
            dayCode: { in: targetDays },
          },
        });
        const records: Prisma.DiningTableShiftCoverageCreateManyInput[] = [];
        for (const dayCode of targetDays) {
          for (const diningTableId of uniqueTableIds) {
            records.push({
              tenantId: context.tenantId!,
              branchId: workingBranchId,
              diningTableId,
              shiftDefinitionId: shift.id,
              waiterMembershipId,
              dayCode,
            });
          }
        }
        await tx.diningTableShiftCoverage.createMany({
          data: records,
        });
      }
    });

    return {
      waiterMembershipId,
      shiftDefinitionId: shift.id,
      dayCode: dto.dayCode,
      tableIds: uniqueTableIds,
    };
  }

  private toStaffDto(member: {
    id: string;
    employeeDisplayName: string;
    status: string;
    workingDays: string[];
    user: {
      phone: string | null;
      email: string | null;
      photoId?: string | null;
      photo?: { id: string; path: string } | null;
    } | null;
    roleAssignments: Array<{
      branchId?: string | null;
      role: { code: string; name: string };
    }>;
    branchAssignments?: Array<{
      branchId: string;
      branch?: { id: string; name: string } | null;
    }>;
    stationAssignments?: Array<{
      stationId: string;
      station: { id: string; name: string };
    }>;
    shiftTableCoverages: Array<{
      shiftDefinitionId: string;
      dayCode?: string;
      shiftDefinition: {
        id: string;
        name: string;
        startLocalTime: Date;
        endLocalTime: Date;
      };
      table: {
        id: string;
        displayName: string;
        displayNumber: string | null;
        location: { name: string };
      };
    }>;
    dayShifts?: Array<{
      dayCode: string;
      shiftDefinitionId: string;
      shiftDefinition: {
        id: string;
        name: string;
        startLocalTime: Date;
        endLocalTime: Date;
      };
    }>;
  }): AdminStaffMemberDto {
    const role = member.roleAssignments[0]?.role;
    const roleCode = role?.code ?? 'WAITER';
    const station = member.stationAssignments?.[0]?.station ?? null;
    const primaryBranch = member.branchAssignments?.[0] ?? null;
    const branchId =
      primaryBranch?.branchId ?? primaryBranch?.branch?.id ?? null;
    const branchName =
      roleCode === 'OWNER_ADMIN' ||
      roleCode === 'STORE_MANAGER' ||
      (roleCode === 'PURCHASER' && member.roleAssignments[0]?.branchId == null)
        ? 'All branches'
        : (primaryBranch?.branch?.name ?? null);
    const byShift = new Map<
      string,
      AdminStaffMemberDto['shiftCoverages'][number]
    >();

    for (const row of member.shiftTableCoverages) {
      const rowDayCode = row.dayCode || 'Mon';
      const key = `${row.shiftDefinitionId}:${rowDayCode}`;
      if (!byShift.has(key)) {
        byShift.set(key, {
          shiftDefinitionId: row.shiftDefinition.id,
          shiftName: row.shiftDefinition.name,
          dayCode: rowDayCode,
          startLocalTime: formatTime(row.shiftDefinition.startLocalTime),
          endLocalTime: formatTime(row.shiftDefinition.endLocalTime),
          tables: [],
        });
      }
      byShift.get(key)!.tables.push({
        tableId: row.table.id,
        displayName: row.table.displayName,
        displayNumber: row.table.displayNumber,
        locationName: row.table.location.name,
      });
    }

    const assignments = ((member as any).shiftAssignments ?? []) as Array<{
      definition?: {
        id: string;
        name: string;
        startLocalTime: Date;
        endLocalTime: Date;
      } | null;
    }>;
    for (const assignment of assignments) {
      const alreadyInCoverage = Array.from(byShift.values()).some(
        (v) => v.shiftDefinitionId === assignment.definition?.id,
      );
      if (assignment?.definition && !alreadyInCoverage) {
        byShift.set(assignment.definition.id, {
          shiftDefinitionId: assignment.definition.id,
          shiftName: assignment.definition.name,
          dayCode: undefined,
          startLocalTime: formatTime(assignment.definition.startLocalTime),
          endLocalTime: formatTime(assignment.definition.endLocalTime),
          tables: [],
        });
      }
    }

    const dayShiftRows = member.dayShifts ?? [];
    const dayShifts: AdminStaffMemberDto['dayShifts'] = WEEKDAY_ORDER.filter(
      (day) => dayShiftRows.some((row) => row.dayCode === day),
    ).map((dayCode) => {
      const row = dayShiftRows.find((r) => r.dayCode === dayCode)!;
      return {
        dayCode,
        shiftDefinitionId: row.shiftDefinition.id,
        shiftName: row.shiftDefinition.name,
        startLocalTime: formatTime(row.shiftDefinition.startLocalTime),
        endLocalTime: formatTime(row.shiftDefinition.endLocalTime),
      };
    });

    // Also surface day-plan shifts in shiftCoverages when no table rows yet
    for (const row of dayShifts) {
      const hasShiftCoverage = Array.from(byShift.values()).some(
        (v) => v.shiftDefinitionId === row.shiftDefinitionId,
      );
      if (!hasShiftCoverage) {
        byShift.set(`${row.shiftDefinitionId}:${row.dayCode}`, {
          shiftDefinitionId: row.shiftDefinitionId,
          shiftName: row.shiftName,
          dayCode: row.dayCode,
          startLocalTime: row.startLocalTime,
          endLocalTime: row.endLocalTime,
          tables: [],
        });
      }
    }

    const workingDaysFromPlan =
      dayShifts.length > 0
        ? dayShifts.map((row) => row.dayCode)
        : normalizeWorkingDays(member.workingDays);

    const hasCred = Boolean((member as any).user?.credential?.passwordHash);
    const roleLabel =
      roleCode === 'STATION_OPERATOR' && station
        ? `${station.name} Station`
        : (ROLE_LABELS[roleCode] ?? role?.name ?? roleCode);

    return {
      id: member.id,
      name: member.employeeDisplayName,
      roleCode,
      roleLabel,
      active: member.status === 'ACTIVE',
      workingDays: workingDaysFromPlan,
      dayShifts,
      phone: member.user?.phone ?? null,
      email: member.user?.email ?? null,
      photoId: member.user?.photoId ?? member.user?.photo?.id ?? null,
      photoPath: member.user?.photo?.path ?? null,
      hasPin: hasCred,
      hasPassword: hasCred,
      stationId: station?.id ?? null,
      stationName: station?.name ?? null,
      branchId,
      branchName,
      shiftCoverages: [...byShift.values()].sort((a, b) =>
        a.startLocalTime.localeCompare(b.startLocalTime),
      ),
      ...this.hrFieldsFromMember(member as Record<string, unknown>),
    };
  }

  private hrFieldsFromMember(member: Record<string, unknown>) {
    const num = (v: unknown) => {
      if (v == null) return null;
      if (typeof v === 'number') return v;
      if (
        typeof v === 'object' &&
        v !== null &&
        'toNumber' in v &&
        typeof (v as { toNumber: () => number }).toNumber === 'function'
      ) {
        return (v as { toNumber: () => number }).toNumber();
      }
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const dateOnly = (d: unknown) =>
      d instanceof Date ? d.toISOString().slice(0, 10) : null;
    return {
      employeeCode: (member.employeeCode as string | null) ?? null,
      jobTitle: (member.jobTitle as string | null) ?? null,
      employmentType: (member.employmentType as string | null) ?? null,
      payType: (member.payType as string | null) ?? null,
      basePay: num(member.basePay),
      hireDate: dateOnly(member.hireDate),
      probationEndDate: dateOnly(member.probationEndDate),
      emergencyContactName:
        (member.emergencyContactName as string | null) ?? null,
      emergencyContactPhone:
        (member.emergencyContactPhone as string | null) ?? null,
      hrNotes: (member.hrNotes as string | null) ?? null,
      annualLeaveBalanceDays: num(member.annualLeaveBalanceDays) ?? 0,
    };
  }

  private buildHrPatch(dto: UpdateAdminStaffDto) {
    const data: Record<string, unknown> = {};
    if (dto.employeeCode !== undefined) {
      data.employeeCode = dto.employeeCode.trim() || null;
    }
    if (dto.jobTitle !== undefined) {
      data.jobTitle = dto.jobTitle.trim() || null;
    }
    if (dto.employmentType !== undefined) {
      data.employmentType = dto.employmentType;
    }
    if (dto.payType !== undefined) {
      data.payType = dto.payType;
    }
    if (dto.basePay !== undefined) {
      data.basePay = dto.basePay;
    }
    if (dto.hireDate !== undefined) {
      data.hireDate = dto.hireDate ? new Date(dto.hireDate) : null;
    }
    if (dto.probationEndDate !== undefined) {
      data.probationEndDate = dto.probationEndDate
        ? new Date(dto.probationEndDate)
        : null;
    }
    if (dto.emergencyContactName !== undefined) {
      data.emergencyContactName = dto.emergencyContactName.trim() || null;
    }
    if (dto.emergencyContactPhone !== undefined) {
      data.emergencyContactPhone = dto.emergencyContactPhone.trim() || null;
    }
    if (dto.hrNotes !== undefined) {
      data.hrNotes = dto.hrNotes.trim() || null;
    }
    if (dto.annualLeaveBalanceDays !== undefined) {
      data.annualLeaveBalanceDays = dto.annualLeaveBalanceDays;
    }
    return data;
  }

  async resetStaffPin(
    userId: string,
    membershipId: string,
    dto: ResetAdminStaffPinDto,
  ): Promise<AdminStaffMemberResponseDto> {
    const context = await this.requireAdmin(userId);
    await this.requireTenantStaffAccess(context, membershipId);
    const workingBranchId = await this.resolveMembershipBranchId(
      context,
      membershipId,
    );
    const membership = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
      },
      include: {
        user: true,
        roleAssignments: { include: { role: true } },
      },
    });
    if (!membership) {
      throw new NotFoundException('Staff member not found');
    }
    if (
      membership.roleAssignments.some((ra) =>
        ['MANAGER', 'OWNER_ADMIN', 'FNB_MANAGER'].includes(ra.role.code),
      )
    ) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: {
          pin: 'PIN login is for floor staff. Managers, F&B Managers, and Owners must use password.',
        },
      });
    }

    await this.verifyPinUniqueInTenant(
      context.tenantId!,
      dto.pin,
      membership.userId,
    );

    const rawPin = dto.pin.trim();
    const passwordHash = await bcrypt.hash(rawPin.slice(0, 72), 10);
    const lookup = pinLookupHash(rawPin);

    await this.prisma.$transaction(async (tx) => {
      const existingCred = await tx.userCredential.findUnique({
        where: { userId: membership.userId },
      });

      if (existingCred) {
        await tx.userCredential.update({
          where: { userId: membership.userId },
          data: { passwordHash, pinLookupHash: lookup },
        });
      } else {
        await tx.userCredential.create({
          data: {
            userId: membership.userId,
            passwordHash,
            pinLookupHash: lookup,
            authProvider: 'email',
          },
        });
      }

      await tx.authSession.updateMany({
        where: { userId: membership.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      await tx.auditEvent.create({
        data: {
          tenantId: context.tenantId!,
          branchId: workingBranchId,
          actorUserId: context.userId,
          actorStaffMembershipId: context.staffMembershipId,
          actorRestaurantRole: context.roleCode,
          action: 'STAFF_PIN_RESET',
          entityType: 'STAFF_MEMBERSHIP',
          entityId: membershipId,
          reason: `PIN reset for ${membership.employeeDisplayName}`,
        },
      });
    });

    const member = await this.loadStaffMember(
      context,
      membershipId,
      workingBranchId,
    );
    return { data: this.toStaffDto(member) };
  }

  async resetStaffPassword(
    userId: string,
    membershipId: string,
    dto: ResetAdminStaffPasswordDto,
  ): Promise<AdminStaffMemberResponseDto> {
    const context = await this.requireAdmin(userId);
    await this.requireTenantStaffAccess(context, membershipId);
    const workingBranchId = await this.resolveMembershipBranchId(
      context,
      membershipId,
    );
    const password = dto.password?.trim();
    if (!password) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { password: 'Password cannot be empty.' },
      });
    }
    const strongErr = validateStrongPassword(password);
    if (strongErr) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { password: strongErr },
      });
    }

    const membership = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
      },
      include: { user: true },
    });
    if (!membership) {
      throw new NotFoundException('Staff member not found');
    }

    const passwordHash = await bcrypt.hash(password.slice(0, 72), 10);

    await this.prisma.$transaction(async (tx) => {
      const existingCred = await tx.userCredential.findUnique({
        where: { userId: membership.userId },
      });

      if (existingCred) {
        await tx.userCredential.update({
          where: { userId: membership.userId },
          data: { passwordHash },
        });
      } else {
        await tx.userCredential.create({
          data: {
            userId: membership.userId,
            passwordHash,
            authProvider: 'email',
          },
        });
      }

      await tx.authSession.updateMany({
        where: { userId: membership.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      await tx.auditEvent.create({
        data: {
          tenantId: context.tenantId!,
          branchId: workingBranchId,
          actorUserId: context.userId,
          actorStaffMembershipId: context.staffMembershipId,
          actorRestaurantRole: context.roleCode,
          action: 'STAFF_PASSWORD_RESET',
          entityType: 'STAFF_MEMBERSHIP',
          entityId: membershipId,
          reason: `Password reset for ${membership.employeeDisplayName}`,
        },
      });
    });

    const member = await this.loadStaffMember(
      context,
      membershipId,
      workingBranchId,
    );
    return { data: this.toStaffDto(member) };
  }

  private toShiftDto(shift: {
    id: string;
    name: string;
    startLocalTime: Date;
    endLocalTime: Date;
    graceMinutes: number;
    status: string;
  }): AdminShiftDefinitionDto {
    return {
      id: shift.id,
      name: shift.name,
      startLocalTime: formatTime(shift.startLocalTime),
      endLocalTime: formatTime(shift.endLocalTime),
      graceMinutes: shift.graceMinutes,
      status: shift.status,
    };
  }

  private resolveRoleCode(role: string): string {
    const mapped = UI_ROLE_TO_CODE[role] || UI_ROLE_TO_CODE[role.toLowerCase()];
    if (!mapped) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { role: 'invalid' },
      });
    }
    return mapped;
  }

  private async resolveStationId(
    context: AuthContextDto,
    preparationStationId?: string,
    stationCode?: string,
    branchId?: string,
  ): Promise<string | null> {
    const targetBranchId = branchId || context.branchId!;
    if (preparationStationId) {
      const station = await this.prisma.preparationStation.findFirst({
        where: {
          id: preparationStationId,
          branchId: targetBranchId,
          status: 'ACTIVE',
        },
      });
      if (!station) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { preparationStationId: 'invalid' },
        });
      }
      return station.id;
    }
    if (stationCode) {
      const station = await this.prisma.preparationStation.findFirst({
        where: {
          branchId: targetBranchId,
          code: { equals: stationCode.trim(), mode: 'insensitive' },
          status: 'ACTIVE',
        },
      });
      if (!station) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { stationCode: 'invalid' },
        });
      }
      return station.id;
    }
    const fallback = await this.prisma.preparationStation.findFirst({
      where: { branchId: targetBranchId, status: 'ACTIVE' },
      orderBy: { sortOrder: 'asc' },
    });
    return fallback?.id ?? null;
  }

  private async loadStaffMember(
    context: AuthContextDto,
    membershipId: string,
    branchId?: string,
  ) {
    const targetBranchId = branchId || context.branchId!;
    const member = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
      },
      include: {
        user: {
          include: {
            credential: true,
            photo: { select: { id: true, path: true } },
          },
        },
        roleAssignments: {
          where: { status: 'ACTIVE' },
          include: { role: true },
          orderBy: { grantedAt: 'desc' },
          take: 1,
        },
        branchAssignments: {
          where: { status: 'ACTIVE' },
          include: {
            branch: { select: { id: true, name: true } },
          },
          orderBy: { assignedAt: 'asc' },
        },
        stationAssignments: {
          where: {
            status: 'ACTIVE',
            branchId: targetBranchId,
            releasedAt: null,
          },
          include: { station: true },
          orderBy: { assignedAt: 'desc' },
          take: 1,
        },
        shiftTableCoverages: {
          where: { branchId: targetBranchId },
          include: {
            shiftDefinition: true,
            table: { include: { location: true } },
          },
        },
        dayShifts: {
          include: { shiftDefinition: true },
          orderBy: { dayCode: 'asc' },
        },
        shiftAssignments: {
          where: {
            status: 'SCHEDULED',
            branchId: targetBranchId,
          },
          include: { definition: true },
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
    });
    if (!member) {
      throw new NotFoundException('Staff member not found.');
    }
    return member;
  }

  private async replaceStaffDayShifts(
    tx: Prisma.TransactionClient,
    tenantId: string,
    membershipId: string,
    branchId: string,
    planned: DayShiftInput[],
    roleId: number | null,
  ) {
    const uniqueShiftIds = [
      ...new Set(planned.map((row) => row.shiftDefinitionId)),
    ];
    if (uniqueShiftIds.length > 0) {
      const shifts = await tx.shiftDefinition.findMany({
        where: {
          id: { in: uniqueShiftIds },
          branchId,
          status: 'ACTIVE',
        },
      });
      if (shifts.length !== uniqueShiftIds.length) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { dayShifts: 'invalid_shift' },
          message: 'One or more shift windows are invalid for this branch.',
        });
      }
    }

    await tx.staffDayShift.deleteMany({
      where: { staffMembershipId: membershipId },
    });

    if (planned.length > 0) {
      await tx.staffDayShift.createMany({
        data: planned.map((row) => ({
          tenantId,
          staffMembershipId: membershipId,
          dayCode: row.dayCode,
          shiftDefinitionId: row.shiftDefinitionId,
        })),
      });
    }

    await tx.tenantStaffMembership.update({
      where: { id: membershipId },
      data: {
        workingDays: planned.map((row) => row.dayCode),
      },
    });

    await tx.shiftAssignment.updateMany({
      where: {
        staffMembershipId: membershipId,
        branchId,
        status: 'SCHEDULED',
      },
      data: { status: 'CANCELLED' },
    });

    // Clean up any table coverages for this waiter on days or shifts they are no longer scheduled for
    const existingCoverages = await tx.diningTableShiftCoverage.findMany({
      where: { waiterMembershipId: membershipId },
      select: { id: true, dayCode: true, shiftDefinitionId: true },
    });
    const orphanCoverageIds = existingCoverages
      .filter(
        (c) =>
          !planned.some(
            (p) =>
              p.dayCode === c.dayCode &&
              p.shiftDefinitionId === c.shiftDefinitionId,
          ),
      )
      .map((c) => c.id);
    if (orphanCoverageIds.length > 0) {
      await tx.diningTableShiftCoverage.deleteMany({
        where: { id: { in: orphanCoverageIds } },
      });
    }

    if (uniqueShiftIds.length === 0) {
      return;
    }

    const shiftDefs = await tx.shiftDefinition.findMany({
      where: { id: { in: uniqueShiftIds } },
    });

    for (const shiftDef of shiftDefs) {
      const { startAt, endAt } = computeShiftWindowDates(
        shiftDef.startLocalTime,
        shiftDef.endLocalTime,
      );
      await tx.shiftAssignment.create({
        data: {
          tenantId,
          branchId,
          staffMembershipId: membershipId,
          shiftDefinitionId: shiftDef.id,
          roleId,
          scheduledStartAt: startAt,
          scheduledEndAt: endAt,
          graceMinutes: shiftDef.graceMinutes,
          status: 'SCHEDULED',
        },
      });
    }
  }

  private async requireWaiter(
    context: AuthContextDto,
    membershipId: string,
    branchId?: string,
  ) {
    const targetBranchId = branchId || context.branchId!;
    const waiter = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: { branchId: targetBranchId, status: 'ACTIVE' },
        },
        roleAssignments: {
          some: { status: 'ACTIVE', role: { code: 'WAITER' } },
        },
      },
    });
    if (!waiter) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { waiterMembershipId: 'invalid' },
      });
    }
    return waiter;
  }

  private async resolveStaffScope(
    context: AuthContextDto,
    opts?: { scope?: string; branchId?: string },
  ): Promise<{ branchIds: string[]; scopeAll: boolean }> {
    const isOwner = context.roleCode === 'OWNER_ADMIN';
    if (isOwner && opts?.branchId) {
      const branch = await this.prisma.branch.findFirst({
        where: {
          id: opts.branchId,
          tenantId: context.tenantId!,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (!branch) {
        throw new NotFoundException('Branch not found.');
      }
      return { branchIds: [branch.id], scopeAll: false };
    }

    const scopeAll =
      isOwner && String(opts?.scope || '').toLowerCase() === 'all';
    if (scopeAll) {
      const branches = await this.prisma.branch.findMany({
        where: { tenantId: context.tenantId!, status: 'ACTIVE' },
        select: { id: true },
      });
      return {
        branchIds: branches.map((branch) => branch.id),
        scopeAll: true,
      };
    }

    return { branchIds: [context.branchId!], scopeAll: false };
  }

  private async resolveCreateBranchId(
    context: AuthContextDto,
    branchId?: string,
  ): Promise<string> {
    if (!branchId || context.roleCode !== 'OWNER_ADMIN') {
      return context.branchId!;
    }
    const branch = await this.prisma.branch.findFirst({
      where: {
        id: branchId,
        tenantId: context.tenantId!,
        status: 'ACTIVE',
      },
      select: { id: true },
    });
    if (!branch) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { branchId: 'invalid' },
      });
    }
    return branch.id;
  }

  private async resolveMembershipBranchId(
    context: AuthContextDto,
    membershipId: string,
  ): Promise<string> {
    if (context.roleCode !== 'OWNER_ADMIN') {
      return context.branchId!;
    }
    const assignment = await this.prisma.branchStaffAssignment.findFirst({
      where: {
        staffMembershipId: membershipId,
        status: 'ACTIVE',
        branch: { tenantId: context.tenantId! },
      },
      select: { branchId: true },
      orderBy: { assignedAt: 'asc' },
    });
    return assignment?.branchId ?? context.branchId!;
  }

  private async requireTenantStaffAccess(
    context: AuthContextDto,
    membershipId: string,
  ): Promise<void> {
    if (context.roleCode === 'OWNER_ADMIN') {
      const membership = await this.prisma.tenantStaffMembership.findFirst({
        where: {
          id: membershipId,
          tenantId: context.tenantId!,
        },
        select: { id: true },
      });
      if (!membership) {
        throw new NotFoundException('Staff member not found.');
      }
      return;
    }

    const membership = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        branchAssignments: {
          some: { branchId: context.branchId!, status: 'ACTIVE' },
        },
      },
      select: { id: true },
    });
    if (!membership) {
      throw new NotFoundException('Staff member not found.');
    }
  }

  private async verifyPinUniqueInTenant(
    tenantId: string,
    pin: string,
    excludeUserId?: string,
  ): Promise<void> {
    const trimmedPin = pin.trim();
    if (!trimmedPin) return;

    const lookup = pinLookupHash(trimmedPin);
    const conflictMessage = (staffName: string) =>
      `This PIN is already in use by ${staffName} in this restaurant. Please choose a different PIN.`;

    // Fast path: indexed fingerprint.
    const byLookup = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        tenantId,
        status: 'ACTIVE',
        ...(excludeUserId ? { userId: { not: excludeUserId } } : {}),
        user: {
          credential: { is: { pinLookupHash: lookup } },
        },
      },
      include: { user: true },
    });
    if (byLookup) {
      throw new ConflictException({
        status: 409,
        errors: { pin: 'already_exists' },
        message: conflictMessage(
          byLookup.employeeDisplayName ||
            byLookup.user.displayName ||
            'another staff member',
        ),
      });
    }

    // Legacy: only credentials without pinLookupHash (bounded).
    const legacy = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        ...(excludeUserId ? { userId: { not: excludeUserId } } : {}),
        user: {
          credential: { is: { pinLookupHash: null } },
        },
      },
      include: {
        user: { include: { credential: true } },
      },
      take: 64,
    });

    for (const membership of legacy) {
      const hash = membership.user.credential?.passwordHash;
      if (!hash) continue;
      const isMatch = await bcrypt.compare(trimmedPin, hash);
      if (isMatch) {
        throw new ConflictException({
          status: 409,
          errors: { pin: 'already_exists' },
          message: conflictMessage(
            membership.employeeDisplayName ||
              membership.user.displayName ||
              'another staff member',
          ),
        });
      }
    }
  }

  private async isCentralWarehouseActive(tenantId: string): Promise<boolean> {
    const [ent, main] = await Promise.all([
      this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId,
          entitlementKey: 'TENANT_PROFILE',
          effectiveTo: null,
        },
        select: { valueJson: true },
      }),
      this.prisma.inventoryLocation.findFirst({
        where: {
          tenantId,
          type: 'MAIN_WAREHOUSE',
          status: 'ACTIVE',
        },
        select: { id: true },
      }),
    ]);
    if (!main) return false;
    const val = ent?.valueJson;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return (val as Record<string, unknown>).featureCentralWarehouse !== false;
    }
    return true;
  }

  private async ensureFnbManagerRole(db: Prisma.TransactionClient | PrismaService) {
    const role = await db.restaurantRole.upsert({
      where: { code: 'FNB_MANAGER' },
      update: {},
      create: { id: 12, code: 'FNB_MANAGER', name: 'F&B Manager' },
    });
    const codes = SYSTEM_ROLE_PERMISSIONS.FNB_MANAGER;
    if (Array.isArray(codes) && codes.length > 0) {
      const perms = await db.permission.findMany({
        where: { code: { in: codes } },
        select: { id: true },
      });
      if (perms.length > 0) {
        await db.rolePermission.createMany({
          data: perms.map((p) => ({
            roleId: role.id,
            permissionId: p.id,
            allowed: true,
          })),
          skipDuplicates: true,
        });
      }
      // Cost view is grant-only — strip from role kit if still linked.
      const costPerm = await db.permission.findFirst({
        where: { code: 'inventory.view_cost' },
        select: { id: true },
      });
      if (costPerm) {
        await db.rolePermission.deleteMany({
          where: { roleId: role.id, permissionId: costPerm.id },
        });
      }
    }
    return role;
  }

  private async ensurePurchaserRole(
    db: Prisma.TransactionClient | PrismaService,
  ) {
    const role = await db.restaurantRole.upsert({
      where: { code: 'PURCHASER' },
      update: {},
      create: { id: 13, code: 'PURCHASER', name: 'Purchaser' },
    });
    const codes = SYSTEM_ROLE_PERMISSIONS.PURCHASER;
    if (Array.isArray(codes) && codes.length > 0) {
      const perms = await db.permission.findMany({
        where: { code: { in: codes } },
        select: { id: true },
      });
      if (perms.length > 0) {
        await db.rolePermission.createMany({
          data: perms.map((p) => ({
            roleId: role.id,
            permissionId: p.id,
            allowed: true,
          })),
          skipDuplicates: true,
        });
      }
    }
    return role;
  }

  private assertCanAssignRole(actorRole: string, targetRole: string): void {
    if (actorRole === 'MANAGER' && targetRole === 'OWNER_ADMIN') {
      throw new ForbiddenException({
        status: 403,
        errors: { role: 'owner_forbidden' },
        message:
          'Managers cannot create or promote staff to Owner. Owners are created by platform super-admin only.',
      });
    }
    if (actorRole === 'MANAGER' && targetRole === 'MANAGER') {
      throw new ForbiddenException({
        status: 403,
        errors: { role: 'manager_forbidden' },
        message:
          'Managers cannot create other managers. Branch managers are created when a branch is set up.',
      });
    }
  }

  private async requireAdmin(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Staff',
      'Staff coverage is for managers.',
    );
    return context;
  }

  /** Manager always; supervisor/cashier only when branch assign-tables grant is on. */
  private async requireCoverageActor(
    userId: string,
  ): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    const grants = await loadFloorGrants(
      this.prisma,
      context.tenantId,
      context.branchId,
    );
    if (actorMayAssignTables(context.roleCode, grants)) {
      return context;
    }
    this.casl.assertCan(
      context,
      'manage',
      'Staff',
      'Table assignment is for managers (or granted cashier/supervisor).',
    );
    return context;
  }

  private async ensureSupervisorRole(
    db: Prisma.TransactionClient | PrismaService,
  ) {
    const role = await db.restaurantRole.upsert({
      where: { code: 'SUPERVISOR' },
      update: {},
      create: { id: 14, code: 'SUPERVISOR', name: 'Supervisor' },
    });
    const codes = SYSTEM_ROLE_PERMISSIONS.SUPERVISOR;
    if (Array.isArray(codes) && codes.length > 0) {
      const perms = await db.permission.findMany({
        where: { code: { in: codes } },
        select: { id: true },
      });
      if (perms.length > 0) {
        await db.rolePermission.createMany({
          data: perms.map((p) => ({
            roleId: role.id,
            permissionId: p.id,
            allowed: true,
          })),
          skipDuplicates: true,
        });
      }
    }
    return role;
  }
}

/** Accepts "HH:mm" or "HH:mm:ss" (browsers often send seconds). */
function parseHm(hhmm: string): { hours: number; minutes: number } {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(hhmm ?? '').trim());
  if (!match) {
    throw new UnprocessableEntityException({
      status: 422,
      errors: { time: 'Time must be HH:mm' },
    });
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    throw new UnprocessableEntityException({
      status: 422,
      errors: { time: 'Time must be HH:mm' },
    });
  }
  return { hours, minutes };
}

function timeToDate(hhmm: string): Date {
  const { hours, minutes } = parseHm(hhmm);
  return new Date(Date.UTC(1970, 0, 1, hours, minutes, 0));
}

function formatTime(value: Date | string): string {
  if (typeof value === 'string') {
    const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
    if (match) {
      return `${match[1].padStart(2, '0')}:${match[2]}`;
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  const hours = date.getUTCHours().toString().padStart(2, '0');
  const minutes = date.getUTCMinutes().toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}

function computeShiftWindowDates(
  startLocalTime: Date,
  endLocalTime: Date,
): { startAt: Date; endAt: Date } {
  const now = new Date();
  const startH = startLocalTime.getUTCHours();
  const startM = startLocalTime.getUTCMinutes();
  const endH = endLocalTime.getUTCHours();
  const endM = endLocalTime.getUTCMinutes();

  const startAt = new Date(now);
  startAt.setUTCHours(startH, startM, 0, 0);

  const endAt = new Date(now);
  endAt.setUTCHours(endH, endM, 0, 0);

  if (endAt <= startAt) {
    // Overnight shift spans to the next day
    endAt.setUTCDate(endAt.getUTCDate() + 1);
  }
  return { startAt, endAt };
}
