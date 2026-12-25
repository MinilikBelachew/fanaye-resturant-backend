export const DAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

export type ClockInWindow = {
  assignment: {
    id: string;
    roleId: number | null;
    graceMinutes: number;
    scheduledStartAt: Date;
    scheduledEndAt: Date;
    definition: { name: string } | null;
  } | null;
  startAt: Date | null;
  endAt: Date | null;
  graceMinutes: number;
  definitionName: string;
};

export function emptyClockInWindow(): ClockInWindow {
  return {
    assignment: null,
    startAt: null,
    endAt: null,
    graceMinutes: 15,
    definitionName: 'Shift',
  };
}
