export function ymd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export type SuperAdminDashboardPeriod = 'today' | 'week' | 'custom';

export function parseUtcYmd(raw?: string): Date | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const date = new Date(`${raw}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function addUtcDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

export function utcDayCount(start: Date, end: Date): number {
  return Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1;
}

export function resolveSuperAdminRange(
  periodRaw?: string,
  fromRaw?: string,
  toRaw?: string,
  businessDateRaw?: string,
): {
  period: SuperAdminDashboardPeriod;
  rangeStart: Date;
  rangeEnd: Date;
  periodLabel: string;
  isSingleDay: boolean;
} {
  const today =
    parseUtcYmd(businessDateRaw) ??
    new Date(new Date().setUTCHours(0, 0, 0, 0));
  const period = (periodRaw || 'today').toLowerCase();

  if (period === 'custom') {
    const from = parseUtcYmd(fromRaw);
    const to = parseUtcYmd(toRaw);
    if (from && to) {
      let rangeStart = from <= to ? from : to;
      const rangeEnd = from <= to ? to : from;
      if (utcDayCount(rangeStart, rangeEnd) > 366) {
        rangeStart = addUtcDays(rangeEnd, -365);
      }
      const single = ymd(rangeStart) === ymd(rangeEnd);
      return {
        period: 'custom',
        rangeStart,
        rangeEnd,
        periodLabel: single
          ? ymd(rangeStart)
          : `${ymd(rangeStart)} → ${ymd(rangeEnd)}`,
        isSingleDay: single,
      };
    }
  }

  if (period === 'week') {
    return {
      period: 'week',
      rangeStart: addUtcDays(today, -6),
      rangeEnd: today,
      periodLabel: 'Last 7 days',
      isSingleDay: false,
    };
  }

  return {
    period: 'today',
    rangeStart: today,
    rangeEnd: today,
    periodLabel: 'Today',
    isSingleDay: true,
  };
}

export function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}
