import { UnprocessableEntityException } from '@nestjs/common';
import { AdminStaffMemberDto, AdminShiftDefinitionDto } from '../../dto/staff-coverage-response.dto';
import { UpdateAdminStaffDto } from '../../dto/staff-coverage.dto';
import {
  DEFAULT_WORKING_DAYS,
  ROLE_LABELS,
  UI_ROLE_TO_CODE,
  WEEKDAY_ORDER,
  DayShiftInput,
} from './staff-coverage-constants';


export function validateStrongPassword(password: string): string | null {
  if (password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must contain at least one uppercase letter (A-Z).';
  }
  if (!/[a-z]/.test(password)) {
    return 'Password must contain at least one lowercase letter (a-z).';
  }
  if (!/[0-9]/.test(password)) {
    return 'Password must contain at least one number (0-9).';
  }
  return null;
}

export function normalizeWorkingDays(days?: string[] | null): string[] {
  if (!days || days.length === 0) {
    return [...DEFAULT_WORKING_DAYS];
  }
  const selected = new Set(days);
  return WEEKDAY_ORDER.filter((day) => selected.has(day));
}

export function normalizeExplicitDayShifts(
  dayShifts: DayShiftInput[],
): DayShiftInput[] {
  const byDay = new Map<string, string>();
  for (const row of dayShifts) {
    if (
      (WEEKDAY_ORDER as readonly string[]).includes(row.dayCode) &&
      row.shiftDefinitionId
    ) {
      byDay.set(row.dayCode, row.shiftDefinitionId);
    }
  }
  return WEEKDAY_ORDER.filter((day) => byDay.has(day)).map((dayCode) => ({
    dayCode,
    shiftDefinitionId: byDay.get(dayCode)!,
  }));
}

/** Legacy: one shift applied to every working day. */
export function dayShiftsFromLegacy(
  workingDays?: string[] | null,
  shiftDefinitionId?: string | null,
): DayShiftInput[] {
  if (!shiftDefinitionId) return [];
  return normalizeWorkingDays(workingDays).map((dayCode) => ({
    dayCode,
    shiftDefinitionId,
  }));
}

export function toStaffDto(member: {
  id: string;
  employeeDisplayName: string;
  status: string;
  workingDays: string[];
  user: {
    phone: string | null;
    email: string | null;
    photoId?: string | null;
    photo?: { id: string; path: string } | null;
  } | null;
  roleAssignments: Array<{
    branchId?: string | null;
    role: { code: string; name: string };
  }>;
  branchAssignments?: Array<{
    branchId: string;
    branch?: { id: string; name: string } | null;
  }>;
  stationAssignments?: Array<{
    stationId: string;
    station: { id: string; name: string };
  }>;
  shiftTableCoverages: Array<{
    shiftDefinitionId: string;
    dayCode?: string;
    shiftDefinition: {
      id: string;
      name: string;
      startLocalTime: Date;
      endLocalTime: Date;
    };
    table: {
      id: string;
      displayName: string;
      displayNumber: string | null;
      location: { name: string };
    };
  }>;
  dayShifts?: Array<{
    dayCode: string;
    shiftDefinitionId: string;
    shiftDefinition: {
      id: string;
      name: string;
      startLocalTime: Date;
      endLocalTime: Date;
    };
  }>;
}): AdminStaffMemberDto {
  const role = member.roleAssignments[0]?.role;
  const roleCode = role?.code ?? 'WAITER';
  const station = member.stationAssignments?.[0]?.station ?? null;
  const primaryBranch = member.branchAssignments?.[0] ?? null;
  const branchId =
    primaryBranch?.branchId ?? primaryBranch?.branch?.id ?? null;
  const branchName =
    roleCode === 'OWNER_ADMIN' ||
    roleCode === 'STORE_MANAGER' ||
    (roleCode === 'PURCHASER' && member.roleAssignments[0]?.branchId == null)
      ? 'All branches'
      : (primaryBranch?.branch?.name ?? null);
  const byShift = new Map<
    string,
    AdminStaffMemberDto['shiftCoverages'][number]
  >();

  for (const row of member.shiftTableCoverages) {
    const rowDayCode = row.dayCode || 'Mon';
    const key = `${row.shiftDefinitionId}:${rowDayCode}`;
    if (!byShift.has(key)) {
      byShift.set(key, {
        shiftDefinitionId: row.shiftDefinition.id,
        shiftName: row.shiftDefinition.name,
        dayCode: rowDayCode,
        startLocalTime: formatTime(row.shiftDefinition.startLocalTime),
        endLocalTime: formatTime(row.shiftDefinition.endLocalTime),
        tables: [],
      });
    }
    byShift.get(key)!.tables.push({
      tableId: row.table.id,
      displayName: row.table.displayName,
      displayNumber: row.table.displayNumber,
      locationName: row.table.location.name,
    });
  }

  const assignments = ((member as any).shiftAssignments ?? []) as Array<{
    definition?: {
      id: string;
      name: string;
      startLocalTime: Date;
      endLocalTime: Date;
    } | null;
  }>;
  for (const assignment of assignments) {
    const alreadyInCoverage = Array.from(byShift.values()).some(
      (v) => v.shiftDefinitionId === assignment.definition?.id,
    );
    if (assignment?.definition && !alreadyInCoverage) {
      byShift.set(assignment.definition.id, {
        shiftDefinitionId: assignment.definition.id,
        shiftName: assignment.definition.name,
        dayCode: undefined,
        startLocalTime: formatTime(assignment.definition.startLocalTime),
        endLocalTime: formatTime(assignment.definition.endLocalTime),
        tables: [],
      });
    }
  }

  const dayShiftRows = member.dayShifts ?? [];
  const dayShifts: AdminStaffMemberDto['dayShifts'] = WEEKDAY_ORDER.filter(
    (day) => dayShiftRows.some((row) => row.dayCode === day),
  ).map((dayCode) => {
    const row = dayShiftRows.find((r) => r.dayCode === dayCode)!;
    return {
      dayCode,
      shiftDefinitionId: row.shiftDefinition.id,
      shiftName: row.shiftDefinition.name,
      startLocalTime: formatTime(row.shiftDefinition.startLocalTime),
      endLocalTime: formatTime(row.shiftDefinition.endLocalTime),
    };
  });

  // Also surface day-plan shifts in shiftCoverages when no table rows yet
  for (const row of dayShifts) {
    const hasShiftCoverage = Array.from(byShift.values()).some(
      (v) => v.shiftDefinitionId === row.shiftDefinitionId,
    );
    if (!hasShiftCoverage) {
      byShift.set(`${row.shiftDefinitionId}:${row.dayCode}`, {
        shiftDefinitionId: row.shiftDefinitionId,
        shiftName: row.shiftName,
        dayCode: row.dayCode,
        startLocalTime: row.startLocalTime,
        endLocalTime: row.endLocalTime,
        tables: [],
      });
    }
  }

  const workingDaysFromPlan =
    dayShifts.length > 0
      ? dayShifts.map((row) => row.dayCode)
      : normalizeWorkingDays(member.workingDays);

  const hasCred = Boolean((member as any).user?.credential?.passwordHash);
  const roleLabel =
    roleCode === 'STATION_OPERATOR' && station
      ? `${station.name} Station`
      : (ROLE_LABELS[roleCode] ?? role?.name ?? roleCode);

  return {
    id: member.id,
    name: member.employeeDisplayName,
    roleCode,
    roleLabel,
    active: member.status === 'ACTIVE',
    workingDays: workingDaysFromPlan,
    dayShifts,
    phone: member.user?.phone ?? null,
    email: member.user?.email ?? null,
    photoId: member.user?.photoId ?? member.user?.photo?.id ?? null,
    photoPath: member.user?.photo?.path ?? null,
    hasPin: hasCred,
    hasPassword: hasCred,
    stationId: station?.id ?? null,
    stationName: station?.name ?? null,
    branchId,
    branchName,
    shiftCoverages: [...byShift.values()].sort((a, b) =>
      a.startLocalTime.localeCompare(b.startLocalTime),
    ),
    ...hrFieldsFromMember(member as Record<string, unknown>),
  };
}

export function hrFieldsFromMember(member: Record<string, unknown>) {
  const num = (v: unknown) => {
    if (v == null) return null;
    if (typeof v === 'number') return v;
    if (
      typeof v === 'object' &&
      v !== null &&
      'toNumber' in v &&
      typeof (v as { toNumber: () => number }).toNumber === 'function'
    ) {
      return (v as { toNumber: () => number }).toNumber();
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const dateOnly = (d: unknown) =>
    d instanceof Date ? d.toISOString().slice(0, 10) : null;
  return {
    employeeCode: (member.employeeCode as string | null) ?? null,
    jobTitle: (member.jobTitle as string | null) ?? null,
    employmentType: (member.employmentType as string | null) ?? null,
    payType: (member.payType as string | null) ?? null,
    basePay: num(member.basePay),
    hireDate: dateOnly(member.hireDate),
    probationEndDate: dateOnly(member.probationEndDate),
    emergencyContactName:
      (member.emergencyContactName as string | null) ?? null,
    emergencyContactPhone:
      (member.emergencyContactPhone as string | null) ?? null,
    hrNotes: (member.hrNotes as string | null) ?? null,
    annualLeaveBalanceDays: num(member.annualLeaveBalanceDays) ?? 0,
    bankName: (member.bankName as string | null) ?? null,
    bankAccountNumber: (member.bankAccountNumber as string | null) ?? null,
    tinNumber: (member.tinNumber as string | null) ?? null,
    pensionExempt: Boolean(member.pensionExempt),
  };
}

export function buildHrPatch(dto: UpdateAdminStaffDto) {
  const data: Record<string, unknown> = {};
  if (dto.employeeCode !== undefined) {
    data.employeeCode = dto.employeeCode.trim() || null;
  }
  if (dto.jobTitle !== undefined) {
    data.jobTitle = dto.jobTitle.trim() || null;
  }
  if (dto.employmentType !== undefined) {
    data.employmentType = dto.employmentType;
  }
  if (dto.payType !== undefined) {
    data.payType = dto.payType;
  }
  if (dto.basePay !== undefined) {
    data.basePay = dto.basePay;
  }
  if (dto.hireDate !== undefined) {
    data.hireDate = dto.hireDate ? new Date(dto.hireDate) : null;
  }
  if (dto.probationEndDate !== undefined) {
    data.probationEndDate = dto.probationEndDate
      ? new Date(dto.probationEndDate)
      : null;
  }
  if (dto.emergencyContactName !== undefined) {
    data.emergencyContactName = dto.emergencyContactName.trim() || null;
  }
  if (dto.emergencyContactPhone !== undefined) {
    data.emergencyContactPhone = dto.emergencyContactPhone.trim() || null;
  }
  if (dto.hrNotes !== undefined) {
    data.hrNotes = dto.hrNotes.trim() || null;
  }
  if (dto.annualLeaveBalanceDays !== undefined) {
    data.annualLeaveBalanceDays = dto.annualLeaveBalanceDays;
  }
  if (dto.bankName !== undefined) {
    data.bankName = dto.bankName.trim() || null;
  }
  if (dto.bankAccountNumber !== undefined) {
    data.bankAccountNumber = dto.bankAccountNumber.trim() || null;
  }
  if (dto.tinNumber !== undefined) {
    data.tinNumber = dto.tinNumber.trim() || null;
  }
  if (dto.pensionExempt !== undefined) {
    data.pensionExempt = dto.pensionExempt;
  }
  return data;
}

export function toShiftDto(shift: {
  id: string;
  name: string;
  startLocalTime: Date;
  endLocalTime: Date;
  graceMinutes: number;
  status: string;
}): AdminShiftDefinitionDto {
  return {
    id: shift.id,
    name: shift.name,
    startLocalTime: formatTime(shift.startLocalTime),
    endLocalTime: formatTime(shift.endLocalTime),
    graceMinutes: shift.graceMinutes,
    status: shift.status,
  };
}

export function resolveRoleCode(role: string): string {
  const mapped = UI_ROLE_TO_CODE[role] || UI_ROLE_TO_CODE[role.toLowerCase()];
  if (!mapped) {
    throw new UnprocessableEntityException({
      status: 422,
      errors: { role: 'invalid' },
    });
  }
  return mapped;
}

/** Accepts "HH:mm" or "HH:mm:ss" (browsers often send seconds). */
function parseHm(hhmm: string): { hours: number; minutes: number } {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(hhmm ?? '').trim());
  if (!match) {
    throw new UnprocessableEntityException({
      status: 422,
      errors: { time: 'Time must be HH:mm' },
    });
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    throw new UnprocessableEntityException({
      status: 422,
      errors: { time: 'Time must be HH:mm' },
    });
  }
  return { hours, minutes };
}

export function timeToDate(hhmm: string): Date {
  const { hours, minutes } = parseHm(hhmm);
  return new Date(Date.UTC(1970, 0, 1, hours, minutes, 0));
}

export function formatTime(value: Date | string): string {
  if (typeof value === 'string') {
    const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
    if (match) {
      return `${match[1].padStart(2, '0')}:${match[2]}`;
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  const hours = date.getUTCHours().toString().padStart(2, '0');
  const minutes = date.getUTCMinutes().toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}

export function computeShiftWindowDates(
  startLocalTime: Date,
  endLocalTime: Date,
): { startAt: Date; endAt: Date } {
  const now = new Date();
  const startH = startLocalTime.getUTCHours();
  const startM = startLocalTime.getUTCMinutes();
  const endH = endLocalTime.getUTCHours();
  const endM = endLocalTime.getUTCMinutes();

  const startAt = new Date(now);
  startAt.setUTCHours(startH, startM, 0, 0);

  const endAt = new Date(now);
  endAt.setUTCHours(endH, endM, 0, 0);

  if (endAt <= startAt) {
    // Overnight shift spans to the next day
    endAt.setUTCDate(endAt.getUTCDate() + 1);
  }
  return { startAt, endAt };
}
