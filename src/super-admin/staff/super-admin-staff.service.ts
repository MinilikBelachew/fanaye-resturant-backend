import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  CreatePlatformStaffDto,
  ListPlatformStaffQueryDto,
  PlatformStaffListResponseDto,
  PlatformStaffMemberDto,
  ResetPlatformStaffPasswordDto,
  ResetPlatformStaffPinDto,
  SuspendPlatformStaffDto,
} from '../dto/super-admin-dashboard.dto';
import {
  upsertUserPassword,
} from '../shared/super-admin-credentials';
import bcrypt from 'bcryptjs';
import { pinLookupHash } from '../../auth/pin-lookup.util';
const UI_ROLE_MAP: Record<string, string> = {
  "waiter": "WAITER",
  "manager": "MANAGER",
  "cashier": "CASHIER",
  "owner": "OWNER_ADMIN",
  "kitchen": "STATION_OPERATOR",
  "barista": "STATION_OPERATOR",
  "cakes": "STATION_OPERATOR",
  "soft_drinks": "STATION_OPERATOR",
  "dispatcher": "DISPATCHER",
  "WAITER": "WAITER",
  "MANAGER": "MANAGER",
  "CASHIER": "CASHIER",
  "OWNER_ADMIN": "OWNER_ADMIN",
  "STATION_OPERATOR": "STATION_OPERATOR",
  "DISPATCHER": "DISPATCHER"
};

@Injectable()
export class SuperAdminStaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async listPlatformStaff(
    userId: string,
    query?: ListPlatformStaffQueryDto,
  ): Promise<PlatformStaffListResponseDto> {
    if (userId !== 'system') {
      await this.access.verifySuperAdminAccess(userId);
    }

    const page = Math.max(Number(query?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query?.limit) || 20, 1), 100);
    const search = query?.search?.trim();
    const tenantId = query?.tenantId?.trim();
    const branchId = query?.branchId?.trim();
    const role = query?.role?.trim();
    const status = query?.status?.trim()?.toUpperCase();
    const sortOrder = query?.sortOrder === 'asc' ? 'asc' : 'desc';

    const whereClause: Prisma.TenantStaffMembershipWhereInput = {};

    if (tenantId) {
      whereClause.tenantId = tenantId;
    }

    if (branchId) {
      whereClause.branchAssignments = {
        some: {
          branchId,
          status: 'ACTIVE',
        },
      };
    }

    if (status) {
      if (status === 'ACTIVE') {
        whereClause.status = 'ACTIVE';
        whereClause.user = { accountStatus: 'ACTIVE' };
      } else if (status === 'SUSPENDED' || status === 'INACTIVE') {
        whereClause.OR = [
          { status: 'INACTIVE' },
          { user: { accountStatus: 'SUSPENDED' } },
        ];
      }
    }

    if (role) {
      const normalizedRole =
        UI_ROLE_MAP[role] ||
        UI_ROLE_MAP[role.toLowerCase()] ||
        role.toUpperCase();
      whereClause.roleAssignments = {
        some: {
          status: 'ACTIVE',
          role: {
            code: {
              equals: normalizedRole,
              mode: 'insensitive',
            },
          },
        },
      };
    }

    if (search) {
      const searchConditions: Prisma.TenantStaffMembershipWhereInput[] = [
        { employeeDisplayName: { contains: search, mode: 'insensitive' } },
        { user: { displayName: { contains: search, mode: 'insensitive' } } },
        { user: { email: { contains: search, mode: 'insensitive' } } },
        { user: { phone: { contains: search, mode: 'insensitive' } } },
        { tenant: { displayName: { contains: search, mode: 'insensitive' } } },
        { tenant: { legalName: { contains: search, mode: 'insensitive' } } },
        {
          branchAssignments: {
            some: {
              status: 'ACTIVE',
              branch: { name: { contains: search, mode: 'insensitive' } },
            },
          },
        },
      ];

      if (whereClause.OR) {
        whereClause.AND = [{ OR: whereClause.OR }, { OR: searchConditions }];
        delete whereClause.OR;
      } else {
        whereClause.OR = searchConditions;
      }
    }

    const total = await this.prisma.tenantStaffMembership.count({
      where: whereClause,
    });
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const skip = (page - 1) * limit;

    const memberships = await this.prisma.tenantStaffMembership.findMany({
      where: whereClause,
      include: {
        tenant: true,
        user: {
          include: {
            credential: true,
            photo: true,
            sessions: {
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        },
        roleAssignments: {
          where: { status: 'ACTIVE' },
          include: { role: true },
        },
        branchAssignments: {
          where: { status: 'ACTIVE' },
          include: { branch: { select: { id: true, name: true } } },
        },
      },
      orderBy: [{ createdAt: sortOrder }, { id: sortOrder }],
      skip,
      take: limit,
    });

    const data: PlatformStaffMemberDto[] = memberships.map((m) => {
      const assignedRoles = m.roleAssignments.map((r) => r.role.code);
      const roles = assignedRoles.length > 0 ? assignedRoles : ['STAFF'];

      return {
        membershipId: m.id,
        userId: m.userId,
        displayName: m.employeeDisplayName || m.user.displayName,
        email: m.user.email ?? undefined,
        phone: m.user.phone ?? undefined,
        tenantId: m.tenantId,
        tenantName: m.tenant.displayName || m.tenant.legalName || 'Tenant',
        branches: m.branchAssignments.map((assignment) => ({
          id: assignment.branch.id,
          name: assignment.branch.name,
        })),
        roles,
        accountStatus: m.user.accountStatus,
        membershipStatus: m.status,
        lastLoginAt: m.user.sessions[0]?.createdAt?.toISOString() ?? null,
        hasPassword: Boolean(m.user.credential?.passwordHash),
        hasPin: Boolean(m.user.credential?.passwordHash),
        photoUrl: m.user.photo?.path || null,
      };
    });

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  private async getStaffMemberDto(
    membershipId: string,
  ): Promise<PlatformStaffMemberDto> {
    const membership = await this.prisma.tenantStaffMembership.findUnique({
      where: { id: membershipId },
      include: {
        tenant: true,
        user: {
          include: {
            credential: true,
            photo: true,
            sessions: {
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        },
        roleAssignments: {
          where: { status: 'ACTIVE' },
          include: { role: true },
        },
        branchAssignments: {
          where: { status: 'ACTIVE' },
          include: { branch: { select: { id: true, name: true } } },
        },
      },
    });

    if (!membership) {
      throw new UnauthorizedException('Staff member not found');
    }

    const assignedRoles = membership.roleAssignments.map((r) => r.role.code);
    const roles = assignedRoles.length > 0 ? assignedRoles : ['STAFF'];

    return {
      membershipId: membership.id,
      userId: membership.userId,
      displayName:
        membership.employeeDisplayName || membership.user.displayName,
      email: membership.user.email ?? undefined,
      phone: membership.user.phone ?? undefined,
      tenantId: membership.tenantId,
      tenantName:
        membership.tenant.displayName ||
        membership.tenant.legalName ||
        'Tenant',
      branches: membership.branchAssignments.map((assignment) => ({
        id: assignment.branch.id,
        name: assignment.branch.name,
      })),
      roles,
      accountStatus: membership.user.accountStatus,
      membershipStatus: membership.status,
      lastLoginAt:
        membership.user.sessions[0]?.createdAt?.toISOString() ?? null,
      hasPassword: Boolean(membership.user.credential?.passwordHash),
      hasPin: Boolean(membership.user.credential?.passwordHash),
      photoUrl: membership.user.photo?.path || null,
    };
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
        message: conflictMessage(
          byLookup.employeeDisplayName ||
            byLookup.user.displayName ||
            'another staff member',
        ),
      });
    }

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
          message: conflictMessage(
            membership.employeeDisplayName ||
              membership.user.displayName ||
              'another staff member',
          ),
        });
      }
    }
  }

  async createPlatformStaff(
    userId: string,
    dto: CreatePlatformStaffDto,
  ): Promise<PlatformStaffMemberDto> {
    await this.access.verifySuperAdminAccess(userId);

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: dto.tenantId },
      include: {
        branches: { where: { status: 'ACTIVE' }, take: 1 },
      },
    });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    // Verify PIN uniqueness within this restaurant
    await this.verifyPinUniqueInTenant(dto.tenantId, dto.pin);

    if (dto.email?.trim()) {
      const existingEmail = await this.prisma.appUser.findFirst({
        where: { email: dto.email.trim().toLowerCase() },
      });
      if (existingEmail) {
        throw new ConflictException({
          status: 409,
          message: 'A user with this email address already exists.',
        });
      }
    }

    if (dto.phone?.trim()) {
      const existingPhone = await this.prisma.appUser.findFirst({
        where: { phone: dto.phone.trim() },
      });
      if (existingPhone) {
        throw new ConflictException({
          status: 409,
          message: 'A user with this phone number already exists.',
        });
      }
    }

    const roleCode =
      UI_ROLE_MAP[dto.role] ||
      UI_ROLE_MAP[dto.role?.toLowerCase()] ||
      dto.role?.toUpperCase() ||
      'WAITER';

    const roleRecord = await this.prisma.restaurantRole.findUnique({
      where: { code: roleCode },
    });
    if (!roleRecord) {
      throw new BadRequestException(`Role ${roleCode} does not exist.`);
    }

    const branchId = tenant.branches[0]?.id;
    const rawPin = dto.pin.trim();
    const passwordHash = await bcrypt.hash(rawPin.slice(0, 72), 10);
    const lookup = pinLookupHash(rawPin);

    const createdMembership = await this.prisma.$transaction(async (tx) => {
      const user = await tx.appUser.create({
        data: {
          displayName: dto.name.trim(),
          email: dto.email?.trim().toLowerCase() || null,
          phone: dto.phone?.trim() || null,
          accountStatus: 'ACTIVE',
        },
      });

      await tx.userCredential.create({
        data: {
          userId: user.id,
          passwordHash,
          pinLookupHash: lookup,
          authProvider: 'email',
        },
      });

      const membership = await tx.tenantStaffMembership.create({
        data: {
          tenantId: tenant.id,
          userId: user.id,
          employeeDisplayName: dto.name.trim(),
          status: 'ACTIVE',
        },
      });

      if (branchId) {
        await tx.branchStaffAssignment.create({
          data: {
            tenantId: tenant.id,
            branchId,
            staffMembershipId: membership.id,
            status: 'ACTIVE',
          },
        });

        await tx.staffRoleAssignment.create({
          data: {
            tenantId: tenant.id,
            branchId,
            staffMembershipId: membership.id,
            roleId: roleRecord.id,
            status: 'ACTIVE',
          },
        });

        if (dto.stationCode) {
          const station = await tx.preparationStation.findFirst({
            where: {
              branchId,
              code: dto.stationCode.toUpperCase(),
              status: 'ACTIVE',
            },
          });
          if (station) {
            await tx.stationStaffAssignment.create({
              data: {
                tenantId: tenant.id,
                branchId,
                staffMembershipId: membership.id,
                stationId: station.id,
                status: 'ACTIVE',
              },
            });
          }
        }
      }

      await tx.auditEvent.create({
        data: {
          tenantId: tenant.id,
          actorUserId: userId,
          action: 'STAFF_CREATED_BY_SUPER_ADMIN',
          entityType: 'STAFF_MEMBERSHIP',
          entityId: membership.id,
          reason: `Created staff ${dto.name.trim()} (${roleCode}) at ${tenant.displayName}`,
        },
      });

      return membership;
    });

    return this.getStaffMemberDto(createdMembership.id);
  }

  async resetPlatformStaffPin(
    userId: string,
    membershipId: string,
    dto: ResetPlatformStaffPinDto,
  ): Promise<PlatformStaffMemberDto> {
    await this.access.verifySuperAdminAccess(userId);

    const membership = await this.prisma.tenantStaffMembership.findUnique({
      where: { id: membershipId },
      include: { tenant: true },
    });
    if (!membership) {
      throw new UnauthorizedException('Staff member not found');
    }

    // Verify PIN uniqueness within this restaurant, excluding this staff member
    await this.verifyPinUniqueInTenant(
      membership.tenantId,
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
          tenantId: membership.tenantId,
          actorUserId: userId,
          action: 'STAFF_PIN_RESET',
          entityType: 'STAFF_MEMBERSHIP',
          entityId: membershipId,
          reason: `PIN reset for ${membership.employeeDisplayName} at ${membership.tenant.displayName}`,
        },
      });
    });

    return this.getStaffMemberDto(membershipId);
  }

  async suspendPlatformStaff(
    userId: string,
    membershipId: string,
    dto: SuspendPlatformStaffDto,
  ): Promise<PlatformStaffMemberDto> {
    await this.access.verifySuperAdminAccess(userId);

    const membership = await this.prisma.tenantStaffMembership.findUnique({
      where: { id: membershipId },
      include: { user: true, tenant: true },
    });
    if (!membership) {
      throw new UnauthorizedException('Staff member not found');
    }

    const nextAccount = dto.suspended ? 'SUSPENDED' : 'ACTIVE';
    const nextMembership = dto.suspended ? 'INACTIVE' : 'ACTIVE';

    await this.prisma.$transaction(async (tx) => {
      await tx.appUser.update({
        where: { id: membership.userId },
        data: { accountStatus: nextAccount },
      });
      await tx.tenantStaffMembership.update({
        where: { id: membershipId },
        data: {
          status: nextMembership,
          deactivatedAt: dto.suspended ? new Date() : null,
        },
      });

      if (dto.suspended) {
        await tx.authSession.updateMany({
          where: { userId: membership.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }

      await tx.auditEvent.create({
        data: {
          tenantId: membership.tenantId,
          actorUserId: userId,
          action: dto.suspended ? 'STAFF_SUSPENDED' : 'STAFF_REACTIVATED',
          entityType: 'STAFF_MEMBERSHIP',
          entityId: membershipId,
          reason: `${dto.suspended ? 'Suspended' : 'Reactivated'} ${membership.employeeDisplayName
            } at ${membership.tenant.displayName}`,
        },
      });
    });

    return this.getStaffMemberDto(membershipId);
  }

  async resetPlatformStaffPassword(
    userId: string,
    membershipId: string,
    dto: ResetPlatformStaffPasswordDto,
  ): Promise<PlatformStaffMemberDto> {
    await this.access.verifySuperAdminAccess(userId);

    const password = dto.password?.trim();
    if (!password || password.length < 6) {
      throw new BadRequestException('Password must be at least 6 characters.');
    }

    const membership = await this.prisma.tenantStaffMembership.findUnique({
      where: { id: membershipId },
      include: { tenant: true },
    });
    if (!membership) {
      throw new UnauthorizedException('Staff member not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await upsertUserPassword(tx, membership.userId, password);
      await tx.authSession.updateMany({
        where: { userId: membership.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await tx.auditEvent.create({
        data: {
          tenantId: membership.tenantId,
          actorUserId: userId,
          action: 'STAFF_PASSWORD_RESET',
          entityType: 'STAFF_MEMBERSHIP',
          entityId: membershipId,
          reason: `Password reset for ${membership.employeeDisplayName} at ${membership.tenant.displayName}`,
        },
      });
    });

    return this.getStaffMemberDto(membershipId);
  }
}
