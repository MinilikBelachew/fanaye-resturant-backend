import {
  addCalendarDays,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../../common/business-date';

export function formatShiftLocalTime(value: Date): string {
  const hours = value.getUTCHours().toString().padStart(2, '0');
  const minutes = value.getUTCMinutes().toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}

export function formatClockLabel(
  value: Date,
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(value);
}

/** Build today's start/end from a ShiftDefinition Time field using branch timezone. */
export function computeShiftWindowForDay(
  startLocalTime: Date,
  endLocalTime: Date,
  day: Date,
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): { startAt: Date; endAt: Date } {
  const startH = startLocalTime.getUTCHours().toString().padStart(2, '0');
  const startM = startLocalTime.getUTCMinutes().toString().padStart(2, '0');
  const endH = endLocalTime.getUTCHours().toString().padStart(2, '0');
  const endM = endLocalTime.getUTCMinutes().toString().padStart(2, '0');

  const ymd = calendarYmd(day, timeZone);
  // Addis Ababa is UTC+3 with no daylight saving time (always +03:00)
  const tzOffset = '+03:00';
  const startAt = new Date(`${ymd}T${startH}:${startM}:00${tzOffset}`);
  let endAt = new Date(`${ymd}T${endH}:${endM}:00${tzOffset}`);

  if (endAt <= startAt) {
    const nextYmd = addCalendarDays(ymd, 1);
    endAt = new Date(`${nextYmd}T${endH}:${endM}:00${tzOffset}`);
  }
  return { startAt, endAt };
}
