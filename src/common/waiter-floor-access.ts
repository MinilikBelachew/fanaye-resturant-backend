import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../database/prisma.service';
import type { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  businessDateUtc,
  businessDayCode,
  DEFAULT_BRANCH_TIMEZONE,
} from './business-date';

export type WaiterFloorMode = 'SHIFT' | 'ROSTER';

export type BranchFloorSettings = {
  waiterFloorMode: WaiterFloorMode;
  businessDayCutoffHour: number;
  timezone: string;
};

type FloorDb = Pick<PrismaService, 'branch' | 'branchSettings' | 'shiftSession'>;

export function asWaiterFloorMode(value: string | null | undefined): WaiterFloorMode {
  return value === 'ROSTER' ? 'ROSTER' : 'SHIFT';
}

function businessDateKey(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

export async function loadBranchFloorSettings(
  prisma: FloorDb,
  branchId: string,
): Promise<BranchFloorSettings> {
  const [branch, settings] = await Promise.all([
    prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true },
    }),
    prisma.branchSettings.findUnique({
      where: { branchId },
      select: {
        waiterFloorMode: true,
        businessDayCutoffHour: true,
      },
    }),
  ]);

  return {
    timezone: branch?.timezone || DEFAULT_BRANCH_TIMEZONE,
    waiterFloorMode: asWaiterFloorMode(settings?.waiterFloorMode),
    businessDayCutoffHour: Math.max(
      0,
      Math.min(23, settings?.businessDayCutoffHour ?? 0),
    ),
  };
}

/**
 * ROSTER mode: ensure an OPEN quiet session for the *current* business day
 * (cutoff from branch settings). Stale OPEN sessions from a previous business
 * day are closed, then a new one is created — not one session per order.
 */
export async function ensureRosterShiftSession(
  prisma: FloorDb,
  context: Pick<
    AuthContextDto,
    'tenantId' | 'branchId' | 'staffMembershipId' | 'shiftSessionId'
  >,
  floor: BranchFloorSettings,
  now = new Date(),
): Promise<string> {
  if (!context.tenantId || !context.branchId || !context.staffMembershipId) {
    throw new ForbiddenException({
      status: 403,
      code: 'SHIFT_REQUIRED',
      message: 'No restaurant membership for floor work.',
      errors: { shift: 'SHIFT_REQUIRED' },
    });
  }

  const todayBusinessDate = businessDateUtc(
    now,
    floor.timezone,
    floor.businessDayCutoffHour,
  );
  const todayKey = businessDateKey(todayBusinessDate);

  const findOpenSession = () =>
    prisma.shiftSession.findFirst({
      where: {
        staffMembershipId: context.staffMembershipId!,
        branchId: context.branchId!,
        state: 'OPEN',
        clockOutAt: null,
      },
      orderBy: { clockInAt: 'desc' },
      select: { id: true, businessDate: true },
    });

  const existing = await findOpenSession();

  if (existing) {
    if (businessDateKey(existing.businessDate) === todayKey) {
      return existing.id;
    }

    // Business day rolled (e.g. past cutoff 06:00 / 07:00 / 08:00) → close old.
    try {
      await prisma.shiftSession.update({
        where: { id: existing.id },
        data: {
          state: 'CLOSED',
          clockOutAt: now,
        },
      });
    } catch (err) {
      if ((err as { code?: string })?.code !== 'P2025') {
        throw err;
      }
    }
  }

  const createOpenSession = async (): Promise<string> => {
    const created = await prisma.shiftSession.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        staffMembershipId: context.staffMembershipId!,
        shiftAssignmentId: null,
        clockInAt: now,
        state: 'OPEN',
        businessDate: todayBusinessDate,
        lateByMinutes: 0,
        graceMinutesSnapshot: 0,
      },
      select: { id: true },
    });
    return created.id;
  };

  try {
    return await createOpenSession();
  } catch (err) {
    // Concurrent Waiter UI requests can race on uq_shift_sessions__one_open_per_staff_branch.
    if ((err as { code?: string })?.code !== 'P2002') {
      throw err;
    }
    const raced = await findOpenSession();
    if (!raced) throw err;
    if (businessDateKey(raced.businessDate) === todayKey) {
      return raced.id;
    }
    try {
      await prisma.shiftSession.update({
        where: { id: raced.id },
        data: { state: 'CLOSED', clockOutAt: now },
      });
    } catch (closeErr) {
      if ((closeErr as { code?: string })?.code !== 'P2025') throw closeErr;
    }
    return createOpenSession();
  }
}

export async function resolveWaiterFloorAccess(
  prisma: FloorDb,
  context: AuthContextDto,
  now = new Date(),
): Promise<{
  context: AuthContextDto;
  floor: BranchFloorSettings;
  dayCode: ReturnType<typeof businessDayCode>;
}> {
  if (!context.branchId) {
    throw new ForbiddenException('No restaurant branch on this account.');
  }

  const floor = await loadBranchFloorSettings(prisma, context.branchId);
  const dayCode = businessDayCode(
    now,
    floor.timezone,
    floor.businessDayCutoffHour,
  );

  if (floor.waiterFloorMode === 'ROSTER') {
    const shiftSessionId = await ensureRosterShiftSession(
      prisma,
      context,
      floor,
      now,
    );
    return {
      context: { ...context, shiftSessionId },
      floor,
      dayCode,
    };
  }

  if (!context.staffMembershipId || !context.shiftSessionId) {
    throw new ForbiddenException({
      status: 403,
      code: 'SHIFT_REQUIRED',
      message: 'You must clock in to an active shift before taking orders.',
      errors: { shift: 'SHIFT_REQUIRED' },
    });
  }

  return { context, floor, dayCode };
}

/**
 * Station Spot Orders (direct counter): always open/reuse a quiet daily
 * session for the operator — ROSTER and SHIFT alike.
 *
 * Waiters on SHIFT still clock in via resolveWaiterFloorAccess; this path
 * only covers station direct orders + station cash pouch when enabled.
 * `require` is kept for call-site compatibility; membership is still needed.
 */
export async function resolveStationDirectOrderShift(
  prisma: FloorDb,
  context: AuthContextDto,
  opts: { directOrderEnabled: boolean; require: boolean },
  now = new Date(),
): Promise<AuthContextDto> {
  if (!opts.directOrderEnabled) {
    return context;
  }
  if (!context.branchId) {
    throw new ForbiddenException('No restaurant branch on this account.');
  }

  if (opts.require && !context.staffMembershipId) {
    throw new ForbiddenException({
      status: 403,
      code: 'SHIFT_REQUIRED',
      message:
        'No restaurant membership for station spot orders.',
      errors: { shift: 'SHIFT_REQUIRED' },
    });
  }

  const floor = await loadBranchFloorSettings(prisma, context.branchId);
  const shiftSessionId = await ensureRosterShiftSession(
    prisma,
    context,
    floor,
    now,
  );
  return { ...context, shiftSessionId };
}
