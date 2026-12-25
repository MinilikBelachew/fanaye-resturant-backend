import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { SYSTEM_ROLE_PERMISSIONS } from '../../../backup/system-roles.constants';
import { PrismaService } from '../../../database/prisma.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import { pinLookupHash } from '../../../auth/pin-lookup.util';
import {
  CreateAdminStaffDto,
  ResetAdminStaffPasswordDto,
  ResetAdminStaffPinDto,
  UpdateAdminStaffDto,
} from '../../dto/staff-coverage.dto';
import { AdminStaffMemberResponseDto } from '../../dto/staff-coverage-response.dto';
import { StaffCoverageAccessService } from '../access/staff-coverage-access.service';
import { StaffCoverageReadsService } from '../reads/staff-coverage-reads.service';
import { StaffCoverageTablesService } from '../tables/staff-coverage-tables.service';
import {
  UI_ROLE_TO_STATION_CODE,
  DayShiftInput,
} from '../shared/staff-coverage-constants';
import {
  buildHrPatch,
  computeShiftWindowDates,
  dayShiftsFromLegacy,
  normalizeExplicitDayShifts,
  normalizeWorkingDays,
  resolveRoleCode,
  toStaffDto,
  validateStrongPassword,
} from '../shared/staff-coverage-format';

@Injectable()
export class StaffCoverageStaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StaffCoverageAccessService,
    private readonly reads: StaffCoverageReadsService,
    private readonly tables: StaffCoverageTablesService,
  ) {}

  async createStaff(
    userId: string,
    dto: CreateAdminStaffDto,
  ): Promise<AdminStaffMemberResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const roleCode = resolveRoleCode(dto.role);
    this.access.assertCanAssignRole(context.roleCode, roleCode);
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

    const targetBranchId = await this.access.resolveCreateBranchId(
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
      await this.access.verifyPinUniqueInTenant(context.tenantId!, rawPin);
      passwordHash = await bcrypt.hash(rawPin.slice(0, 72), 10);
      credentialPinLookup = pinLookupHash(rawPin);
    }

    const centralStoreActive =
      roleCode === 'STORE_MANAGER' || roleCode === 'PURCHASER'
        ? await this.access.isCentralWarehouseActive(context.tenantId!)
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
          await this.tables.setWaiterCoverage(userId, membershipId, {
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
        await this.tables.setWaiterCoverage(userId, membershipId, {
          shiftDefinitionId: dto.shiftDefinitionId,
          tableIds: dto.tableIds,
          applyToAllDays: true,
        });
      }
    }

    const member = await this.reads.loadStaffMember(
      context,
      membershipId,
      targetBranchId,
    );
    return { data: toStaffDto(member) };
  }

  async updateStaff(
    userId: string,
    membershipId: string,
    dto: UpdateAdminStaffDto,
  ): Promise<AdminStaffMemberResponseDto> {
    const context = await this.access.requireAdmin(userId);
    await this.access.requireTenantStaffAccess(context, membershipId);
    const workingBranchId = await this.access.resolveMembershipBranchId(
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
      nextRoleCode = resolveRoleCode(dto.role);
      this.access.assertCanAssignRole(context.roleCode, nextRoleCode);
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
      await this.access.verifyPinUniqueInTenant(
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

      const hrPatch = buildHrPatch(dto);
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
        await this.tables.setWaiterCoverage(userId, membershipId, {
          shiftDefinitionId: coverage.shiftDefinitionId,
          tableIds: coverage.tableIds,
          dayCode: coverage.dayCode,
          applyToAllDays: coverage.applyToAllDays,
        });
      }
    }

    const member = await this.reads.loadStaffMember(
      context,
      membershipId,
      workingBranchId,
    );
    return { data: toStaffDto(member) };
  }

  async deleteStaff(
    userId: string,
    membershipId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.access.requireAdmin(userId);
    await this.access.requireTenantStaffAccess(context, membershipId);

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

  async resetStaffPin(
    userId: string,
    membershipId: string,
    dto: ResetAdminStaffPinDto,
  ): Promise<AdminStaffMemberResponseDto> {
    const context = await this.access.requireAdmin(userId);
    await this.access.requireTenantStaffAccess(context, membershipId);
    const workingBranchId = await this.access.resolveMembershipBranchId(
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

    await this.access.verifyPinUniqueInTenant(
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

    const member = await this.reads.loadStaffMember(
      context,
      membershipId,
      workingBranchId,
    );
    return { data: toStaffDto(member) };
  }

  async resetStaffPassword(
    userId: string,
    membershipId: string,
    dto: ResetAdminStaffPasswordDto,
  ): Promise<AdminStaffMemberResponseDto> {
    const context = await this.access.requireAdmin(userId);
    await this.access.requireTenantStaffAccess(context, membershipId);
    const workingBranchId = await this.access.resolveMembershipBranchId(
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

    const member = await this.reads.loadStaffMember(
      context,
      membershipId,
      workingBranchId,
    );
    return { data: toStaffDto(member) };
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
