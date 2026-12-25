import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import {
  businessDateUtc,
  businessDayCode,
  businessYmd,
  calendarMinutes,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../../common/business-date';
import {
  actorMayManageFloor,
  loadFloorGrants,
} from '../../common/floor-grants';
import {
  type BranchFloorSettings,
  loadBranchFloorSettings,
  resolveWaiterFloorAccess,
} from '../../common/waiter-floor-access';
import { BranchBusinessDay } from '../shared/floor-constants';

@Injectable()
export class FloorAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async assertMembershipPin(
    membershipId: string,
    pin: string | undefined,
    message: string,
  ) {
    const trimmed = String(pin ?? '').trim();
    if (!/^\d{4}$/.test(trimmed)) {
      throw new UnauthorizedException({
        status: 401,
        code: 'TARGET_WAITER_PIN_REQUIRED',
        message,
        errors: { targetWaiterPin: 'required' },
      });
    }
    const membership = await this.prisma.tenantStaffMembership.findFirst({
      where: { id: membershipId, status: 'ACTIVE' },
      include: { user: { include: { credential: true } } },
    });
    if (!membership?.user?.credential?.passwordHash) {
      throw new ForbiddenException(
        'Receiving waiter has no PIN configured.',
      );
    }
    const ok = await bcrypt.compare(
      trimmed,
      membership.user.credential.passwordHash,
    );
    if (!ok) {
      throw new UnauthorizedException({
        status: 401,
        code: 'TARGET_WAITER_PIN_INVALID',
        message: 'Invalid PIN for receiving waiter.',
        errors: { targetWaiterPin: 'invalid' },
      });
    }
  }

  async requireClockedInWaiter(
    branchId: string,
    membershipId: string,
  ): Promise<{ membershipId: string; shiftSessionId: string }> {
    const waiterRoles = ['WAITER', 'DISPATCHER'];
    const shift = await this.prisma.shiftSession.findFirst({
      where: {
        branchId,
        staffMembershipId: membershipId,
        clockOutAt: null,
        state: 'OPEN',
        membership: { status: 'ACTIVE' },
        OR: [
          { role: { code: { in: waiterRoles } } },
          {
            membership: {
              roleAssignments: {
                some: {
                  status: 'ACTIVE',
                  revokedAt: null,
                  role: { code: { in: waiterRoles } },
                },
              },
            },
          },
        ],
      },
      select: { id: true, staffMembershipId: true },
    });
    if (!shift) {
      throw new UnprocessableEntityException(
        'Target waiter must be clocked in on an open shift.',
      );
    }
    return {
      membershipId: shift.staffMembershipId,
      shiftSessionId: shift.id,
    };
  }

  async resolveCoverageWaiterOpenShift(
    branchId: string,
    tableId: string,
    timeZone: string,
  ): Promise<{ membershipId: string; shiftSessionId: string } | null> {
    const definitions = await this.prisma.shiftDefinition.findMany({
      where: { branchId, status: 'ACTIVE' },
      orderBy: { startLocalTime: 'asc' },
    });
    if (definitions.length === 0) return null;

    const day = await this.resolveBranchBusinessDay(branchId);
    let shiftDefinitionId: string | null = null;
    // Roster mirrors coverage across shifts — do not flip by clock window.
    if (day.waiterFloorMode !== 'ROSTER') {
      const minutes = calendarMinutes(day.now, timeZone || day.timeZone);
      for (const definition of definitions) {
        const start =
          definition.startLocalTime.getUTCHours() * 60 +
          definition.startLocalTime.getUTCMinutes();
        const end =
          definition.endLocalTime.getUTCHours() * 60 +
          definition.endLocalTime.getUTCMinutes();
        const inWindow =
          start <= end
            ? minutes >= start && minutes < end
            : minutes >= start || minutes < end;
        if (inWindow) {
          shiftDefinitionId = definition.id;
          break;
        }
      }
    }
    if (!shiftDefinitionId) shiftDefinitionId = definitions[0]?.id ?? null;
    if (!shiftDefinitionId) return null;

    const coverage = await this.prisma.diningTableShiftCoverage.findUnique({
      where: {
        diningTableId_shiftDefinitionId_dayCode: {
          diningTableId: tableId,
          shiftDefinitionId,
          dayCode: day.dayCode,
        },
      },
      select: { waiterMembershipId: true },
    });
    if (!coverage) return null;

    try {
      return await this.requireClockedInWaiter(
        branchId,
        coverage.waiterMembershipId,
      );
    } catch {
      return null;
    }
  }

  assertSessionTransferable(status: string) {
    if (status === 'CLOSED' || status === 'PAID') {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_TRANSFER_BLOCKED',
        errors: {
          session: 'Paid or closed tables cannot be moved or reassigned.',
        },
      });
    }
  }

  async assertCanManageSession(
    context: AuthContextDto,
    session: { primaryWaiterMembershipId: string },
  ) {
    const isOwner =
      session.primaryWaiterMembershipId === context.staffMembershipId;
    const isFloorManager = this.casl.can(context, 'manage', 'Floor');
    if (isOwner || isFloorManager) return;
    if (context.roleCode === 'SUPERVISOR' && context.tenantId && context.branchId) {
      const grants = await loadFloorGrants(
        this.prisma,
        context.tenantId,
        context.branchId,
      );
      if (actorMayManageFloor(context.roleCode, grants)) return;
    }
    throw new ForbiddenException(
      'Only the table owner or a manager can move or reassign this table.',
    );
  }

  async requireSessionActor(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (this.casl.can(context, 'manage', 'Floor')) {
      return context;
    }
    if (context.roleCode === 'SUPERVISOR') {
      const grants = await loadFloorGrants(
        this.prisma,
        context.tenantId!,
        context.branchId!,
      );
      if (!actorMayManageFloor(context.roleCode, grants)) {
        throw new ForbiddenException({
          status: 403,
          code: 'FLOOR_GRANT_REQUIRED',
          message:
            'Supervisor floor manage is off. Ask a manager to enable it.',
        });
      }
      return context;
    }
    if (context.roleCode !== 'WAITER' && context.roleCode !== 'DISPATCHER') {
      throw new ForbiddenException('Only a waiter or manager can do this.');
    }
    const { context: withSession } = await resolveWaiterFloorAccess(
      this.prisma,
      context,
    );
    return withSession;
  }

  async getBranchTimeZone(branchId?: string | null): Promise<string> {
    if (!branchId) return DEFAULT_BRANCH_TIMEZONE;
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true },
    });
    return branch?.timezone || DEFAULT_BRANCH_TIMEZONE;
  }

  async canWaiterOpenTable(
    context: AuthContextDto,
    tableId: string,
  ): Promise<boolean> {
    const day = await this.resolveBranchBusinessDay(context.branchId);
    const shiftDefinitionId = await this.resolveActiveShiftDefinitionId(
      context,
      day,
    );
    if (shiftDefinitionId) {
      const coverage = await this.prisma.diningTableShiftCoverage.findUnique({
        where: {
          diningTableId_shiftDefinitionId_dayCode: {
            diningTableId: tableId,
            shiftDefinitionId,
            dayCode: day.dayCode,
          },
        },
      });
      if (coverage) {
        return coverage.waiterMembershipId === context.staffMembershipId;
      }
    }
    return false;
  }

  async resolveActiveShiftDefinitionId(
    context: AuthContextDto,
    dayOrTimeZone: BranchBusinessDay | string = DEFAULT_BRANCH_TIMEZONE,
  ): Promise<string | null> {
    const day =
      typeof dayOrTimeZone === 'string'
        ? await this.resolveBranchBusinessDay(context.branchId)
        : dayOrTimeZone;
    const timeZone = day.timeZone;

    const definitions = await this.prisma.shiftDefinition.findMany({
      where: { branchId: context.branchId!, status: 'ACTIVE' },
      orderBy: { startLocalTime: 'asc' },
    });
    if (definitions.length === 0) return null;

    // Roster: coverage is day-based and mirrored across shifts. Prefer today's
    // day plan, else the first active definition — never flip mid-day by window.
    if (day.waiterFloorMode === 'ROSTER') {
      if (context.staffMembershipId) {
        const dayPlan = await this.prisma.staffDayShift.findFirst({
          where: {
            staffMembershipId: context.staffMembershipId,
            dayCode: day.dayCode,
          },
          select: { shiftDefinitionId: true },
          orderBy: { shiftDefinitionId: 'asc' },
        });
        if (dayPlan?.shiftDefinitionId) {
          return dayPlan.shiftDefinitionId;
        }
      }
      return definitions[0]?.id ?? null;
    }

    const now = day.now;
    const minutes = calendarMinutes(now, timeZone);
    const inWindowShiftIds = new Set<string>();
    for (const definition of definitions) {
      const start =
        definition.startLocalTime.getUTCHours() * 60 +
        definition.startLocalTime.getUTCMinutes();
      const end =
        definition.endLocalTime.getUTCHours() * 60 +
        definition.endLocalTime.getUTCMinutes();
      const inWindow =
        start <= end
          ? minutes >= start && minutes < end
          : minutes >= start || minutes < end;
      if (inWindow) {
        inWindowShiftIds.add(definition.id);
      }
    }
    const firstWindowShiftId = inWindowShiftIds.values().next().value ?? null;

    // Only honor the waiter's open ShiftSession if it is from today's business
    // day and its shift window is currently active (ignore stale/ended sessions).
    if (context.shiftSessionId) {
      const session = await this.prisma.shiftSession.findFirst({
        where: { id: context.shiftSessionId, branchId: context.branchId! },
        include: { assignment: true },
      });
      const sessionShiftId = session?.assignment?.shiftDefinitionId ?? null;
      const isTodaySession =
        session?.businessDate != null &&
        calendarYmd(session.businessDate, 'UTC') === day.ymd;
      if (
        isTodaySession &&
        sessionShiftId &&
        (inWindowShiftIds.size === 0 || inWindowShiftIds.has(sessionShiftId))
      ) {
        return sessionShiftId;
      }
    }

    if (context.staffMembershipId) {
      const dayPlans = await this.prisma.staffDayShift.findMany({
        where: {
          staffMembershipId: context.staffMembershipId,
          dayCode: day.dayCode,
        },
        select: { shiftDefinitionId: true },
      });
      const activeDayPlan = dayPlans.find((p) =>
        inWindowShiftIds.has(p.shiftDefinitionId),
      );
      if (activeDayPlan) {
        return activeDayPlan.shiftDefinitionId;
      }
      if (!firstWindowShiftId && dayPlans[0]?.shiftDefinitionId) {
        return dayPlans[0].shiftDefinitionId;
      }
    }

    return firstWindowShiftId ?? definitions[0]?.id ?? null;
  }


  async resolveBranchBusinessDay(
    branchId: string | null | undefined,
    now = new Date(),
  ): Promise<BranchBusinessDay> {
    const floor: BranchFloorSettings | null = branchId
      ? await loadBranchFloorSettings(this.prisma, branchId)
      : null;
    const timeZone = floor?.timezone || DEFAULT_BRANCH_TIMEZONE;
    const cutoffHour = floor?.businessDayCutoffHour ?? 0;
    return {
      now,
      timeZone,
      cutoffHour,
      dayCode: businessDayCode(now, timeZone, cutoffHour),
      ymd: businessYmd(now, timeZone, cutoffHour),
      businessDate: businessDateUtc(now, timeZone, cutoffHour),
      waiterFloorMode: floor?.waiterFloorMode ?? 'SHIFT',
    };
  }

  async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  async requireWaiterOnShift(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    // Runtime: only WAITER/DISPATCHER open tables (not manager manage Floor).
    if (context.roleCode !== 'WAITER' && context.roleCode !== 'DISPATCHER') {
      throw new ForbiddenException('Only a waiter can take a table.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Table',
      'Only a waiter can take a table.',
    );
    const { context: withSession } = await resolveWaiterFloorAccess(
      this.prisma,
      context,
    );
    return withSession;
  }

  async requireDispatcherOnShift(
    userId: string,
  ): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (context.roleCode !== 'DISPATCHER') {
      throw new ForbiddenException('Call pickup board is for dispatchers.');
    }
    const { context: withSession } = await resolveWaiterFloorAccess(
      this.prisma,
      context,
    );
    return withSession;
  }
}
