import {
  businessDateUtc,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../../../common/business-date';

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

export function addLocalDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

export function resolveTableRange(
  periodRaw?: string,
  fromRaw?: string,
  toRaw?: string,
): {
  period: string;
  rangeStart: Date;
  rangeEnd: Date;
  periodLabel: string;
} {
  const today = businessDateUtc();
  const period = (periodRaw || 'today').toLowerCase();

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

  return {
    period: 'today',
    rangeStart: today,
    rangeEnd: today,
    periodLabel: 'Today',
  };
}

export function formatTime(value: Date): string {
  const hours = value.getUTCHours().toString().padStart(2, '0');
  const minutes = value.getUTCMinutes().toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}
