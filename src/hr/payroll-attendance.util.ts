import type { Prisma } from '@prisma/client';

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function dec(n: number | string | Prisma.Decimal | null | undefined): number {
  if (n == null) return 0;
  if (typeof n === 'number') return n;
  if (typeof n === 'string') return Number(n) || 0;
  return n.toNumber();
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function toYmdUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function weekdayCodeUtc(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00.000Z`);
  return WEEKDAY_NAMES[d.getUTCDay()] ?? 'Mon';
}

export function eachYmdInclusive(startYmd: string, endYmd: string): string[] {
  const out: string[] = [];
  if (!startYmd || !endYmd || endYmd < startYmd) return out;
  const cursor = new Date(`${startYmd}T12:00:00.000Z`);
  const endTs = new Date(`${endYmd}T12:00:00.000Z`).getTime();
  while (cursor.getTime() <= endTs) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

export type AttendanceSnapshotInput = {
  periodStart: Date;
  periodEnd: Date;
  payType: string | null;
  basePay: number | null;
  hireDate?: Date | null;
  deactivatedAt?: Date | null;
  workingDays?: string[] | null;
  sessions: Array<{
    clockInAt: Date;
    clockOutAt: Date | null;
    businessDate: Date;
  }>;
  leaves: Array<{
    startDate: Date;
    endDate: Date;
    isPaid: boolean;
  }>;
  now?: Date;
};

export type AttendanceSnapshotResult =
  | { included: false }
  | {
      included: true;
      scheduledDays: number;
      payableDays: number;
      workedDays: number;
      paidLeaveDays: number;
      unpaidLeaveDays: number;
      absentDays: number;
      regularHours: number | null;
      openShiftCount: number;
      baseGross: number;
      proratedNote: string | null;
      suggestedAbsencePerDay: number;
    };

export function computeAttendanceSnapshot(
  input: AttendanceSnapshotInput,
): AttendanceSnapshotResult {
  const periodStartYmd = toYmdUtc(input.periodStart);
  const periodEndYmd = toYmdUtc(input.periodEnd);
  const hireYmd = input.hireDate ? toYmdUtc(input.hireDate) : null;
  const endYmd = input.deactivatedAt ? toYmdUtc(input.deactivatedAt) : null;

  if (hireYmd && hireYmd > periodEndYmd) return { included: false };
  if (endYmd && endYmd < periodStartYmd) return { included: false };

  const effectiveStart =
    hireYmd && hireYmd > periodStartYmd ? hireYmd : periodStartYmd;
  const effectiveEnd =
    endYmd && endYmd < periodEndYmd ? endYmd : periodEndYmd;
  if (effectiveEnd < effectiveStart) return { included: false };

  const workingSet =
    input.workingDays && input.workingDays.length > 0
      ? new Set(input.workingDays)
      : null;
  const isWorkingDay = (ymd: string) =>
    workingSet ? workingSet.has(weekdayCodeUtc(ymd)) : true;

  const periodDays = eachYmdInclusive(periodStartYmd, periodEndYmd);
  const scheduledDays = periodDays.filter(isWorkingDay).length;

  const activeDays = eachYmdInclusive(effectiveStart, effectiveEnd).filter(
    isWorkingDay,
  );
  const payableDays = activeDays.length;

  const workedDaySet = new Set<string>();
  let regularHoursSum = 0;
  let openShiftCount = 0;

  const endExclusive = new Date(input.periodEnd);
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
  const now = input.now ?? new Date();
  const hourCap =
    now.getTime() < endExclusive.getTime() ? now : endExclusive;

  for (const s of input.sessions) {
    const bYmd = toYmdUtc(s.businessDate ?? s.clockInAt);
    if (bYmd >= effectiveStart && bYmd <= effectiveEnd) {
      workedDaySet.add(bYmd);
    }
    if (s.clockOutAt == null) openShiftCount += 1;
    const rawOut = s.clockOutAt ?? hourCap;
    const clampedOut =
      rawOut.getTime() > hourCap.getTime() ? hourCap : rawOut;
    const ms = clampedOut.getTime() - s.clockInAt.getTime();
    if (ms > 0) regularHoursSum += ms / 3_600_000;
  }

  const workedDays = workedDaySet.size;
  const paidLeaveSet = new Set<string>();
  const unpaidLeaveSet = new Set<string>();

  for (const day of activeDays) {
    if (workedDaySet.has(day)) continue;
    let paidHit = false;
    let unpaidHit = false;
    for (const leave of input.leaves) {
      const lStart = toYmdUtc(leave.startDate);
      const lEnd = toYmdUtc(leave.endDate);
      if (day >= lStart && day <= lEnd) {
        if (leave.isPaid) paidHit = true;
        else unpaidHit = true;
      }
    }
    if (paidHit) paidLeaveSet.add(day);
    else if (unpaidHit) unpaidLeaveSet.add(day);
  }

  const paidLeaveDays = paidLeaveSet.size;
  const unpaidLeaveDays = unpaidLeaveSet.size;
  const absentDays = Math.max(
    0,
    payableDays - workedDays - paidLeaveDays - unpaidLeaveDays,
  );

  const payType = input.payType ?? 'SALARY';
  const basePay = input.basePay ?? 0;
  const regularHours =
    payType === 'HOURLY' ? round2(regularHoursSum) : null;

  let baseGross = 0;
  let proratedNote: string | null = null;

  if (payType === 'HOURLY') {
    baseGross = round2((regularHours ?? 0) * basePay);
  } else if (payType === 'DAILY') {
    const billableDays = workedDays + paidLeaveDays;
    baseGross = round2(billableDays * basePay);
    proratedNote = `${basePay.toLocaleString('en')} ETB/day`;
  } else {
    // SALARY (prorate when hired or ended mid-period)
    if (scheduledDays > 0 && payableDays < scheduledDays) {
      baseGross = round2(basePay * (payableDays / scheduledDays));
      if (hireYmd && hireYmd > periodStartYmd && endYmd && endYmd < periodEndYmd) {
        proratedNote = `Active ${effectiveStart} – ${effectiveEnd} · ${payableDays}/${scheduledDays}d`;
      } else if (hireYmd && hireYmd > periodStartYmd) {
        proratedNote = `Hired ${hireYmd} · ${payableDays}/${scheduledDays}d`;
      } else if (endYmd && endYmd < periodEndYmd) {
        proratedNote = `Ended ${endYmd} · ${payableDays}/${scheduledDays}d`;
      }
    } else {
      baseGross = round2(basePay);
    }
  }

  const suggestedAbsencePerDay =
    payType === 'SALARY' && scheduledDays > 0
      ? round2(basePay / scheduledDays)
      : payType === 'DAILY'
        ? round2(basePay)
        : 0;

  return {
    included: true,
    scheduledDays,
    payableDays,
    workedDays,
    paidLeaveDays,
    unpaidLeaveDays,
    absentDays,
    regularHours,
    openShiftCount,
    baseGross,
    proratedNote,
    suggestedAbsencePerDay,
  };
}

/** Ethiopian monthly employment income tax (Proclamation No. 1395/2025). */
export function computeEthiopianIncomeTax(taxableIncome: number): number {
  const income = round2(Math.max(0, taxableIncome));
  if (income <= 2000) return 0;
  if (income <= 4000) return round2(Math.max(0, income * 0.15 - 300));
  if (income <= 7000) return round2(Math.max(0, income * 0.2 - 500));
  if (income <= 10000) return round2(Math.max(0, income * 0.25 - 850));
  if (income <= 14000) return round2(Math.max(0, income * 0.3 - 1350));
  return round2(Math.max(0, income * 0.35 - 2050));
}

export const DEFAULT_TRANSPORT_EXEMPT_CAP = 600;

export function computeLineAmounts(input: {
  payType: string | null;
  basePay: number | null;
  regularHours: number | null;
  baseGrossOverride?: number;
  payrollMode?: string | null;
  pensionExempt?: boolean;
  transportTaxExemptCap?: number;
  transportAllowance?: number;
  mealAllowance?: number;
  housingAllowance?: number;
  bonusAmount?: number;
  otHours: number;
  otRate: number | null;
  otAmountOverride?: number | null;
  tipAmount?: number;
  absenceDeduction?: number;
  advanceDeduction?: number;
  shortageDeduction?: number;
  otherDeductions?: number;
}) {
  const basePay = input.basePay ?? 0;
  const regularHours = input.regularHours ?? 0;
  let baseGross = 0;
  if (input.baseGrossOverride !== undefined) {
    baseGross = round2(input.baseGrossOverride);
  } else if (input.payType === 'HOURLY') {
    baseGross = round2(regularHours * basePay);
  } else {
    baseGross = round2(basePay);
  }

  let otRate = input.otRate;
  if (otRate == null && input.payType === 'HOURLY' && basePay > 0) {
    otRate = round2(basePay * 1.5);
  }

  let otAmount: number;
  if (input.otAmountOverride != null) {
    otAmount = round2(input.otAmountOverride);
  } else if (otRate != null && input.otHours > 0) {
    otAmount = round2(input.otHours * otRate);
  } else {
    otAmount = 0;
  }

  const transportAllowance = round2(Math.max(0, input.transportAllowance ?? 0));
  const mealAllowance = round2(Math.max(0, input.mealAllowance ?? 0));
  const housingAllowance = round2(Math.max(0, input.housingAllowance ?? 0));
  const bonusAmount = round2(Math.max(0, input.bonusAmount ?? 0));
  const totalAllowances = round2(
    transportAllowance + mealAllowance + housingAllowance + bonusAmount,
  );

  const tipAmount = round2(Math.max(0, input.tipAmount ?? 0));
  const absenceDeduction = round2(Math.max(0, input.absenceDeduction ?? 0));
  const advanceDeduction = round2(Math.max(0, input.advanceDeduction ?? 0));
  const shortageDeduction = round2(Math.max(0, input.shortageDeduction ?? 0));
  const otherDeductions = round2(Math.max(0, input.otherDeductions ?? 0));

  let taxableIncome = 0;
  let incomeTax = 0;
  let employeePension = 0;
  let employerPension = 0;

  if (input.payrollMode === 'ETHIOPIAN_TAX') {
    const exemptCap = Math.max(
      0,
      input.transportTaxExemptCap ?? DEFAULT_TRANSPORT_EXEMPT_CAP,
    );
    const taxableTransport = Math.max(0, transportAllowance - exemptCap);
    const earnedBasic = Math.max(0, baseGross - absenceDeduction);
    taxableIncome = round2(
      earnedBasic +
        taxableTransport +
        mealAllowance +
        housingAllowance +
        bonusAmount +
        otAmount,
    );
    incomeTax = computeEthiopianIncomeTax(taxableIncome);
    const pensionBasis = !input.pensionExempt ? earnedBasic : 0;
    employeePension = round2(pensionBasis * 0.07);
    employerPension = round2(pensionBasis * 0.11);
  }

  const deductions = round2(
    incomeTax +
      employeePension +
      absenceDeduction +
      advanceDeduction +
      shortageDeduction +
      otherDeductions,
  );
  const gross = round2(baseGross + totalAllowances + otAmount + tipAmount);
  const net = round2(Math.max(0, gross - deductions));

  return {
    baseGross,
    transportAllowance,
    mealAllowance,
    housingAllowance,
    bonusAmount,
    totalAllowances,
    otRate: otRate ?? null,
    otAmount,
    tipAmount,
    taxableIncome,
    incomeTax,
    employeePension,
    employerPension,
    absenceDeduction,
    advanceDeduction,
    shortageDeduction,
    otherDeductions,
    deductions,
    gross,
    net,
  };
}

const ETH_MONTH_NAMES_EN = [
  'Meskerem',
  'Tikimt',
  'Hidar',
  'Tahsas',
  'Tir',
  'Yakatit',
  'Megabit',
  'Miyazya',
  'Ginbot',
  'Sene',
  'Hamle',
  'Nehase',
  'Pagume',
] as const;

const GREG_MONTH_NAMES_EN = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export function addisTodayYmd(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Addis_Ababa',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function gregToJdn(gy: number, gm: number, gd: number): number {
  const a = Math.floor((14 - gm) / 12);
  const y = gy + 4800 - a;
  const m = gm + 12 * a - 3;
  return (
    gd +
    Math.floor((153 * m + 2) / 5) +
    365 * y +
    Math.floor(y / 4) -
    Math.floor(y / 100) +
    Math.floor(y / 400) -
    32045
  );
}

function ethToGregYmd(ey: number, em: number, ed: number): string {
  const jdn =
    1723856 +
    365 +
    365 * (ey - 1) +
    Math.floor(ey / 4) +
    30 * (em - 1) +
    ed -
    1;
  let l = jdn + 68569;
  const n = Math.floor((4 * l) / 146097);
  l = l - Math.floor((146097 * n + 3) / 4);
  const i = Math.floor((4000 * (l + 1)) / 1461001);
  l = l - Math.floor((1461 * i) / 4) + 31;
  const j = Math.floor((80 * l) / 2447);
  const d = l - Math.floor((2447 * j) / 80);
  l = Math.floor(j / 11);
  const m = j + 2 - 12 * l;
  const y = 100 * (n - 49) + i + l;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function gregYmdToEthParts(ymd: string): {
  year: number;
  month: number;
  day: number;
} {
  const [gy, gm, gd] = ymd.split('-').map(Number);
  const jdn = gregToJdn(gy, gm, gd);
  const r = (jdn - 1723856) % 1461;
  const n = (r % 365) + 365 * Math.floor(r / 1460);
  const year =
    4 * Math.floor((jdn - 1723856) / 1461) +
    Math.floor(r / 365) -
    Math.floor(r / 1460);
  const month = Math.floor(n / 30) + 1;
  const day = (n % 30) + 1;
  return { year, month, day };
}

export function resolveCurrentMonthlyBounds(
  calendarPreference: 'ETHIOPIAN' | 'GREGORIAN',
  todayYmd: string,
): { periodStart: string; periodEnd: string; label: string } {
  if (calendarPreference === 'GREGORIAN') {
    const [gy, gm] = todayYmd.split('-').map(Number);
    const start = `${gy}-${String(gm).padStart(2, '0')}-01`;
    const lastDay = new Date(Date.UTC(gy, gm, 0)).getUTCDate();
    const end = `${gy}-${String(gm).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    const label = `${GREG_MONTH_NAMES_EN[gm - 1] ?? 'Month'} ${gy}`;
    return { periodStart: start, periodEnd: end, label };
  }

  const eth = gregYmdToEthParts(todayYmd);
  const days = eth.month === 13 ? (eth.year % 4 === 3 ? 6 : 5) : 30;
  return {
    periodStart: ethToGregYmd(eth.year, eth.month, 1),
    periodEnd: ethToGregYmd(eth.year, eth.month, days),
    label: `${ETH_MONTH_NAMES_EN[eth.month - 1] ?? 'Month'} ${eth.year}`,
  };
}

export function daysBetweenYmd(fromYmd: string, toYmd: string): number {
  const fromTs = new Date(`${fromYmd}T12:00:00.000Z`).getTime();
  const toTs = new Date(`${toYmd}T12:00:00.000Z`).getTime();
  return Math.round((toTs - fromTs) / 86_400_000);
}

export function isWithinAutoDraftWindow(
  todayYmd: string,
  periodStartYmd: string,
  periodEndYmd: string,
  leadDays: number,
): boolean {
  if (todayYmd < periodStartYmd || todayYmd > periodEndYmd) return false;
  const clampedLead = Math.max(0, Math.min(10, Math.floor(leadDays)));
  const remaining = daysBetweenYmd(todayYmd, periodEndYmd);
  return remaining >= 0 && remaining <= clampedLead;
}
