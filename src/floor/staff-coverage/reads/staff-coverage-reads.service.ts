import { Injectable, NotFoundException } from '@nestjs/common';
import { businessDayCode } from '../../../common/business-date';
import { loadBranchFloorSettings } from '../../../common/waiter-floor-access';
import { PrismaService } from '../../../database/prisma.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import {
  AdminShiftDefinitionListResponseDto,
  AdminShiftFloorResponseDto,
  AdminStaffDetailResponseDto,
  AdminStaffListResponseDto,
} from '../../dto/staff-coverage-response.dto';
import { StaffCoverageAccessService } from '../access/staff-coverage-access.service';
import {
  formatTime,
  hrFieldsFromMember,
  toShiftDto,
  toStaffDto,
} from '../shared/staff-coverage-format';

@Injectable()
export class StaffCoverageReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StaffCoverageAccessService,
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
    const context = await this.access.requireCoverageActor(userId);
    const { branchIds, scopeAll } = await this.access.resolveStaffScope(context, opts);
    const centralStoreActive =
      scopeAll && context.tenantId
        ? await this.access.isCentralWarehouseActive(context.tenantId)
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
      data: memberships.map((member) => toStaffDto(member)),
      shifts: shifts.map((shift) => toShiftDto(shift)),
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
    const context = await this.access.requireAdmin(userId);
    await this.access.requireTenantStaffAccess(context, membershipId);
    const workingBranchId = await this.access.resolveMembershipBranchId(
      context,
      membershipId,
    );

    const member = await this.loadStaffMember(
      context,
      membershipId,
      workingBranchId,
    );
    const base = toStaffDto(member);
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
        ...hrFieldsFromMember(member as Record<string, unknown>),
      },
    };
  }

  async listShifts(
    userId: string,
  ): Promise<AdminShiftDefinitionListResponseDto> {
    const context = await this.access.requireCoverageActor(userId);
    const shifts = await this.prisma.shiftDefinition.findMany({
      where: { branchId: context.branchId!, status: 'ACTIVE' },
      orderBy: { startLocalTime: 'asc' },
    });
    return { data: shifts.map((shift) => toShiftDto(shift)) };
  }

  async shiftFloor(
    userId: string,
    shiftDefinitionId: string,
    dayCode?: string,
  ): Promise<AdminShiftFloorResponseDto> {
    const context = await this.access.requireCoverageActor(userId);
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

  async loadStaffMember(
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
}
