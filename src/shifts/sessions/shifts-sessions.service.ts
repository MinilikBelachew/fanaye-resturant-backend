import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import {
  businessDateUtc,
  calendarDayCode,
  DEFAULT_BRANCH_TIMEZONE,
} from '../../common/business-date';
import { ClockInDto } from '../dto/clock-in.dto';
import { ClockOutDto } from '../dto/clock-out.dto';
import { CurrentShiftResponseDto } from '../dto/current-shift-response.dto';
import { ShiftsCashService } from '../cash/shifts-cash.service';
import { ShiftsReadsService } from '../reads/shifts-reads.service';
import {
  ClockInWindow,
  emptyClockInWindow,
} from '../shared/shifts-constants';
import {
  computeShiftWindowForDay,
  formatClockLabel,
} from '../shared/shifts-format';

@Injectable()
export class ShiftsSessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identityContext: IdentityContextService,
    private readonly reads: ShiftsReadsService,
    private readonly cash: ShiftsCashService,
  ) {}

  async clockIn(
    userId: string,
    dto: ClockInDto,
  ): Promise<CurrentShiftResponseDto> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.staffMembershipId || !context.tenantId || !context.branchId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }

    const current = await this.reads.getCurrent(userId);
    if (current.clockedIn) {
      return current;
    }

    const now = new Date();
    const window = await this.resolveClockInWindow(
      context.staffMembershipId,
      context.branchId,
      now,
      dto.shiftAssignmentId,
    );

    if (dto.shiftAssignmentId && !window.assignment) {
      throw new NotFoundException('Shift assignment not found.');
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId },
      select: { timezone: true },
    });
    const timeZone = branch?.timezone || DEFAULT_BRANCH_TIMEZONE;

    this.assertWithinClockInWindow(window, now, timeZone);
    // Guaranteed non-null after assertWithinClockInWindow
    const scheduledStartAt = window.startAt!;
    const scheduledEndAt = window.endAt!;

    const role = await this.prisma.staffRoleAssignment.findFirst({
      where: {
        staffMembershipId: context.staffMembershipId,
        status: 'ACTIVE',
        revokedAt: null,
      },
    });

    const roleId =
      dto.roleId ?? window.assignment?.roleId ?? role?.roleId ?? null;
    const businessDate = businessDateUtc(now, timeZone);

    let isCashierRole = context.roleCode === 'CASHIER';
    if (!isCashierRole && roleId) {
      const assignedRole = await this.prisma.restaurantRole.findUnique({
        where: { id: roleId },
      });
      if (assignedRole?.code === 'CASHIER') {
        isCashierRole = true;
      }
    }

    if (isCashierRole) {
      const activeCashierShift = await this.prisma.shiftSession.findFirst({
        where: {
          branchId: context.branchId,
          state: 'OPEN',
          clockOutAt: null,
          staffMembershipId: { not: context.staffMembershipId },
          OR: [
            { role: { code: 'CASHIER' } },
            { cashierSession: { status: 'OPEN' } },
          ],
        },
        include: {
          membership: {
            include: {
              user: { select: { displayName: true } },
            },
          },
        },
      });

      if (activeCashierShift) {
        const prevCashierName =
          activeCashierShift.membership?.user?.displayName || 'Another cashier';
        throw new ConflictException({
          status: 409,
          code: 'CASHIER_DRAWER_ALREADY_OPEN',
          message: `Cashier ${prevCashierName} has an open drawer and has not clocked out. Please ask a manager to close the previous shift.`,
          cashierName: prevCashierName,
        });
      }
    }

    const lateByMinutes = Math.max(
      0,
      Math.round((now.getTime() - scheduledStartAt.getTime()) / 60000),
    );

    try {
      await this.prisma.shiftSession.create({
        data: {
          tenantId: context.tenantId,
          branchId: context.branchId,
          shiftAssignmentId: window.assignment?.id ?? null,
          staffMembershipId: context.staffMembershipId,
          roleId,
          scheduledStartAtSnapshot: scheduledStartAt,
          scheduledEndAtSnapshot: scheduledEndAt,
          graceMinutesSnapshot: window.graceMinutes,
          clockInAt: now,
          lateByMinutes,
          state: 'OPEN',
          businessDate,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return this.reads.getCurrent(userId);
      }
      throw error;
    }

    const opened = await this.reads.getCurrent(userId);
    if (
      opened.shiftSession &&
      context.roleCode === 'CASHIER' &&
      context.tenantId &&
      context.branchId &&
      context.staffMembershipId
    ) {
      await this.cash.ensureCashierDrawer(
        opened.shiftSession.id,
        {
          tenantId: context.tenantId,
          branchId: context.branchId,
          staffMembershipId: context.staffMembershipId,
        },
        businessDate,
      );
    }
    return opened;
  }

  async clockOut(
    userId: string,
    shiftSessionId: string,
    dto: ClockOutDto,
  ): Promise<CurrentShiftResponseDto> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }

    const session = await this.prisma.shiftSession.findFirst({
      where: {
        id: shiftSessionId,
        staffMembershipId: context.staffMembershipId,
      },
    });

    if (!session) {
      throw new NotFoundException('Shift session not found.');
    }

    if (session.state !== 'OPEN' || session.clockOutAt) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { shift: 'alreadyClosed' },
      });
    }

    if (session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }

    const openTables = await this.prisma.tableSession.count({
      where: {
        primaryWaiterMembershipId: context.staffMembershipId,
        closedAt: null,
        status: { not: 'CLOSED' },
      },
    });
    const openOutsideOrders = await this.prisma.outsideOrder.count({
      where: {
        createdByMembershipId: context.staffMembershipId!,
        closedAt: null,
        status: { not: 'CLOSED' },
      },
    });

    if (openTables > 0 || openOutsideOrders > 0) {
      throw new ConflictException({
        status: 409,
        errors: { shift: 'openTables' },
        openTables: openTables + openOutsideOrders,
      });
    }

    await this.cash.closeCashierDrawerIfNeeded(session.id);

    await this.prisma.shiftSession.update({
      where: { id: session.id },
      data: {
        clockOutAt: new Date(),
        state: 'CLOSED',
        version: { increment: 1 },
      },
    });

    return this.reads.getCurrent(userId);
  }

  private async resolveClockInWindow(
    membershipId: string,
    branchId: string,
    now: Date,
    shiftAssignmentId?: string,
  ): Promise<ClockInWindow> {
    const include = { definition: true, role: true } as const;

    if (shiftAssignmentId) {
      const assigned = await this.prisma.shiftAssignment.findFirst({
        where: {
          id: shiftAssignmentId,
          staffMembershipId: membershipId,
          branchId,
        },
        include,
      });
      if (!assigned) {
        return emptyClockInWindow();
      }
      return {
        assignment: assigned,
        startAt: assigned.scheduledStartAt,
        endAt: assigned.scheduledEndAt,
        graceMinutes: assigned.graceMinutes ?? 15,
        definitionName: assigned.definition?.name ?? 'Shift',
      };
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true },
    });
    const timeZone = branch?.timezone || DEFAULT_BRANCH_TIMEZONE;

    const dayCode = calendarDayCode(now, timeZone);
    const dayPlan = await this.prisma.staffDayShift.findFirst({
      where: { staffMembershipId: membershipId, dayCode },
      include: { shiftDefinition: true },
    });

    if (dayPlan?.shiftDefinition) {
      const { startAt, endAt } = computeShiftWindowForDay(
        dayPlan.shiftDefinition.startLocalTime,
        dayPlan.shiftDefinition.endLocalTime,
        now,
        timeZone,
      );
      const graceMinutes = dayPlan.shiftDefinition.graceMinutes ?? 15;
      const assignment = await this.prisma.shiftAssignment.findFirst({
        where: {
          staffMembershipId: membershipId,
          branchId,
          status: 'SCHEDULED',
          shiftDefinitionId: dayPlan.shiftDefinitionId,
          scheduledStartAt: {
            gte: new Date(startAt.getTime() - 12 * 60 * 60 * 1000),
            lte: new Date(endAt.getTime() + 12 * 60 * 60 * 1000),
          },
        },
        include,
        orderBy: { scheduledStartAt: 'asc' },
      });
      return {
        assignment,
        startAt,
        endAt,
        graceMinutes,
        definitionName: dayPlan.shiftDefinition.name,
      };
    }

    const gracePadMs = 4 * 60 * 60 * 1000;
    const covering = await this.prisma.shiftAssignment.findFirst({
      where: {
        staffMembershipId: membershipId,
        branchId,
        status: 'SCHEDULED',
        scheduledStartAt: { lte: new Date(now.getTime() + gracePadMs) },
        scheduledEndAt: { gte: new Date(now.getTime() - gracePadMs) },
      },
      include,
      orderBy: { scheduledStartAt: 'asc' },
    });
    if (!covering) {
      return emptyClockInWindow();
    }
    return {
      assignment: covering,
      startAt: covering.scheduledStartAt,
      endAt: covering.scheduledEndAt,
      graceMinutes: covering.graceMinutes ?? 15,
      definitionName: covering.definition?.name ?? 'Shift',
    };
  }

  private assertWithinClockInWindow(
    window: ClockInWindow,
    now: Date,
    timeZone = DEFAULT_BRANCH_TIMEZONE,
  ): void {
    if (!window.startAt || !window.endAt) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'NO_SHIFT_TODAY',
        errors: { shift: 'noAssignmentToday' },
        message: 'You have no shift assigned for today.',
      });
    }

    const graceMs = Math.max(0, window.graceMinutes) * 60_000;
    const earliest = window.startAt.getTime() - graceMs;
    const latest = window.endAt.getTime() + graceMs;

    // Too early: before shift start (minus grace)
    if (now.getTime() < earliest) {
      const startLabel = formatClockLabel(window.startAt, timeZone);
      const earlyMins = Math.max(
        1,
        Math.round((earliest - now.getTime()) / 60000),
      );
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SHIFT_OUTSIDE_WINDOW',
        errors: { shift: 'outsideWindow' },
        message: `Shift has not started yet. ${window.definitionName} starts at ${startLabel} (clock-in opens in ${earlyMins} min).`,
      });
    }

    // Too late: after shift has completely ended (plus grace)
    if (now.getTime() > latest) {
      const endLabel = formatClockLabel(window.endAt, timeZone);
      throw new UnprocessableEntityException({
        status: 422,
        code: 'SHIFT_OUTSIDE_WINDOW',
        errors: { shift: 'outsideWindow' },
        message: `${window.definitionName} ended at ${endLabel}. This shift has expired; please contact a manager or clock into the current shift.`,
      });
    }
  }
}
