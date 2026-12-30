import { Prisma } from '@prisma/client';
import {
  businessDateUtc,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../../common/business-date';
import {
  STATION_WORKFLOW_MODES,
  type StationWorkflowMode,
} from '../dto/create-station.dto';
import { StationQueueItemDto } from '../dto/station-queue-response.dto';
import { formatTableSessionDisplayName } from '../../floor/shared/floor-session-label.util';
import {
  ACTIVE_COOKING,
  DEFAULT_STATES,
  STALE_EXCEPTION_SECONDS,
} from './stations-constants';

export function normalizeWorkflowMode(
  value?: string | null,
): StationWorkflowMode {
  if (value && (STATION_WORKFLOW_MODES as readonly string[]).includes(value)) {
    return value as StationWorkflowMode;
  }
  return 'FULL_PREP';
}

export function slugify(text: string): string {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]+/g, '')
    .replace(/--+/g, '-');
}

export function startOfLocalDay(
  date = new Date(),
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  return businessDateUtc(date, timeZone);
}

export function localYmd(
  date: Date,
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): string {
  if (date instanceof Date && !isNaN(date.getTime())) {
    return date.toISOString().slice(0, 10);
  }
  return calendarYmd(new Date(), timeZone);
}

export function parseBusinessDate(
  raw?: string,
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  if (!raw) return businessDateUtc(new Date(), timeZone);
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(trimmed);
  if (!match) return businessDateUtc(new Date(), timeZone);
  const y = match[1];
  const m = match[2].padStart(2, '0');
  const d = match[3].padStart(2, '0');
  return new Date(`${y}-${m}-${d}T00:00:00.000Z`);
}

export function addLocalDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

export function resolveHistoryRange(
  periodRaw?: string,
  fromRaw?: string,
  toRaw?: string,
): {
  period: string;
  rangeStart: Date | null;
  rangeEnd: Date | null;
  periodLabel: string;
} {
  const today = businessDateUtc();
  const period = (periodRaw || 'today').toLowerCase();

  if (period === 'all') {
    return {
      period: 'all',
      rangeStart: null,
      rangeEnd: null,
      periodLabel: 'All time',
    };
  }

  if (period === 'yesterday') {
    const yesterday = addLocalDays(today, -1);
    return {
      period: 'yesterday',
      rangeStart: yesterday,
      rangeEnd: yesterday,
      periodLabel: 'Yesterday',
    };
  }

  if (period === 'custom' && fromRaw && toRaw) {
    const from = parseBusinessDate(fromRaw);
    const to = parseBusinessDate(toRaw);
    const rangeStart = from <= to ? from : to;
    const rangeEnd = from <= to ? to : from;
    return {
      period: 'custom',
      rangeStart,
      rangeEnd,
      periodLabel: `${localYmd(rangeStart)} → ${localYmd(rangeEnd)}`,
    };
  }

  if (period === 'week') {
    return {
      period: 'week',
      rangeStart: addLocalDays(today, -6),
      rangeEnd: today,
      periodLabel: 'Last 7 days',
    };
  }

  if (period === 'month') {
    return {
      period: 'month',
      rangeStart: addLocalDays(today, -29),
      rangeEnd: today,
      periodLabel: 'Last 30 days',
    };
  }

  if (period === 'quarter') {
    return {
      period: 'quarter',
      rangeStart: addLocalDays(today, -89),
      rangeEnd: today,
      periodLabel: 'Last 90 days',
    };
  }

  if (period === 'year') {
    const rangeStart = new Date(today.getFullYear(), 0, 1);
    return {
      period: 'year',
      rangeStart,
      rangeEnd: today,
      periodLabel: String(today.getFullYear()),
    };
  }

  return {
    period: 'today',
    rangeStart: today,
    rangeEnd: today,
    periodLabel: 'Today',
  };
}

export const ticketInclude = {
  tableSession: {
    include: {
      table: true,
      primaryWaiter: true,
    },
  },
  roomSession: {
    include: {
      hotelRoom: true,
      primaryWaiter: true,
    },
  },
  outsideOrder: {
    include: {
      createdBy: true,
    },
  },
  assignedChef: {
    select: {
      id: true,
      employeeDisplayName: true,
    },
  },
  modifiers: { orderBy: { sortOrder: 'asc' as const } },
  productionExceptions: {
    where: { status: 'OPEN' },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
  },
} satisfies Prisma.OrderItemInclude;

export type TicketRecord = Prisma.OrderItemGetPayload<{
  include: typeof ticketInclude;
}>;

export function parseStates(raw?: string): string[] {
  if (!raw?.trim()) return DEFAULT_STATES;
  const states = raw
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  return states.length > 0 ? states : DEFAULT_STATES;
}

export function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

export function callPickupLabel(
  session: {
    sessionKind?: string | null;
    customerName?: string | null;
    table?: { displayName: string; displayNumber: string | null } | null;
  } | null,
  roomSession?: {
    hotelRoom?: { roomNumber: string } | null;
  } | null,
  outsideOrder?: {
    destinationName?: string;
    customerName?: string | null;
  } | null,
): string {
  if (outsideOrder?.destinationName) {
    return `Outside · ${outsideOrder.destinationName}`;
  }
  if (roomSession?.hotelRoom) {
    return `Room ${roomSession.hotelRoom.roomNumber}`;
  }
  if (!session) return 'Butchery · Unclaimed';
  if (session.sessionKind === 'CALL_PICKUP') {
    const name = session.customerName?.trim();
    return name ? `Call · ${name}` : 'Call pickup';
  }
  if (!session.table) return 'Seating';
  return formatTableSessionDisplayName(session.table, session.customerName);
}

export function toTicketDto(item: TicketRecord): StationQueueItemDto {
  const queuedAt = item.queuedAt ?? item.confirmedAt;
  const elapsedSeconds = Math.max(
    0,
    Math.floor((Date.now() - queuedAt.getTime()) / 1000),
  );
  const expectedPrepMinutes = item.expectedPrepMinutesSnapshot ?? 0;
  const pastPrep =
    ACTIVE_COOKING.includes(item.state) &&
    expectedPrepMinutes > 0 &&
    elapsedSeconds > expectedPrepMinutes * 60;
  const staleOpen =
    [...ACTIVE_COOKING, 'READY', 'CANNOT_PREPARE'].includes(item.state) &&
    elapsedSeconds >= STALE_EXCEPTION_SECONDS;
  const delayed = pastPrep || staleOpen;
  const exception = item.productionExceptions[0];
  const waiterMembershipId =
    item.tableSession?.primaryWaiterMembershipId ??
    item.roomSession?.primaryWaiterMembershipId ??
    item.outsideOrder?.createdByMembershipId ??
    '';
  const waiterName =
    item.tableSession?.primaryWaiter.employeeDisplayName ??
    item.roomSession?.primaryWaiter.employeeDisplayName ??
    item.outsideOrder?.createdBy.employeeDisplayName ??
    'Waiter';

  return {
    orderItemId: item.id,
    tableSessionId: item.tableSessionId,
    roomSessionId: item.roomSessionId,
    outsideOrderId: item.outsideOrderId,
    tableDisplayName: callPickupLabel(
      item.tableSession,
      item.roomSession,
      item.outsideOrder,
    ),
    itemName: item.itemNameSnapshot,
    quantity: item.quantity,
    unitPrice: money(item.unitPriceSnapshot),
    currencyCode: item.currencyCode,
    modifiers: item.modifiers.map((entry) => ({
      name: entry.optionNameSnapshot,
      priceDelta: money(entry.priceDeltaSnapshot),
    })),
    specialInstruction: item.specialInstruction,
    waiter: {
      membershipId: waiterMembershipId,
      displayName: waiterName,
    },
    state: item.state,
    queuedAt,
    expectedPrepMinutes,
    elapsedSeconds,
    delayed,
    version: item.version,
    exceptionReason: exception?.reasonDetail ?? exception?.reasonCode ?? null,
    assignedChefId: item.assignedChefMembershipId ?? null,
    assignedChefName: item.assignedChef?.employeeDisplayName ?? null,
    chefAssignedAt: item.chefAssignedAt ?? null,
  };
}
