const ADDIS = 'Africa/Addis_Ababa';
export const DEFAULT_BRANCH_TIMEZONE = ADDIS;

export type WeekdayCode = 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat' | 'Sun';

export function calendarDayCode(
  now = new Date(),
  timeZone = ADDIS,
): WeekdayCode {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
  }).format(now) as WeekdayCode;
}

export function calendarYmd(now = new Date(), timeZone = ADDIS): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function calendarMinutes(now = new Date(), timeZone = ADDIS): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);
  const hour =
    Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

/**
 * Instant used for "which business day is it?" when the day rolls at
 * `cutoffHour` local time (0 = midnight, 6 = keep late night on previous day).
 */
export function businessClock(
  now = new Date(),
  timeZone = ADDIS,
  cutoffHour = 0,
): Date {
  const hour = Math.max(0, Math.min(23, Math.floor(cutoffHour || 0)));
  if (hour <= 0) return now;
  const minutes = calendarMinutes(now, timeZone);
  if (minutes >= hour * 60) return now;
  return new Date(now.getTime() - hour * 60 * 60 * 1000);
}

export function businessYmd(
  now = new Date(),
  timeZone = ADDIS,
  cutoffHour = 0,
): string {
  return calendarYmd(businessClock(now, timeZone, cutoffHour), timeZone);
}

export function businessDayCode(
  now = new Date(),
  timeZone = ADDIS,
  cutoffHour = 0,
): WeekdayCode {
  return calendarDayCode(businessClock(now, timeZone, cutoffHour), timeZone);
}

/** Date-only value for Prisma `@db.Date` (UTC midnight of the business day). */
export function businessDateUtc(
  now = new Date(),
  timeZone = ADDIS,
  cutoffHour = 0,
): Date {
  return new Date(
    `${businessYmd(now, timeZone, cutoffHour)}T00:00:00.000Z`,
  );
}

export function addCalendarDays(ymd: string, days: number): string {
  const date = new Date(`${ymd}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function localDayRange(
  ymd: string,
  timeZoneOffset = '+03:00',
): { start: Date; end: Date } {
  return {
    start: new Date(`${ymd}T00:00:00${timeZoneOffset}`),
    end: new Date(`${ymd}T23:59:59.999${timeZoneOffset}`),
  };
}
