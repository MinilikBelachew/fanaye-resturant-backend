import {
  businessDateUtc,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../../../common/business-date';

/** READY tickets older than this count as "sitting too long". */
export const READY_STALE_MS = 5 * 60 * 1000;
/** Floor for late-prep threshold when avg prep is missing/very low. */
// const LATE_PREP_FLOOR_MIN = 8;

export type BranchRevenuePeriod = 'month' | 'quarter' | 'year';

/** Local calendar day — matches floor/shifts businessDate storage. */
export function startOfLocalDay(
  date = new Date(),
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  return businessDateUtc(date, timeZone);
}

export function localYmd(date: Date, timeZone = DEFAULT_BRANCH_TIMEZONE): string {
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

export function formatK(val: number): string {
  if (val >= 1_000_000) {
    return `ETB ${(val / 1_000_000).toFixed(1)}M`;
  }
  if (val >= 1_000) {
    return `ETB ${(val / 1_000).toFixed(1)}k`;
  }
  return `ETB ${Math.round(val).toLocaleString()}`;
}

export function pctDelta(current: number, previous: number): string {
  if (previous <= 0) {
    return current > 0 ? '+100%' : '0%';
  }
  const diff = ((current - previous) / previous) * 100;
  return `${diff >= 0 ? '+' : ''}${diff.toFixed(0)}%`;
}

export function prepSeconds(item: {
  readyAt: Date | null;
  preparationStartedAt: Date | null;
  queuedAt: Date | null;
}): number | null {
  if (item.readyAt && item.preparationStartedAt) {
    const sec = Math.round(
      (item.readyAt.getTime() - item.preparationStartedAt.getTime()) / 1000,
    );
    return sec > 0 && sec < 7200 ? sec : null;
  }
  if (item.readyAt && item.queuedAt) {
    const sec = Math.round(
      (item.readyAt.getTime() - item.queuedAt.getTime()) / 1000,
    );
    return sec > 0 && sec < 7200 ? sec : null;
  }
  return null;
}

export function avgMinutes(seconds: number[]): number {
  if (seconds.length === 0) return 0;
  return Number(
    (seconds.reduce((a, b) => a + b, 0) / seconds.length / 60).toFixed(1),
  );
}

export const SETTLED_STATUSES = new Set(['SETTLED', 'VERIFIED']);
export function countsAsCollection(p: { method: string; status: string }): boolean {
  return (
    (p.method === 'CASH' && p.status === 'SETTLED') ||
    (p.method === 'TRANSFER' && SETTLED_STATUSES.has(p.status))
  );
}

export function hourInTimezone(date: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      hour12: false,
    }).formatToParts(date);
    const raw = parts.find((part) => part.type === 'hour')?.value ?? '0';
    const n = Number(raw);
    return Number.isFinite(n) ? (n === 24 ? 0 : n) : date.getHours();
  } catch {
    return date.getHours();
  }
}

export type DashboardPeriod =
  | 'today'
  | 'week'
  | 'month'
  | 'quarter'
  | 'year'
  | 'custom';

export function addLocalDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

export function resolveDashboardRange(
  periodRaw?: string,
  fromRaw?: string,
  toRaw?: string,
  businessDateRaw?: string,
): {
  period: DashboardPeriod;
  rangeStart: Date;
  rangeEnd: Date;
  periodLabel: string;
  isSingleDay: boolean;
} {
  const today = businessDateUtc();
  const anchor = businessDateRaw ? parseBusinessDate(businessDateRaw) : today;
  const period = (periodRaw || 'today').toLowerCase() as DashboardPeriod;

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
      isSingleDay: localYmd(rangeStart) === localYmd(rangeEnd),
    };
  }

  if (period === 'week') {
    const rangeEnd = anchor;
    const rangeStart = addLocalDays(rangeEnd, -6);
    return {
      period: 'week',
      rangeStart,
      rangeEnd,
      periodLabel: 'Last 7 days',
      isSingleDay: false,
    };
  }

  if (period === 'month') {
    // Rolling last 30 days ending today (includes current week).
    const rangeEnd = anchor;
    const rangeStart = addLocalDays(rangeEnd, -29);
    return {
      period: 'month',
      rangeStart,
      rangeEnd,
      periodLabel: 'Last 30 days',
      isSingleDay: false,
    };
  }

  if (period === 'quarter') {
    // Rolling last 90 days ending today.
    const rangeEnd = anchor;
    const rangeStart = addLocalDays(rangeEnd, -89);
    return {
      period: 'quarter',
      rangeStart,
      rangeEnd,
      periodLabel: 'Last 90 days',
      isSingleDay: false,
    };
  }

  if (period === 'year') {
    // Rolling last 12 months ending today (not prior calendar year).
    const rangeEnd = anchor;
    const rangeStart = addLocalDays(rangeEnd, -364);
    return {
      period: 'year',
      rangeStart,
      rangeEnd,
      periodLabel: 'Last 12 months',
      isSingleDay: false,
    };
  }

  return {
    period: 'today',
    rangeStart: anchor,
    rangeEnd: anchor,
    periodLabel: localYmd(anchor),
    isSingleDay: true,
  };
}

export function eachLocalDay(from: Date, to: Date): Date[] {
  const days: Date[] = [];
  const cursor = new Date(from);
  const end = new Date(to);
  while (cursor.getTime() <= end.getTime()) {
    days.push(new Date(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (days.length > 400) break;
  }
  return days;
}

export function normalizePeriod(raw?: string): BranchRevenuePeriod {
  const value = (raw ?? 'month').toLowerCase();
  if (value === 'quarter' || value === 'year') return value;
  return 'month';
}

export function resolvePeriodRange(period: BranchRevenuePeriod): {
  from: Date;
  to: Date;
  label: string;
  bucket: 'day' | 'week' | 'month';
} {
  const today = startOfLocalDay();
  if (period === 'year') {
    const from = new Date(today.getFullYear(), 0, 1);
    return {
      from,
      to: today,
      label: `${today.getFullYear()} year to date`,
      bucket: 'month',
    };
  }
  if (period === 'quarter') {
    const q = Math.floor(today.getMonth() / 3);
    const from = new Date(today.getFullYear(), q * 3, 1);
    return {
      from,
      to: today,
      label: `Q${q + 1} ${today.getFullYear()} to date`,
      bucket: 'week',
    };
  }
  // Last calendar month
  const from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const to = new Date(today.getFullYear(), today.getMonth(), 0);
  to.setHours(0, 0, 0, 0);
  return {
    from,
    to,
    label: from.toLocaleString('en', { month: 'long', year: 'numeric' }),
    bucket: 'day',
  };
}

export function resolvePriorPeriodRange(
  from: Date,
  to: Date,
): { from: Date; to: Date } {
  const lengthMs = to.getTime() - from.getTime();
  const priorTo = startOfLocalDay(from);
  priorTo.setDate(priorTo.getDate() - 1);
  const priorFrom = startOfLocalDay(priorTo);
  priorFrom.setTime(priorFrom.getTime() - lengthMs);
  return { from: priorFrom, to: priorTo };
}

export function sumBilled(
  bills: Array<{
    totalAmount: unknown;
    subtotalAmount: unknown;
    cancelledAmount: unknown;
    amountPaid: unknown;
  }>,
): number {
  return bills.reduce((sum, bill) => {
    const total = Number(bill.totalAmount ?? 0);
    if (total > 0) return sum + total;
    const gross = Number(bill.subtotalAmount ?? 0);
    const cancelled = Number(bill.cancelledAmount ?? 0);
    const paid = Number(bill.amountPaid ?? 0);
    return sum + (gross > 0 ? Math.max(0, gross - cancelled) : paid);
  }, 0);
}

export function paymentCollectionAmount(payment: {
  amount: unknown;
  method: string | null;
  status: string | null;
}): number {
  const amt = Number(payment.amount ?? 0);
  if (!amt || amt <= 0) return 0;
  const status = (payment.status ?? '').toUpperCase();
  return countsAsCollection({ method: payment.method ?? '', status }) ? amt : 0;
}

export function sumCollections(
  payments: Array<{
    amount: unknown;
    method: string | null;
    status: string | null;
  }>,
): number {
  return payments.reduce(
    (sum, payment) => sum + paymentCollectionAmount(payment),
    0,
  );
}

export function seriesKey(date: Date, bucket: 'day' | 'week' | 'month'): string {
  if (bucket === 'month') {
    return date.toLocaleString('en', { month: 'short', year: '2-digit' });
  }
  if (bucket === 'week') {
    const start = startOfLocalDay(date);
    const day = start.getDay();
    const mondayOffset = day === 0 ? -6 : 1 - day;
    start.setDate(start.getDate() + mondayOffset);
    return `W ${start.toLocaleString('en', { month: 'short', day: 'numeric' })}`;
  }
  return date.toLocaleString('en', { month: 'short', day: 'numeric' });
}

export function enumerateSeriesKeys(
  from: Date,
  to: Date,
  bucket: 'day' | 'week' | 'month',
): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const cursor = startOfLocalDay(from);
  const end = startOfLocalDay(to);
  while (cursor.getTime() <= end.getTime()) {
    const key = seriesKey(cursor, bucket);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
    if (bucket === 'month') {
      cursor.setMonth(cursor.getMonth() + 1, 1);
    } else if (bucket === 'week') {
      cursor.setDate(cursor.getDate() + 7);
    } else {
      cursor.setDate(cursor.getDate() + 1);
    }
  }
  return keys;
}
