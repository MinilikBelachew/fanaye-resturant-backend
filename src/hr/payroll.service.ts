import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import type { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  CreatePayrollRunDto,
  MarkPayrollPaidDto,
  PrepareDuePayrollDto,
  UpdatePayrollLineDto,
  UpdatePayrollSettingsDto,
} from './dto/payroll.dto';
import {
  addisTodayYmd,
  computeAttendanceSnapshot,
  computeLineAmounts,
  dec,
  DEFAULT_TRANSPORT_EXEMPT_CAP,
  isWithinAutoDraftWindow,
  resolveCurrentMonthlyBounds,
  round2,
  toYmdUtc,
} from './payroll-attendance.util';

export type CalendarPreference = 'ETHIOPIAN' | 'GREGORIAN';
export type PayrollMode = 'SIMPLE_NET' | 'ETHIOPIAN_TAX';
export type AutoDraftScope = 'PER_BRANCH' | 'COMPANY_WIDE';

function normalizeCalendar(value?: string | null): CalendarPreference {
  return value === 'GREGORIAN' ? 'GREGORIAN' : 'ETHIOPIAN';
}

function normalizePayrollMode(value?: string | null): PayrollMode {
  return value === 'ETHIOPIAN_TAX' ? 'ETHIOPIAN_TAX' : 'SIMPLE_NET';
}

function normalizeAutoDraftScope(value?: string | null): AutoDraftScope {
  return value === 'COMPANY_WIDE' ? 'COMPANY_WIDE' : 'PER_BRANCH';
}

function parseYmdDate(raw: string, fieldName: string): Date {
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(raw)) {
    throw new BadRequestException(`Expected ${fieldName} in YYYY-MM-DD format`);
  }
  const d = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw new BadRequestException(`Invalid ${fieldName}.`);
  }
  return d;
}

@Injectable()
export class PayrollService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async requireManage(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('No restaurant on this account.');
    }
    const allowed =
      this.casl.can(context, 'manage', 'Staff') ||
      this.casl.can(context, 'manage', 'all');
    if (!allowed) {
      throw new ForbiddenException('Payroll is for managers and owners.');
    }
    return context;
  }

  isOwner(context: AuthContextDto) {
    return context.roleCode === 'OWNER_ADMIN' || context.roleCode === 'OWNER';
  }

  private async assertTenantBranch(tenantId: string, branchId: string) {
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, tenantId },
      select: { id: true, name: true },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found.');
    }
    return branch;
  }

  private async resolveListBranchFilter(
    context: AuthContextDto,
    branchId?: string,
  ): Promise<string | null | undefined> {
    if (this.isOwner(context)) {
      if (!branchId || branchId === 'all') return undefined;
      if (branchId === 'tenant') return null;
      await this.assertTenantBranch(context.tenantId!, branchId);
      return branchId;
    }
    if (!context.branchId) {
      throw new ForbiddenException('No branch on this account.');
    }
    return context.branchId;
  }

  private async resolveCreateBranchId(
    context: AuthContextDto,
    branchId?: string,
  ): Promise<string | null> {
    if (this.isOwner(context)) {
      if (!branchId || branchId === 'all' || branchId === 'tenant') {
        return null;
      }
      await this.assertTenantBranch(context.tenantId!, branchId);
      return branchId;
    }
    if (!context.branchId) {
      throw new ForbiddenException('No branch on this account.');
    }
    return context.branchId;
  }

  assertRunAccess(context: AuthContextDto, run: { branchId: string | null }) {
    if (!this.isOwner(context) && run.branchId !== context.branchId) {
      throw new ForbiddenException('This payroll run belongs to another branch.');
    }
  }

  async getTenantTaxConfig(tenantId: string) {
    const row = await this.prisma.tenantSettings.findUnique({
      where: { tenantId },
      select: { transportTaxExemptCap: true },
    });
    return {
      transportTaxExemptCap:
        row?.transportTaxExemptCap != null
          ? round2(dec(row.transportTaxExemptCap))
          : DEFAULT_TRANSPORT_EXEMPT_CAP,
    };
  }

  private async resolveEffectiveSettings(
    tenantId: string,
    branchId: string | null,
  ) {
    const [tenantSettings, branchRow, branchSettings] = await Promise.all([
      this.prisma.tenantSettings.findUnique({
        where: { tenantId },
        select: {
          calendarPreference: true,
          payrollMode: true,
          transportTaxExemptCap: true,
          payrollAutoDraftEnabled: true,
          payrollAutoDraftLeadDays: true,
          payrollAutoDraftScope: true,
        },
      }),
      branchId
        ? this.prisma.branch.findFirst({
            where: { id: branchId, tenantId },
            select: { id: true, name: true },
          })
        : Promise.resolve(null),
      branchId
        ? this.prisma.branchSettings.findUnique({
            where: { branchId },
            select: {
              calendarPreferenceOverride: true,
              payrollModeOverride: true,
            },
          })
        : Promise.resolve(null),
    ]);

    const tenantCalendarPreference = normalizeCalendar(
      tenantSettings?.calendarPreference,
    );
    const tenantPayrollMode = normalizePayrollMode(tenantSettings?.payrollMode);
    const branchCalendarPreferenceOverride =
      branchSettings?.calendarPreferenceOverride
        ? normalizeCalendar(branchSettings.calendarPreferenceOverride)
        : null;
    const branchPayrollModeOverride = branchSettings?.payrollModeOverride
      ? normalizePayrollMode(branchSettings.payrollModeOverride)
      : null;

    return {
      branchId: branchRow?.id ?? null,
      branchName: branchRow?.name ?? null,
      tenantCalendarPreference,
      tenantPayrollMode,
      branchCalendarPreferenceOverride,
      branchPayrollModeOverride,
      calendarPreference:
        branchCalendarPreferenceOverride ?? tenantCalendarPreference,
      payrollMode: branchPayrollModeOverride ?? tenantPayrollMode,
      calendarPreferenceSource: (branchCalendarPreferenceOverride
        ? 'branch'
        : 'tenant') as 'branch' | 'tenant',
      payrollModeSource: (branchPayrollModeOverride
        ? 'branch'
        : 'tenant') as 'branch' | 'tenant',
      transportTaxExemptCap:
        tenantSettings?.transportTaxExemptCap != null
          ? round2(dec(tenantSettings.transportTaxExemptCap))
          : DEFAULT_TRANSPORT_EXEMPT_CAP,
      payrollAutoDraftEnabled: Boolean(
        tenantSettings?.payrollAutoDraftEnabled,
      ),
      payrollAutoDraftLeadDays:
        tenantSettings?.payrollAutoDraftLeadDays != null
          ? Math.max(
              0,
              Math.min(10, Math.floor(tenantSettings.payrollAutoDraftLeadDays)),
            )
          : 2,
      payrollAutoDraftScope: normalizeAutoDraftScope(
        tenantSettings?.payrollAutoDraftScope,
      ),
    };
  }

  async getSettings(userId: string, branchId?: string) {
    const context = await this.requireManage(userId);
    const targetBranch = await this.resolveCreateBranchId(context, branchId);
    return {
      data: await this.resolveEffectiveSettings(
        context.tenantId!,
        targetBranch,
      ),
    };
  }

  async updateSettings(userId: string, dto: UpdatePayrollSettingsDto) {
    const context = await this.requireManage(userId);
    const tenantId = context.tenantId!;

    const updatesTenantDefaults =
      dto.calendarPreference !== undefined ||
      dto.payrollMode !== undefined ||
      dto.transportTaxExemptCap !== undefined ||
      dto.payrollAutoDraftEnabled !== undefined ||
      dto.payrollAutoDraftLeadDays !== undefined ||
      dto.payrollAutoDraftScope !== undefined;
    if (updatesTenantDefaults && !this.isOwner(context)) {
      throw new ForbiddenException(
        'Only restaurant owners can update tenant payroll defaults.',
      );
    }

    if (updatesTenantDefaults) {
      await this.prisma.tenantSettings.upsert({
        where: { tenantId },
        create: {
          tenantId,
          calendarPreference: normalizeCalendar(dto.calendarPreference),
          payrollMode: normalizePayrollMode(dto.payrollMode),
          transportTaxExemptCap:
            dto.transportTaxExemptCap !== undefined
              ? round2(dto.transportTaxExemptCap)
              : DEFAULT_TRANSPORT_EXEMPT_CAP,
          payrollAutoDraftEnabled: Boolean(dto.payrollAutoDraftEnabled),
          payrollAutoDraftLeadDays:
            dto.payrollAutoDraftLeadDays !== undefined
              ? Math.max(0, Math.min(10, Math.floor(dto.payrollAutoDraftLeadDays)))
              : 2,
          payrollAutoDraftScope: normalizeAutoDraftScope(
            dto.payrollAutoDraftScope,
          ),
          updatedByMembershipId: context.staffMembershipId,
        },
        update: {
          ...(dto.calendarPreference !== undefined
            ? {
                calendarPreference: normalizeCalendar(dto.calendarPreference),
              }
            : {}),
          ...(dto.payrollMode !== undefined
            ? { payrollMode: normalizePayrollMode(dto.payrollMode) }
            : {}),
          ...(dto.transportTaxExemptCap !== undefined
            ? { transportTaxExemptCap: round2(dto.transportTaxExemptCap) }
            : {}),
          ...(dto.payrollAutoDraftEnabled !== undefined
            ? { payrollAutoDraftEnabled: Boolean(dto.payrollAutoDraftEnabled) }
            : {}),
          ...(dto.payrollAutoDraftLeadDays !== undefined
            ? {
                payrollAutoDraftLeadDays: Math.max(
                  0,
                  Math.min(10, Math.floor(dto.payrollAutoDraftLeadDays)),
                ),
              }
            : {}),
          ...(dto.payrollAutoDraftScope !== undefined
            ? {
                payrollAutoDraftScope: normalizeAutoDraftScope(
                  dto.payrollAutoDraftScope,
                ),
              }
            : {}),
          updatedByMembershipId: context.staffMembershipId,
        },
      });
    }

    const updatesBranchOverrides =
      dto.calendarPreferenceOverride !== undefined ||
      dto.payrollModeOverride !== undefined;
    let targetBranchId: string | null = null;
    if (this.isOwner(context)) {
      if (dto.branchId) {
        await this.assertTenantBranch(tenantId, dto.branchId);
        targetBranchId = dto.branchId;
      } else if (updatesBranchOverrides && context.branchId) {
        targetBranchId = context.branchId;
      }
    } else {
      if (!context.branchId) {
        throw new ForbiddenException('No branch on this account.');
      }
      if (dto.branchId && dto.branchId !== context.branchId) {
        throw new ForbiddenException(
          'You can only update settings for your own branch.',
        );
      }
      targetBranchId = context.branchId;
    }

    if (updatesBranchOverrides) {
      if (!targetBranchId) {
        throw new BadRequestException(
          'Select a branch to set a branch-level override.',
        );
      }
      const nextCalendarOverride =
        dto.calendarPreferenceOverride === undefined
          ? undefined
          : dto.calendarPreferenceOverride === null
            ? null
            : normalizeCalendar(dto.calendarPreferenceOverride);
      const nextPayrollOverride =
        dto.payrollModeOverride === undefined
          ? undefined
          : dto.payrollModeOverride === null
            ? null
            : normalizePayrollMode(dto.payrollModeOverride);

      await this.prisma.branchSettings.upsert({
        where: { branchId: targetBranchId },
        create: {
          branchId: targetBranchId,
          tenantId,
          ...(nextCalendarOverride !== undefined
            ? { calendarPreferenceOverride: nextCalendarOverride }
            : {}),
          ...(nextPayrollOverride !== undefined
            ? { payrollModeOverride: nextPayrollOverride }
            : {}),
          updatedByMembershipId: context.staffMembershipId,
        },
        update: {
          ...(nextCalendarOverride !== undefined
            ? { calendarPreferenceOverride: nextCalendarOverride }
            : {}),
          ...(nextPayrollOverride !== undefined
            ? { payrollModeOverride: nextPayrollOverride }
            : {}),
          updatedByMembershipId: context.staffMembershipId,
        },
      });
    }

    return {
      data: await this.resolveEffectiveSettings(tenantId, targetBranchId),
    };
  }

  toRunDto(run: {
    id: string;
    status: string;
    periodStart: Date;
    periodEnd: Date;
    label: string | null;
    currencyCode: string;
    branchId: string | null;
    branch?: { name: string } | null;
    calendarMode?: string | null;
    payrollMode?: string | null;
    totalGross: Prisma.Decimal | number;
    totalAllowances?: Prisma.Decimal | number;
    totalOt: Prisma.Decimal | number;
    totalTips: Prisma.Decimal | number;
    totalIncomeTax?: Prisma.Decimal | number;
    totalEmployeePension?: Prisma.Decimal | number;
    totalEmployerPension?: Prisma.Decimal | number;
    totalDeductions: Prisma.Decimal | number;
    totalNet: Prisma.Decimal | number;
    approvedAt: Date | null;
    paidAt: Date | null;
    createdAt: Date;
    _count?: { lines: number };
    lines?: unknown[];
  }) {
    return {
      id: run.id,
      status: run.status,
      periodStart: toYmdUtc(run.periodStart),
      periodEnd: toYmdUtc(run.periodEnd),
      label: run.label,
      currencyCode: run.currencyCode,
      branchId: run.branchId,
      branchName: run.branch?.name ?? null,
      calendarMode: run.calendarMode ?? null,
      payrollMode: run.payrollMode ?? null,
      totalGross: dec(run.totalGross),
      totalAllowances: dec(run.totalAllowances),
      totalOt: dec(run.totalOt),
      totalTips: dec(run.totalTips),
      totalIncomeTax: dec(run.totalIncomeTax),
      totalEmployeePension: dec(run.totalEmployeePension),
      totalEmployerPension: dec(run.totalEmployerPension),
      totalDeductions: dec(run.totalDeductions),
      totalNet: dec(run.totalNet),
      approvedAt: run.approvedAt?.toISOString() ?? null,
      paidAt: run.paidAt?.toISOString() ?? null,
      createdAt: run.createdAt.toISOString(),
      lineCount: run._count?.lines ?? run.lines?.length ?? 0,
    };
  }

  toLineDto(
    line: {
      id: string;
      runId: string;
      staffMembershipId: string;
      staffName: string;
      roleCode: string | null;
      payType: string | null;
      basePay: Prisma.Decimal | number | null;
      bankName?: string | null;
      bankAccountNumber?: string | null;
      tinNumber?: string | null;
      pensionExempt?: boolean;
      regularHours: Prisma.Decimal | number | null;
      scheduledDays?: number;
      payableDays?: number;
      workedDays?: number;
      paidLeaveDays?: Prisma.Decimal | number;
      unpaidLeaveDays?: Prisma.Decimal | number;
      absentDays?: number;
      absenceStatus?: string;
      absenceDeduction?: Prisma.Decimal | number;
      advanceDeduction?: Prisma.Decimal | number;
      shortageDeduction?: Prisma.Decimal | number;
      otherDeductions?: Prisma.Decimal | number;
      proratedNote?: string | null;
      transportAllowance?: Prisma.Decimal | number;
      mealAllowance?: Prisma.Decimal | number;
      housingAllowance?: Prisma.Decimal | number;
      bonusAmount?: Prisma.Decimal | number;
      otHours: Prisma.Decimal | number;
      otRate: Prisma.Decimal | number | null;
      otAmount: Prisma.Decimal | number;
      tipAmount: Prisma.Decimal | number;
      baseGross: Prisma.Decimal | number;
      taxableIncome?: Prisma.Decimal | number;
      incomeTax?: Prisma.Decimal | number;
      employeePension?: Prisma.Decimal | number;
      employerPension?: Prisma.Decimal | number;
      deductions: Prisma.Decimal | number;
      gross: Prisma.Decimal | number;
      net: Prisma.Decimal | number;
      payMethod: string | null;
      paidAt: Date | null;
      notes: string | null;
    },
    openShiftCount = 0,
  ) {
    const transportAllowance = dec(line.transportAllowance);
    const mealAllowance = dec(line.mealAllowance);
    const housingAllowance = dec(line.housingAllowance);
    const bonusAmount = dec(line.bonusAmount);
    return {
      id: line.id,
      runId: line.runId,
      staffMembershipId: line.staffMembershipId,
      staffName: line.staffName,
      roleCode: line.roleCode,
      payType: line.payType,
      basePay: line.basePay == null ? null : dec(line.basePay),
      bankName: line.bankName ?? null,
      bankAccountNumber: line.bankAccountNumber ?? null,
      tinNumber: line.tinNumber ?? null,
      pensionExempt: Boolean(line.pensionExempt),
      regularHours: line.regularHours == null ? null : dec(line.regularHours),
      scheduledDays: line.scheduledDays ?? 0,
      payableDays: line.payableDays ?? 0,
      workedDays: line.workedDays ?? 0,
      paidLeaveDays: dec(line.paidLeaveDays),
      unpaidLeaveDays: dec(line.unpaidLeaveDays),
      absentDays: line.absentDays ?? 0,
      absenceStatus: line.absenceStatus ?? 'NONE',
      absenceDeduction: dec(line.absenceDeduction),
      advanceDeduction: dec(line.advanceDeduction),
      shortageDeduction: dec(line.shortageDeduction),
      otherDeductions: dec(line.otherDeductions),
      proratedNote: line.proratedNote ?? null,
      transportAllowance,
      mealAllowance,
      housingAllowance,
      bonusAmount,
      totalAllowances: round2(
        transportAllowance + mealAllowance + housingAllowance + bonusAmount,
      ),
      otHours: dec(line.otHours),
      otRate: line.otRate == null ? null : dec(line.otRate),
      otAmount: dec(line.otAmount),
      tipAmount: dec(line.tipAmount),
      baseGross: dec(line.baseGross),
      taxableIncome: dec(line.taxableIncome),
      incomeTax: dec(line.incomeTax),
      employeePension: dec(line.employeePension),
      employerPension: dec(line.employerPension),
      deductions: dec(line.deductions),
      gross: dec(line.gross),
      net: dec(line.net),
      payMethod: line.payMethod,
      paidAt: line.paidAt?.toISOString() ?? null,
      notes: line.notes,
      openShiftCount,
    };
  }

  async refreshRunTotals(runId: string) {
    const agg = await this.prisma.payrollLine.aggregate({
      where: { runId },
      _sum: {
        baseGross: true,
        transportAllowance: true,
        mealAllowance: true,
        housingAllowance: true,
        bonusAmount: true,
        otAmount: true,
        tipAmount: true,
        incomeTax: true,
        employeePension: true,
        employerPension: true,
        deductions: true,
        net: true,
        gross: true,
      },
    });
    const totalAllowances = round2(
      dec(agg._sum.transportAllowance) +
        dec(agg._sum.mealAllowance) +
        dec(agg._sum.housingAllowance) +
        dec(agg._sum.bonusAmount),
    );
    await this.prisma.payrollRun.update({
      where: { id: runId },
      data: {
        totalGross: agg._sum.gross ?? 0,
        totalAllowances,
        totalOt: agg._sum.otAmount ?? 0,
        totalTips: agg._sum.tipAmount ?? 0,
        totalIncomeTax: agg._sum.incomeTax ?? 0,
        totalEmployeePension: agg._sum.employeePension ?? 0,
        totalEmployerPension: agg._sum.employerPension ?? 0,
        totalDeductions: agg._sum.deductions ?? 0,
        totalNet: agg._sum.net ?? 0,
      },
    });
  }

  private async getOpenShiftCounts(
    membershipIds: string[],
    periodStart: Date,
    periodEnd: Date,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (membershipIds.length === 0) return counts;
    const endExclusive = new Date(periodEnd);
    endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);

    const grouped = await this.prisma.shiftSession.groupBy({
      by: ['staffMembershipId'],
      where: {
        staffMembershipId: { in: membershipIds },
        clockInAt: { gte: periodStart, lt: endExclusive },
        clockOutAt: null,
      },
      _count: { _all: true },
    });
    for (const row of grouped) {
      counts.set(row.staffMembershipId, row._count._all);
    }
    return counts;
  }

  private async loadActiveScopeMembers(
    tenantId: string,
    branchId: string | null,
  ) {
    return this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        ...(branchId
          ? {
              branchAssignments: {
                some: { branchId, status: 'ACTIVE' },
              },
            }
          : {}),
      },
      include: {
        roleAssignments: {
          where: { status: 'ACTIVE' },
          include: { role: true },
          take: 1,
          orderBy: { grantedAt: 'desc' },
        },
      },
      orderBy: { employeeDisplayName: 'asc' },
    });
  }

  private async loadPeriodAttendanceInputs(
    tenantId: string,
    membershipIds: string[],
    periodStart: Date,
    periodEnd: Date,
  ) {
    if (membershipIds.length === 0) {
      return {
        sessionsByMember: new Map<
          string,
          Array<{ clockInAt: Date; clockOutAt: Date | null; businessDate: Date }>
        >(),
        leavesByMember: new Map<
          string,
          Array<{ startDate: Date; endDate: Date; isPaid: boolean }>
        >(),
      };
    }

    const endExclusive = new Date(periodEnd);
    endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);

    const [sessions, leaves] = await Promise.all([
      this.prisma.shiftSession.findMany({
        where: {
          tenantId,
          staffMembershipId: { in: membershipIds },
          clockInAt: { gte: periodStart, lt: endExclusive },
        },
        select: {
          staffMembershipId: true,
          clockInAt: true,
          clockOutAt: true,
          businessDate: true,
        },
      }),
      this.prisma.staffLeaveRequest.findMany({
        where: {
          tenantId,
          staffMembershipId: { in: membershipIds },
          status: 'APPROVED',
          startDate: { lte: periodEnd },
          endDate: { gte: periodStart },
        },
        select: {
          staffMembershipId: true,
          startDate: true,
          endDate: true,
          leaveTypeRef: { select: { isPaid: true } },
        },
      }),
    ]);

    const sessionsByMember = new Map<
      string,
      Array<{ clockInAt: Date; clockOutAt: Date | null; businessDate: Date }>
    >();
    for (const s of sessions) {
      const list = sessionsByMember.get(s.staffMembershipId) ?? [];
      list.push({
        clockInAt: s.clockInAt,
        clockOutAt: s.clockOutAt,
        businessDate: s.businessDate,
      });
      sessionsByMember.set(s.staffMembershipId, list);
    }

    const leavesByMember = new Map<
      string,
      Array<{ startDate: Date; endDate: Date; isPaid: boolean }>
    >();
    for (const l of leaves) {
      const list = leavesByMember.get(l.staffMembershipId) ?? [];
      list.push({
        startDate: l.startDate,
        endDate: l.endDate,
        isPaid: l.leaveTypeRef?.isPaid ?? true,
      });
      leavesByMember.set(l.staffMembershipId, list);
    }

    return { sessionsByMember, leavesByMember };
  }

  private async attachOpenAdvancesToLine(
    tenantId: string,
    lineId: string,
    staffMembershipId: string,
    periodEnd: Date,
  ): Promise<number> {
    const openAdvances = await this.prisma.staffAdvance.findMany({
      where: {
        tenantId,
        staffMembershipId,
        status: 'OPEN',
        givenDate: { lte: periodEnd },
      },
      select: { id: true, amount: true },
    });

    if (openAdvances.length > 0) {
      await this.prisma.staffAdvance.updateMany({
        where: { id: { in: openAdvances.map((a) => a.id) } },
        data: { status: 'APPLIED', payrollLineId: lineId },
      });
    }

    const agg = await this.prisma.staffAdvance.aggregate({
      where: { payrollLineId: lineId, status: { in: ['APPLIED', 'SETTLED'] } },
      _sum: { amount: true },
    });
    return round2(dec(agg._sum.amount));
  }

  private async releaseLinkedDeductionsForLines(lineIds: string[]) {
    if (lineIds.length === 0) return;
    await Promise.all([
      this.prisma.staffAdvance.updateMany({
        where: { payrollLineId: { in: lineIds }, status: 'APPLIED' },
        data: { status: 'OPEN', payrollLineId: null },
      }),
      this.prisma.cashierReconciliation.updateMany({
        where: {
          shortagePayrollLineId: { in: lineIds },
          shortageSettledAt: null,
        },
        data: { shortagePayrollLineId: null },
      }),
      this.prisma.dailyCloseWaiterLine.updateMany({
        where: {
          shortagePayrollLineId: { in: lineIds },
          shortageSettledAt: null,
        },
        data: { shortagePayrollLineId: null },
      }),
    ]);
  }

  async listRuns(
    userId: string,
    branchId?: string,
    pageRaw?: number,
    limitRaw?: number,
    month?: string,
    from?: string,
    to?: string,
  ) {
    const context = await this.requireManage(userId);
    const scopeBranch = await this.resolveListBranchFilter(context, branchId);
    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 25));

    let periodFilter: Prisma.DateTimeFilter<'PayrollRun'> | undefined;
    if (from || to) {
      const gte = from ? parseYmdDate(from, 'from') : undefined;
      const lte = to ? parseYmdDate(to, 'to') : undefined;
      if (gte && lte && lte < gte) {
        throw new BadRequestException('to must be on or after from.');
      }
      periodFilter = {
        ...(gte ? { gte } : {}),
        ...(lte ? { lte } : {}),
      };
    } else if (month) {
      if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) {
        throw new BadRequestException('Expected month in YYYY-MM format');
      }
      const start = new Date(month + '-01T00:00:00Z');
      periodFilter = {
        gte: start,
        lt: new Date(
          Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1),
        ),
      };
    }

    const where: Prisma.PayrollRunWhereInput = {
      ...(periodFilter ? { periodStart: periodFilter } : {}),
      tenantId: context.tenantId!,
      ...(scopeBranch !== undefined ? { branchId: scopeBranch } : {}),
      status: { not: 'CANCELLED' },
    };

    const [total, runs] = await Promise.all([
      this.prisma.payrollRun.count({ where }),
      this.prisma.payrollRun.findMany({
        where,
        include: {
          branch: { select: { name: true } },
          _count: { select: { lines: true } },
        },
        orderBy: [
          { periodStart: 'desc' },
          { createdAt: 'desc' },
          { id: 'desc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: runs.map((r) => this.toRunDto(r)),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getRun(userId: string, runId: string) {
    const context = await this.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
      include: {
        branch: { select: { name: true } },
        lines: { orderBy: { staffName: 'asc' } },
        _count: { select: { lines: true } },
      },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.assertRunAccess(context, run);

    const hourlyMemberIds = run.lines
      .filter((l) => l.payType === 'HOURLY')
      .map((l) => l.staffMembershipId);
    const [openShifts, taxConfig] = await Promise.all([
      run.status === 'PAID' || run.status === 'CANCELLED'
        ? Promise.resolve(new Map<string, number>())
        : this.getOpenShiftCounts(
            hourlyMemberIds,
            run.periodStart,
            run.periodEnd,
          ),
      this.getTenantTaxConfig(context.tenantId!),
    ]);

    return {
      data: {
        ...this.toRunDto(run),
        transportTaxExemptCap: taxConfig.transportTaxExemptCap,
        lines: run.lines.map((l) =>
          this.toLineDto(l, openShifts.get(l.staffMembershipId) ?? 0),
        ),
      },
    };
  }

  private async createDraftRunInternal(input: {
    tenantId: string;
    branchId: string | null;
    periodStart: Date;
    periodEnd: Date;
    label?: string | null;
    includeCancelledAsExisting?: boolean;
  }): Promise<{ created: boolean; runId: string }> {
    const existing = await this.prisma.payrollRun.findFirst({
      where: {
        tenantId: input.tenantId,
        branchId: input.branchId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        ...(input.includeCancelledAsExisting
          ? {}
          : { status: { not: 'CANCELLED' } }),
      },
      select: { id: true },
    });
    if (existing) {
      return { created: false, runId: existing.id };
    }

    const effectiveSettings = await this.resolveEffectiveSettings(
      input.tenantId,
      input.branchId,
    );
    const label =
      input.label?.trim() ||
      `${input.periodStart.toLocaleString('en', { month: 'long', timeZone: 'UTC' })} ${input.periodStart.getUTCFullYear()}`;

    const run = await this.prisma.payrollRun.create({
      data: {
        tenantId: input.tenantId,
        branchId: input.branchId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        label,
        status: 'DRAFT',
        calendarMode: effectiveSettings.calendarPreference,
        payrollMode: effectiveSettings.payrollMode,
      },
    });

    await this.generateLines(
      input.tenantId,
      run.id,
      input.periodStart,
      input.periodEnd,
      input.branchId,
      effectiveSettings.payrollMode,
      effectiveSettings.transportTaxExemptCap,
    );
    return { created: true, runId: run.id };
  }

  async createRun(userId: string, dto: CreatePayrollRunDto) {
    const context = await this.requireManage(userId);
    const branchId = await this.resolveCreateBranchId(context, dto.branchId);
    const periodStart = new Date(dto.periodStart);
    const periodEnd = new Date(dto.periodEnd);
    if (!(periodStart instanceof Date) || Number.isNaN(periodStart.getTime())) {
      throw new BadRequestException('Invalid periodStart.');
    }
    if (!(periodEnd instanceof Date) || Number.isNaN(periodEnd.getTime())) {
      throw new BadRequestException('Invalid periodEnd.');
    }
    if (periodEnd < periodStart) {
      throw new BadRequestException(
        'periodEnd must be on or after periodStart.',
      );
    }

    const res = await this.createDraftRunInternal({
      tenantId: context.tenantId!,
      branchId,
      periodStart,
      periodEnd,
      label: dto.label,
      includeCancelledAsExisting: false,
    });
    if (!res.created) {
      throw new ConflictException(
        'A payroll run already exists for this branch and period.',
      );
    }
    return this.getRun(userId, res.runId);
  }

  async prepareDraftsForScope(userId: string, dto: PrepareDuePayrollDto) {
    const context = await this.requireManage(userId);
    const tenantId = context.tenantId!;
    const todayYmd = addisTodayYmd();

    let explicitStart: Date | null = null;
    let explicitEnd: Date | null = null;
    if (dto.periodStart || dto.periodEnd) {
      if (!dto.periodStart || !dto.periodEnd) {
        throw new BadRequestException(
          'Provide both periodStart and periodEnd.',
        );
      }
      explicitStart = parseYmdDate(dto.periodStart, 'periodStart');
      explicitEnd = parseYmdDate(dto.periodEnd, 'periodEnd');
      if (explicitEnd < explicitStart) {
        throw new BadRequestException(
          'periodEnd must be on or after periodStart.',
        );
      }
    }

    let targets: Array<string | null> = [];
    if (!this.isOwner(context)) {
      if (!context.branchId) {
        throw new ForbiddenException('No branch on this account.');
      }
      targets = [context.branchId];
    } else if (dto.branchId) {
      await this.assertTenantBranch(tenantId, dto.branchId);
      targets = [dto.branchId];
    } else {
      const tenantSettings = await this.prisma.tenantSettings.findUnique({
        where: { tenantId },
        select: { payrollAutoDraftScope: true },
      });
      const scope = normalizeAutoDraftScope(
        tenantSettings?.payrollAutoDraftScope,
      );
      if (scope === 'COMPANY_WIDE') {
        targets = [null];
      } else {
        const branches = await this.prisma.branch.findMany({
          where: { tenantId, status: 'ACTIVE', archivedAt: null },
          select: { id: true },
          orderBy: { name: 'asc' },
        });
        targets = branches.length > 0 ? branches.map((b) => b.id) : [null];
      }
    }

    let createdCount = 0;
    let skippedCount = 0;
    const runs: Array<ReturnType<PayrollService['toRunDto']>> = [];

    for (const targetBranchId of targets) {
      let periodStart = explicitStart;
      let periodEnd = explicitEnd;
      let label = dto.label?.trim() || null;

      if (!periodStart || !periodEnd) {
        const settings = await this.resolveEffectiveSettings(
          tenantId,
          targetBranchId,
        );
        const bounds = resolveCurrentMonthlyBounds(
          settings.calendarPreference,
          todayYmd,
        );
        periodStart = parseYmdDate(bounds.periodStart, 'periodStart');
        periodEnd = parseYmdDate(bounds.periodEnd, 'periodEnd');
        label = label || bounds.label;
      }

      const outcome = await this.createDraftRunInternal({
        tenantId,
        branchId: targetBranchId,
        periodStart,
        periodEnd,
        label,
        includeCancelledAsExisting: false,
      });
      if (outcome.created) {
        createdCount += 1;
      } else {
        skippedCount += 1;
      }
      const runRow = await this.prisma.payrollRun.findUnique({
        where: { id: outcome.runId },
        include: {
          branch: { select: { name: true } },
          _count: { select: { lines: true } },
        },
      });
      if (runRow) runs.push(this.toRunDto(runRow));
    }

    return {
      data: {
        createdCount,
        skippedCount,
        runs,
      },
    };
  }

  async runAutoDraftTick(now: Date = new Date()) {
    const todayYmd = addisTodayYmd(now);
    const enabledTenants = await this.prisma.tenantSettings.findMany({
      where: {
        payrollAutoDraftEnabled: true,
        tenant: { status: 'ACTIVE' },
      },
      select: {
        tenantId: true,
        payrollAutoDraftLeadDays: true,
        payrollAutoDraftScope: true,
      },
    });

    let createdCount = 0;
    for (const cfg of enabledTenants) {
      const leadDays = Math.max(
        0,
        Math.min(10, Math.floor(cfg.payrollAutoDraftLeadDays ?? 2)),
      );
      const scope = normalizeAutoDraftScope(cfg.payrollAutoDraftScope);

      let targets: Array<string | null> = [null];
      if (scope === 'PER_BRANCH') {
        const branches = await this.prisma.branch.findMany({
          where: { tenantId: cfg.tenantId, status: 'ACTIVE', archivedAt: null },
          select: { id: true },
        });
        if (branches.length > 0) {
          targets = branches.map((b) => b.id);
        }
      }

      for (const branchId of targets) {
        const settings = await this.resolveEffectiveSettings(
          cfg.tenantId,
          branchId,
        );
        const bounds = resolveCurrentMonthlyBounds(
          settings.calendarPreference,
          todayYmd,
        );
        if (
          !isWithinAutoDraftWindow(
            todayYmd,
            bounds.periodStart,
            bounds.periodEnd,
            leadDays,
          )
        ) {
          continue;
        }

        const outcome = await this.createDraftRunInternal({
          tenantId: cfg.tenantId,
          branchId,
          periodStart: parseYmdDate(bounds.periodStart, 'periodStart'),
          periodEnd: parseYmdDate(bounds.periodEnd, 'periodEnd'),
          label: bounds.label,
          includeCancelledAsExisting: true,
        });
        if (outcome.created) createdCount += 1;
      }
    }

    return {
      checkedTenants: enabledTenants.length,
      createdCount,
    };
  }

  private async generateLines(
    tenantId: string,
    runId: string,
    periodStart: Date,
    periodEnd: Date,
    branchId: string | null,
    payrollMode: PayrollMode = 'SIMPLE_NET',
    transportTaxExemptCap = DEFAULT_TRANSPORT_EXEMPT_CAP,
  ) {
    const memberships = await this.loadActiveScopeMembers(tenantId, branchId);
    const { sessionsByMember, leavesByMember } =
      await this.loadPeriodAttendanceInputs(
        tenantId,
        memberships.map((m) => m.id),
        periodStart,
        periodEnd,
      );

    for (const member of memberships) {
      const payType = member.payType ?? 'SALARY';
      const basePay = member.basePay == null ? null : dec(member.basePay);
      const snapshot = computeAttendanceSnapshot({
        periodStart,
        periodEnd,
        payType,
        basePay,
        hireDate: member.hireDate,
        deactivatedAt: member.deactivatedAt,
        workingDays: member.workingDays,
        sessions: sessionsByMember.get(member.id) ?? [],
        leaves: leavesByMember.get(member.id) ?? [],
      });
      if (!snapshot.included) continue;

      const roleCode = member.roleAssignments[0]?.role?.code ?? null;
      const hasAbsenceToReview =
        payType === 'SALARY' &&
        snapshot.absentDays + snapshot.unpaidLeaveDays > 0;
      const pensionExempt = Boolean(member.pensionExempt);
      const amounts = computeLineAmounts({
        payType,
        basePay,
        regularHours: snapshot.regularHours,
        baseGrossOverride: snapshot.baseGross,
        payrollMode,
        pensionExempt,
        transportTaxExemptCap,
        otHours: 0,
        otRate:
          payType === 'HOURLY' && basePay != null
            ? round2(basePay * 1.5)
            : null,
      });

      const created = await this.prisma.payrollLine.create({
        data: {
          tenantId,
          runId,
          staffMembershipId: member.id,
          staffName: member.employeeDisplayName,
          roleCode,
          payType,
          basePay: basePay ?? undefined,
          bankName: member.bankName ?? null,
          bankAccountNumber: member.bankAccountNumber ?? null,
          tinNumber: member.tinNumber ?? null,
          pensionExempt,
          regularHours: snapshot.regularHours ?? undefined,
          scheduledDays: snapshot.scheduledDays,
          payableDays: snapshot.payableDays,
          workedDays: snapshot.workedDays,
          paidLeaveDays: snapshot.paidLeaveDays,
          unpaidLeaveDays: snapshot.unpaidLeaveDays,
          absentDays: snapshot.absentDays,
          absenceStatus: hasAbsenceToReview ? 'PENDING' : 'NONE',
          absenceDeduction: 0,
          advanceDeduction: 0,
          shortageDeduction: 0,
          otherDeductions: 0,
          proratedNote: snapshot.proratedNote,
          transportAllowance: 0,
          mealAllowance: 0,
          housingAllowance: 0,
          bonusAmount: 0,
          otHours: 0,
          otRate: amounts.otRate ?? undefined,
          otAmount: 0,
          tipAmount: 0,
          baseGross: amounts.baseGross,
          taxableIncome: amounts.taxableIncome,
          incomeTax: amounts.incomeTax,
          employeePension: amounts.employeePension,
          employerPension: amounts.employerPension,
          deductions: amounts.deductions,
          gross: amounts.gross,
          net: amounts.net,
        },
      });

      const advanceDeduction = await this.attachOpenAdvancesToLine(
        tenantId,
        created.id,
        member.id,
        periodEnd,
      );
      if (advanceDeduction > 0) {
        const nextAmounts = computeLineAmounts({
          payType,
          basePay,
          regularHours: snapshot.regularHours,
          baseGrossOverride: snapshot.baseGross,
          payrollMode,
          pensionExempt,
          transportTaxExemptCap,
          otHours: 0,
          otRate: amounts.otRate,
          advanceDeduction,
        });
        await this.prisma.payrollLine.update({
          where: { id: created.id },
          data: {
            advanceDeduction: nextAmounts.advanceDeduction,
            taxableIncome: nextAmounts.taxableIncome,
            incomeTax: nextAmounts.incomeTax,
            employeePension: nextAmounts.employeePension,
            employerPension: nextAmounts.employerPension,
            deductions: nextAmounts.deductions,
            net: nextAmounts.net,
          },
        });
      }
    }

    await this.refreshRunTotals(runId);
  }

  async recalculateRun(userId: string, runId: string) {
    const context = await this.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
      include: { lines: true },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.assertRunAccess(context, run);
    if (run.status !== 'DRAFT') {
      throw new ConflictException(
        'Only draft payroll runs can be recalculated.',
      );
    }

    const [effectiveSettings, activeMembers] = await Promise.all([
      this.resolveEffectiveSettings(context.tenantId!, run.branchId),
      this.loadActiveScopeMembers(context.tenantId!, run.branchId),
    ]);
    if (
      run.payrollMode !== effectiveSettings.payrollMode ||
      run.calendarMode !== effectiveSettings.calendarPreference
    ) {
      await this.prisma.payrollRun.update({
        where: { id: runId },
        data: {
          payrollMode: effectiveSettings.payrollMode,
          calendarMode: effectiveSettings.calendarPreference,
        },
      });
    }
    const { sessionsByMember, leavesByMember } =
      await this.loadPeriodAttendanceInputs(
        context.tenantId!,
        activeMembers.map((m) => m.id),
        run.periodStart,
        run.periodEnd,
      );

    const includedById = new Map<
      string,
      {
        member: (typeof activeMembers)[number];
        snapshot: Extract<
          ReturnType<typeof computeAttendanceSnapshot>,
          { included: true }
        >;
      }
    >();
    for (const m of activeMembers) {
      const snap = computeAttendanceSnapshot({
        periodStart: run.periodStart,
        periodEnd: run.periodEnd,
        payType: m.payType ?? 'SALARY',
        basePay: m.basePay == null ? null : dec(m.basePay),
        hireDate: m.hireDate,
        deactivatedAt: m.deactivatedAt,
        workingDays: m.workingDays,
        sessions: sessionsByMember.get(m.id) ?? [],
        leaves: leavesByMember.get(m.id) ?? [],
      });
      if (snap.included) includedById.set(m.id, { member: m, snapshot: snap });
    }

    const existingByMemberId = new Map(
      run.lines.map((l) => [l.staffMembershipId, l]),
    );

    const staleLineIds = run.lines
      .filter((l) => !includedById.has(l.staffMembershipId) && !l.paidAt)
      .map((l) => l.id);
    if (staleLineIds.length > 0) {
      await this.releaseLinkedDeductionsForLines(staleLineIds);
      await this.prisma.payrollLine.deleteMany({
        where: { id: { in: staleLineIds } },
      });
    }

    for (const [memberId, { member, snapshot }] of includedById.entries()) {
      const payType = member.payType ?? 'SALARY';
      const basePay = member.basePay == null ? null : dec(member.basePay);
      const roleCode = member.roleAssignments[0]?.role?.code ?? null;
      const existing = existingByMemberId.get(memberId);

      if (!existing) {
        const hasAbsenceToReview =
          payType === 'SALARY' &&
          snapshot.absentDays + snapshot.unpaidLeaveDays > 0;
        const pensionExempt = Boolean(member.pensionExempt);
        const amounts = computeLineAmounts({
          payType,
          basePay,
          regularHours: snapshot.regularHours,
          baseGrossOverride: snapshot.baseGross,
          payrollMode: effectiveSettings.payrollMode,
          pensionExempt,
          transportTaxExemptCap: effectiveSettings.transportTaxExemptCap,
          otHours: 0,
          otRate:
            payType === 'HOURLY' && basePay != null
              ? round2(basePay * 1.5)
              : null,
        });
        const created = await this.prisma.payrollLine.create({
          data: {
            tenantId: context.tenantId!,
            runId,
            staffMembershipId: member.id,
            staffName: member.employeeDisplayName,
            roleCode,
            payType,
            basePay: basePay ?? undefined,
            bankName: member.bankName ?? null,
            bankAccountNumber: member.bankAccountNumber ?? null,
            tinNumber: member.tinNumber ?? null,
            pensionExempt,
            regularHours: snapshot.regularHours ?? undefined,
            scheduledDays: snapshot.scheduledDays,
            payableDays: snapshot.payableDays,
            workedDays: snapshot.workedDays,
            paidLeaveDays: snapshot.paidLeaveDays,
            unpaidLeaveDays: snapshot.unpaidLeaveDays,
            absentDays: snapshot.absentDays,
            absenceStatus: hasAbsenceToReview ? 'PENDING' : 'NONE',
            absenceDeduction: 0,
            advanceDeduction: 0,
            shortageDeduction: 0,
            otherDeductions: 0,
            proratedNote: snapshot.proratedNote,
            transportAllowance: 0,
            mealAllowance: 0,
            housingAllowance: 0,
            bonusAmount: 0,
            otHours: 0,
            otRate: amounts.otRate ?? undefined,
            otAmount: 0,
            tipAmount: 0,
            baseGross: amounts.baseGross,
            taxableIncome: amounts.taxableIncome,
            incomeTax: amounts.incomeTax,
            employeePension: amounts.employeePension,
            employerPension: amounts.employerPension,
            deductions: amounts.deductions,
            gross: amounts.gross,
            net: amounts.net,
          },
        });
        const advanceDeduction = await this.attachOpenAdvancesToLine(
          context.tenantId!,
          created.id,
          member.id,
          run.periodEnd,
        );
        if (advanceDeduction > 0) {
          const next = computeLineAmounts({
            payType,
            basePay,
            regularHours: snapshot.regularHours,
            baseGrossOverride: snapshot.baseGross,
            payrollMode: effectiveSettings.payrollMode,
            pensionExempt,
            transportTaxExemptCap: effectiveSettings.transportTaxExemptCap,
            otHours: 0,
            otRate: amounts.otRate,
            advanceDeduction,
          });
          await this.prisma.payrollLine.update({
            where: { id: created.id },
            data: {
              advanceDeduction: next.advanceDeduction,
              taxableIncome: next.taxableIncome,
              incomeTax: next.incomeTax,
              employeePension: next.employeePension,
              employerPension: next.employerPension,
              deductions: next.deductions,
              net: next.net,
            },
          });
        }
        continue;
      }

      if (existing.paidAt) continue;

      const advanceDeduction = await this.attachOpenAdvancesToLine(
        context.tenantId!,
        existing.id,
        member.id,
        run.periodEnd,
      );
      const absenceDeduction = dec(existing.absenceDeduction);
      const shortageDeduction = dec(existing.shortageDeduction);
      const otherDeductions =
        existing.otherDeductions !== undefined
          ? dec(existing.otherDeductions)
          : dec(existing.deductions);

      const prevAbsenceStatus = existing.absenceStatus ?? 'NONE';
      const hasAbsences =
        payType === 'SALARY' &&
        snapshot.absentDays + snapshot.unpaidLeaveDays > 0;
      const absenceStatus =
        prevAbsenceStatus === 'APPLIED' || prevAbsenceStatus === 'EXCUSED'
          ? prevAbsenceStatus
          : hasAbsences
            ? 'PENDING'
            : 'NONE';

      const otHours = dec(existing.otHours);
      const existingOtRate =
        existing.otRate == null ? null : dec(existing.otRate);
      const existingOtAmount = dec(existing.otAmount);
      const isComputedOt =
        otHours === 0
          ? existingOtAmount === 0
          : existingOtRate != null &&
            round2(otHours * existingOtRate) === existingOtAmount;
      const otRate =
        existingOtRate ??
        (payType === 'HOURLY' && basePay != null ? round2(basePay * 1.5) : null);

      const pensionExempt = Boolean(member.pensionExempt);
      const amounts = computeLineAmounts({
        payType,
        basePay,
        regularHours: snapshot.regularHours,
        baseGrossOverride: snapshot.baseGross,
        payrollMode: effectiveSettings.payrollMode,
        pensionExempt,
        transportTaxExemptCap: effectiveSettings.transportTaxExemptCap,
        transportAllowance: dec(existing.transportAllowance),
        mealAllowance: dec(existing.mealAllowance),
        housingAllowance: dec(existing.housingAllowance),
        bonusAmount: dec(existing.bonusAmount),
        otHours,
        otRate,
        otAmountOverride: isComputedOt ? undefined : existingOtAmount,
        tipAmount: dec(existing.tipAmount),
        absenceDeduction,
        advanceDeduction,
        shortageDeduction,
        otherDeductions,
      });

      await this.prisma.payrollLine.update({
        where: { id: existing.id },
        data: {
          staffName: member.employeeDisplayName,
          roleCode,
          payType,
          basePay: basePay ?? null,
          bankName: member.bankName ?? null,
          bankAccountNumber: member.bankAccountNumber ?? null,
          tinNumber: member.tinNumber ?? null,
          pensionExempt,
          regularHours: snapshot.regularHours ?? null,
          scheduledDays: snapshot.scheduledDays,
          payableDays: snapshot.payableDays,
          workedDays: snapshot.workedDays,
          paidLeaveDays: snapshot.paidLeaveDays,
          unpaidLeaveDays: snapshot.unpaidLeaveDays,
          absentDays: snapshot.absentDays,
          absenceStatus,
          advanceDeduction: amounts.advanceDeduction,
          otherDeductions: amounts.otherDeductions,
          taxableIncome: amounts.taxableIncome,
          incomeTax: amounts.incomeTax,
          employeePension: amounts.employeePension,
          employerPension: amounts.employerPension,
          deductions: amounts.deductions,
          proratedNote: snapshot.proratedNote,
          otRate: amounts.otRate,
          otAmount: amounts.otAmount,
          baseGross: amounts.baseGross,
          gross: amounts.gross,
          net: amounts.net,
        },
      });
    }

    await this.refreshRunTotals(runId);
    return this.getRun(userId, runId);
  }

  async cancelRun(userId: string, runId: string) {
    const context = await this.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
      include: {
        branch: { select: { name: true } },
        lines: { select: { id: true } },
        _count: { select: { lines: true } },
      },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.assertRunAccess(context, run);
    if (run.status === 'PAID') {
      throw new ConflictException('Cannot cancel a paid payroll run.');
    }
    if (run.status === 'CANCELLED') {
      throw new ConflictException('Run is already cancelled.');
    }

    const paidLinesCount = await this.prisma.payrollLine.count({
      where: { runId, paidAt: { not: null } },
    });
    if (paidLinesCount > 0) {
      throw new ConflictException(
        'Cannot cancel a run that already has paid lines.',
      );
    }

    await this.releaseLinkedDeductionsForLines(
      (run.lines ?? []).map((l) => l.id),
    );

    const updated = await this.prisma.payrollRun.update({
      where: { id: runId },
      data: {
        status: 'CANCELLED',
        approvedAt: null,
        approvedByMembershipId: null,
      },
      include: {
        branch: { select: { name: true } },
        _count: { select: { lines: true } },
      },
    });
    return { data: this.toRunDto(updated) };
  }

  async updateLine(
    userId: string,
    runId: string,
    lineId: string,
    dto: UpdatePayrollLineDto,
  ) {
    const context = await this.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.assertRunAccess(context, run);
    if (run.status === 'PAID' || run.status === 'CANCELLED') {
      throw new ConflictException('Cannot edit a paid or cancelled run.');
    }

    const line = await this.prisma.payrollLine.findFirst({
      where: { id: lineId, runId, tenantId: context.tenantId! },
    });
    if (!line) throw new NotFoundException('Payroll line not found.');
    if (line.paidAt) {
      throw new ConflictException('Line already marked paid.');
    }

    const regularHours =
      dto.regularHours !== undefined
        ? dto.regularHours
        : line.regularHours == null
          ? null
          : dec(line.regularHours);
    const workedDays =
      dto.workedDays !== undefined ? dto.workedDays : (line.workedDays ?? 0);

    let baseGrossOverride: number | undefined;
    if (line.payType === 'HOURLY') {
      baseGrossOverride = undefined;
    } else if (line.payType === 'DAILY' && dto.workedDays !== undefined) {
      baseGrossOverride = round2(
        (workedDays + dec(line.paidLeaveDays)) * dec(line.basePay),
      );
    } else {
      baseGrossOverride = dec(line.baseGross);
    }

    const transportAllowance =
      dto.transportAllowance !== undefined
        ? dto.transportAllowance
        : dec(line.transportAllowance);
    const mealAllowance =
      dto.mealAllowance !== undefined
        ? dto.mealAllowance
        : dec(line.mealAllowance);
    const housingAllowance =
      dto.housingAllowance !== undefined
        ? dto.housingAllowance
        : dec(line.housingAllowance);
    const bonusAmount =
      dto.bonusAmount !== undefined ? dto.bonusAmount : dec(line.bonusAmount);
    const otHours = dto.otHours !== undefined ? dto.otHours : dec(line.otHours);
    const otRate =
      dto.otRate !== undefined
        ? dto.otRate
        : line.otRate == null
          ? null
          : dec(line.otRate);
    const tipAmount =
      dto.tipAmount !== undefined ? dto.tipAmount : dec(line.tipAmount);
    const otherDeductions =
      dto.deductions !== undefined
        ? dto.deductions
        : line.otherDeductions !== undefined
          ? dec(line.otherDeductions)
          : dec(line.deductions);

    const taxConfig =
      run.payrollMode === 'ETHIOPIAN_TAX'
        ? await this.getTenantTaxConfig(context.tenantId!)
        : { transportTaxExemptCap: DEFAULT_TRANSPORT_EXEMPT_CAP };

    const amounts = computeLineAmounts({
      payType: line.payType,
      basePay: line.basePay == null ? null : dec(line.basePay),
      regularHours,
      baseGrossOverride,
      payrollMode: run.payrollMode,
      pensionExempt: Boolean(line.pensionExempt),
      transportTaxExemptCap: taxConfig.transportTaxExemptCap,
      transportAllowance,
      mealAllowance,
      housingAllowance,
      bonusAmount,
      otHours,
      otRate,
      otAmountOverride: dto.otAmount !== undefined ? dto.otAmount : undefined,
      tipAmount,
      absenceDeduction: dec(line.absenceDeduction),
      advanceDeduction: dec(line.advanceDeduction),
      shortageDeduction: dec(line.shortageDeduction),
      otherDeductions,
    });

    const updated = await this.prisma.payrollLine.update({
      where: { id: lineId },
      data: {
        regularHours: regularHours ?? null,
        ...(dto.workedDays !== undefined ? { workedDays } : {}),
        transportAllowance: amounts.transportAllowance,
        mealAllowance: amounts.mealAllowance,
        housingAllowance: amounts.housingAllowance,
        bonusAmount: amounts.bonusAmount,
        otHours,
        otRate: amounts.otRate,
        otAmount: amounts.otAmount,
        tipAmount: amounts.tipAmount,
        baseGross: amounts.baseGross,
        taxableIncome: amounts.taxableIncome,
        incomeTax: amounts.incomeTax,
        employeePension: amounts.employeePension,
        employerPension: amounts.employerPension,
        otherDeductions: amounts.otherDeductions,
        deductions: amounts.deductions,
        gross: amounts.gross,
        net: amounts.net,
        ...(dto.payMethod !== undefined ? { payMethod: dto.payMethod } : {}),
        ...(dto.notes !== undefined
          ? { notes: dto.notes.trim() || null }
          : {}),
      },
    });

    if (run.status === 'APPROVED') {
      await this.prisma.payrollRun.update({
        where: { id: runId },
        data: {
          status: 'DRAFT',
          approvedAt: null,
          approvedByMembershipId: null,
        },
      });
    }

    await this.refreshRunTotals(runId);
    return { data: this.toLineDto(updated) };
  }

  async approveRun(userId: string, runId: string) {
    const context = await this.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
      include: { _count: { select: { lines: true } } },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.assertRunAccess(context, run);
    if (run.status === 'CANCELLED') {
      throw new ConflictException('Run is cancelled.');
    }
    if (run.status === 'PAID') {
      throw new ConflictException('Run already paid.');
    }
    if (run._count.lines === 0) {
      throw new BadRequestException('Run has no lines.');
    }

    await this.refreshRunTotals(runId);
    const updated = await this.prisma.payrollRun.update({
      where: { id: runId },
      data: {
        status: 'APPROVED',
        approvedAt: new Date(),
        approvedByMembershipId: context.staffMembershipId,
      },
      include: {
        branch: { select: { name: true } },
        _count: { select: { lines: true } },
      },
    });
    return { data: this.toRunDto(updated) };
  }

  async markPaid(userId: string, runId: string, dto: MarkPayrollPaidDto) {
    const context = await this.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.assertRunAccess(context, run);
    if (run.status === 'CANCELLED') {
      throw new ConflictException('Run is cancelled.');
    }
    if (run.status === 'PAID') {
      throw new ConflictException('Run already paid.');
    }

    const method = dto.payMethod ?? 'CASH';
    const now = new Date();

    const lines = await this.prisma.payrollLine.findMany({
      where: {
        runId,
        tenantId: context.tenantId!,
        paidAt: null,
        ...(dto.lineIds?.length ? { id: { in: dto.lineIds } } : {}),
      },
    });

    if (lines.length === 0) {
      throw new BadRequestException('No unpaid lines to mark.');
    }

    const paidLineIds = lines.map((l) => l.id);

    await Promise.all([
      this.prisma.payrollLine.updateMany({
        where: { id: { in: paidLineIds } },
        data: { paidAt: now, payMethod: method },
      }),
      this.prisma.staffAdvance.updateMany({
        where: { payrollLineId: { in: paidLineIds }, status: 'APPLIED' },
        data: { status: 'SETTLED' },
      }),
      this.prisma.cashierReconciliation.updateMany({
        where: { shortagePayrollLineId: { in: paidLineIds } },
        data: { shortageSettledAt: now },
      }),
      this.prisma.dailyCloseWaiterLine.updateMany({
        where: { shortagePayrollLineId: { in: paidLineIds } },
        data: { shortageSettledAt: now },
      }),
    ]);

    const remaining = await this.prisma.payrollLine.count({
      where: { runId, paidAt: null },
    });

    if (remaining === 0) {
      await this.prisma.payrollRun.update({
        where: { id: runId },
        data: {
          status: 'PAID',
          paidAt: now,
          paidByMembershipId: context.staffMembershipId,
          ...(run.status === 'DRAFT'
            ? {
                approvedAt: now,
                approvedByMembershipId: context.staffMembershipId,
              }
            : {}),
        },
      });
    } else if (run.status === 'DRAFT') {
      await this.prisma.payrollRun.update({
        where: { id: runId },
        data: {
          status: 'APPROVED',
          approvedAt: now,
          approvedByMembershipId: context.staffMembershipId,
        },
      });
    }

    return this.getRun(userId, runId);
  }

  async listStaffPayHistory(
    userId: string,
    membershipId: string,
    pageRaw?: number,
    limitRaw?: number,
  ) {
    const context = await this.requireManage(userId);
    const member = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        ...(!this.isOwner(context) && context.branchId
          ? {
              branchAssignments: {
                some: { branchId: context.branchId },
              },
            }
          : {}),
      },
      select: { id: true },
    });
    if (!member) throw new NotFoundException('Staff member not found.');

    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 25));
    const where: Prisma.PayrollLineWhereInput = {
      tenantId: context.tenantId!,
      staffMembershipId: membershipId,
      paidAt: { not: null },
      run: {
        status: { not: 'CANCELLED' },
        ...(!this.isOwner(context) && context.branchId
          ? { branchId: context.branchId }
          : {}),
      },
    };

    const [total, lines] = await Promise.all([
      this.prisma.payrollLine.count({ where }),
      this.prisma.payrollLine.findMany({
        where,
        include: {
          run: {
            select: {
              id: true,
              label: true,
              periodStart: true,
              periodEnd: true,
              status: true,
            },
          },
        },
        orderBy: { paidAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: lines.map((l) => ({
        ...this.toLineDto(l),
        runLabel: l.run.label,
        periodStart: toYmdUtc(l.run.periodStart),
        periodEnd: toYmdUtc(l.run.periodEnd),
        runStatus: l.run.status,
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async listMyPayslips(userId: string, pageRaw?: number, limitRaw?: number) {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.staffMembershipId) {
      throw new ForbiddenException('No staff profile on this account.');
    }

    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(50, Math.max(1, Number(limitRaw) || 20));
    const where: Prisma.PayrollLineWhereInput = {
      tenantId: context.tenantId,
      staffMembershipId: context.staffMembershipId,
      run: { status: { in: ['APPROVED', 'PAID'] } },
    };

    const [total, lines] = await Promise.all([
      this.prisma.payrollLine.count({ where }),
      this.prisma.payrollLine.findMany({
        where,
        include: {
          tenant: { select: { displayName: true } },
          run: {
            select: {
              id: true,
              label: true,
              periodStart: true,
              periodEnd: true,
              status: true,
              payrollMode: true,
              calendarMode: true,
              currencyCode: true,
              branch: { select: { name: true } },
            },
          },
        },
        orderBy: [{ run: { periodStart: 'desc' } }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: lines.map((l) => ({
        ...this.toLineDto(l),
        tenantName: l.tenant?.displayName ?? null,
        runLabel: l.run.label,
        periodStart: toYmdUtc(l.run.periodStart),
        periodEnd: toYmdUtc(l.run.periodEnd),
        runStatus: l.run.status,
        payrollMode: l.run.payrollMode,
        calendarMode: l.run.calendarMode,
        currencyCode: l.run.currencyCode,
        branchName: l.run.branch?.name ?? null,
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }
}
