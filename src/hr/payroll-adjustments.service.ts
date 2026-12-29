import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import {
  CreateStaffAdvanceDto,
  DistributeTipPoolDto,
  HandlePayrollAbsenceDto,
  TogglePayrollAdvanceDto,
  TogglePayrollShortageDto,
} from './dto/payroll.dto';
import { PayrollService } from './payroll.service';
import { computeLineAmounts, dec, round2, toYmdUtc } from './payroll-attendance.util';

@Injectable()
export class PayrollAdjustmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payroll: PayrollService,
  ) {}

  private async loadEditableLine(
    userId: string,
    runId: string,
    lineId: string,
  ) {
    const context = await this.payroll.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.payroll.assertRunAccess(context, run);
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
    return { context, run, line };
  }

  private async recomputeLineDeductions(
    run: { id: string; tenantId: string; status: string; payrollMode: string | null },
    line: {
      id: string;
      payType: string | null;
      basePay: unknown;
      pensionExempt?: boolean;
      regularHours: unknown;
      baseGross: unknown;
      transportAllowance?: unknown;
      mealAllowance?: unknown;
      housingAllowance?: unknown;
      bonusAmount?: unknown;
      otHours: unknown;
      otRate: unknown;
      otAmount: unknown;
      tipAmount: unknown;
      absenceDeduction: unknown;
      advanceDeduction: unknown;
      shortageDeduction: unknown;
      otherDeductions: unknown;
    },
    overrides: {
      absenceStatus?: string;
      absenceDeduction?: number;
      advanceDeduction?: number;
      shortageDeduction?: number;
    },
  ) {
    const taxCfg =
      run.payrollMode === 'ETHIOPIAN_TAX'
        ? await this.payroll.getTenantTaxConfig(run.tenantId)
        : { transportTaxExemptCap: 600 };

    const amounts = computeLineAmounts({
      payType: line.payType,
      basePay: line.basePay == null ? null : dec(line.basePay as never),
      regularHours:
        line.regularHours == null ? null : dec(line.regularHours as never),
      baseGrossOverride: dec(line.baseGross as never),
      payrollMode: run.payrollMode,
      pensionExempt: Boolean(line.pensionExempt),
      transportTaxExemptCap: taxCfg.transportTaxExemptCap,
      transportAllowance: dec(line.transportAllowance as never),
      mealAllowance: dec(line.mealAllowance as never),
      housingAllowance: dec(line.housingAllowance as never),
      bonusAmount: dec(line.bonusAmount as never),
      otHours: dec(line.otHours as never),
      otRate: line.otRate == null ? null : dec(line.otRate as never),
      otAmountOverride: dec(line.otAmount as never),
      tipAmount: dec(line.tipAmount as never),
      absenceDeduction:
        overrides.absenceDeduction ?? dec(line.absenceDeduction as never),
      advanceDeduction:
        overrides.advanceDeduction ?? dec(line.advanceDeduction as never),
      shortageDeduction:
        overrides.shortageDeduction ?? dec(line.shortageDeduction as never),
      otherDeductions: dec(line.otherDeductions as never),
    });

    const updated = await this.prisma.payrollLine.update({
      where: { id: line.id },
      data: {
        ...(overrides.absenceStatus !== undefined
          ? { absenceStatus: overrides.absenceStatus }
          : {}),
        absenceDeduction: amounts.absenceDeduction,
        advanceDeduction: amounts.advanceDeduction,
        shortageDeduction: amounts.shortageDeduction,
        taxableIncome: amounts.taxableIncome,
        incomeTax: amounts.incomeTax,
        employeePension: amounts.employeePension,
        employerPension: amounts.employerPension,
        deductions: amounts.deductions,
        gross: amounts.gross,
        net: amounts.net,
      },
    });

    if (run.status === 'APPROVED') {
      await this.prisma.payrollRun.update({
        where: { id: run.id },
        data: {
          status: 'DRAFT',
          approvedAt: null,
          approvedByMembershipId: null,
        },
      });
    }

    await this.payroll.refreshRunTotals(run.id);
    return this.payroll.toLineDto(updated);
  }

  async listAdvances(
    userId: string,
    query: { branchId?: string; membershipId?: string; status?: string },
  ) {
    const context = await this.payroll.requireManage(userId);
    const owner = this.payroll.isOwner(context);
    const branchId = owner
      ? query.branchId && query.branchId !== 'all'
        ? query.branchId
        : undefined
      : context.branchId!;

    const rows = await this.prisma.staffAdvance.findMany({
      where: {
        tenantId: context.tenantId!,
        ...(branchId ? { branchId } : {}),
        ...(query.membershipId ? { staffMembershipId: query.membershipId } : {}),
        ...(query.status ? { status: query.status } : { status: { not: 'CANCELLED' } }),
      },
      include: {
        membership: { select: { employeeDisplayName: true } },
        branch: { select: { name: true } },
      },
      orderBy: [{ givenDate: 'desc' }, { createdAt: 'desc' }],
      take: 100,
    });

    return {
      data: rows.map((r) => ({
        id: r.id,
        staffMembershipId: r.staffMembershipId,
        staffName: r.membership.employeeDisplayName,
        branchId: r.branchId,
        branchName: r.branch?.name ?? null,
        amount: dec(r.amount),
        payMethod: r.payMethod,
        givenDate: toYmdUtc(r.givenDate),
        notes: r.notes,
        status: r.status,
        payrollLineId: r.payrollLineId,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  async createAdvance(userId: string, dto: CreateStaffAdvanceDto) {
    const context = await this.payroll.requireManage(userId);
    const owner = this.payroll.isOwner(context);
    const member = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: dto.staffMembershipId,
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        ...(!owner && context.branchId
          ? {
              branchAssignments: {
                some: { branchId: context.branchId, status: 'ACTIVE' },
              },
            }
          : {}),
      },
      include: {
        branchAssignments: {
          where: { status: 'ACTIVE' },
          select: { branchId: true },
          take: 1,
        },
      },
    });
    if (!member) {
      throw new NotFoundException('Staff member not found.');
    }

    const branchId = owner
      ? (dto.branchId ?? member.branchAssignments[0]?.branchId ?? null)
      : context.branchId!;
    if (branchId) {
      const validBranch = await this.prisma.branch.findFirst({
        where: { id: branchId, tenantId: context.tenantId! },
        select: { id: true },
      });
      if (!validBranch) throw new NotFoundException('Branch not found.');
    }

    const givenDate = dto.givenDate
      ? new Date(`${dto.givenDate}T00:00:00.000Z`)
      : new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    if (Number.isNaN(givenDate.getTime())) {
      throw new BadRequestException('Invalid givenDate.');
    }

    const created = await this.prisma.staffAdvance.create({
      data: {
        tenantId: context.tenantId!,
        branchId,
        staffMembershipId: member.id,
        amount: round2(dto.amount),
        payMethod: dto.payMethod ?? 'CASH',
        givenDate,
        notes: dto.notes?.trim() || null,
        status: 'OPEN',
        recordedByMembershipId: context.staffMembershipId,
      },
      include: {
        membership: { select: { employeeDisplayName: true } },
        branch: { select: { name: true } },
      },
    });

    return {
      data: {
        id: created.id,
        staffMembershipId: created.staffMembershipId,
        staffName: created.membership.employeeDisplayName,
        branchId: created.branchId,
        branchName: created.branch?.name ?? null,
        amount: dec(created.amount),
        payMethod: created.payMethod,
        givenDate: toYmdUtc(created.givenDate),
        notes: created.notes,
        status: created.status,
        payrollLineId: created.payrollLineId,
        createdAt: created.createdAt.toISOString(),
      },
    };
  }

  async cancelAdvance(userId: string, advanceId: string) {
    const context = await this.payroll.requireManage(userId);
    const owner = this.payroll.isOwner(context);
    const row = await this.prisma.staffAdvance.findFirst({
      where: { id: advanceId, tenantId: context.tenantId! },
    });
    if (!row) throw new NotFoundException('Advance not found.');
    if (!owner && row.branchId && row.branchId !== context.branchId) {
      throw new ForbiddenException('This advance belongs to another branch.');
    }
    if (row.status === 'SETTLED') {
      throw new ConflictException('Cannot cancel an already settled advance.');
    }
    if (row.status === 'APPLIED') {
      throw new ConflictException(
        'Detach this advance from its draft payroll line before cancelling.',
      );
    }
    if (row.status === 'CANCELLED') {
      throw new ConflictException('Advance is already cancelled.');
    }

    const updated = await this.prisma.staffAdvance.update({
      where: { id: advanceId },
      data: { status: 'CANCELLED' },
    });
    return { data: { id: updated.id, status: updated.status } };
  }

  async getLineAdjustments(userId: string, runId: string, lineId: string) {
    const context = await this.payroll.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.payroll.assertRunAccess(context, run);

    const line = await this.prisma.payrollLine.findFirst({
      where: { id: lineId, runId, tenantId: context.tenantId! },
    });
    if (!line) throw new NotFoundException('Payroll line not found.');

    const [advances, cashierShortages, waiterShortages] = await Promise.all([
      this.prisma.staffAdvance.findMany({
        where: {
          tenantId: context.tenantId!,
          staffMembershipId: line.staffMembershipId,
          OR: [
            { status: 'OPEN', givenDate: { lte: run.periodEnd } },
            { payrollLineId: line.id },
          ],
        },
        orderBy: [{ givenDate: 'desc' }, { createdAt: 'desc' }],
      }),
      this.prisma.cashierReconciliation.findMany({
        where: {
          tenantId: context.tenantId!,
          varianceAmount: { lt: 0 },
          cashierSession: {
            cashierMembershipId: line.staffMembershipId,
            businessDate: { lte: run.periodEnd },
          },
          OR: [
            { shortagePayrollLineId: null },
            { shortagePayrollLineId: line.id },
          ],
        },
        include: { branch: { select: { name: true } } },
        orderBy: { businessDate: 'desc' },
        take: 25,
      }),
      this.prisma.dailyCloseWaiterLine.findMany({
        where: {
          tenantId: context.tenantId!,
          waiterMembershipId: line.staffMembershipId,
          undroppedCash: { gt: 0 },
          close: { businessDate: { lte: run.periodEnd } },
          OR: [
            { shortagePayrollLineId: null },
            { shortagePayrollLineId: line.id },
          ],
        },
        include: {
          close: {
            select: {
              businessDate: true,
              status: true,
              branch: { select: { name: true } },
            },
          },
        },
        take: 25,
      }),
    ]);

    const perDay =
      line.payType === 'SALARY' && line.scheduledDays > 0
        ? round2(dec(line.basePay) / line.scheduledDays)
        : line.payType === 'DAILY'
          ? round2(dec(line.basePay))
          : 0;
    const totalMissingDays = line.absentDays + dec(line.unpaidLeaveDays);
    const suggestedAmount = round2(totalMissingDays * perDay);

    return {
      data: {
        absence: {
          scheduledDays: line.scheduledDays,
          payableDays: line.payableDays,
          workedDays: line.workedDays,
          paidLeaveDays: dec(line.paidLeaveDays),
          unpaidLeaveDays: dec(line.unpaidLeaveDays),
          absentDays: line.absentDays,
          absenceStatus: line.absenceStatus,
          absenceDeduction: dec(line.absenceDeduction),
          suggestedPerDay: perDay,
          suggestedAmount,
        },
        advances: advances.map((a) => ({
          id: a.id,
          amount: dec(a.amount),
          payMethod: a.payMethod,
          givenDate: toYmdUtc(a.givenDate),
          notes: a.notes,
          status: a.status,
          attached: a.payrollLineId === line.id,
        })),
        shortages: [
          ...cashierShortages.map((c) => ({
            sourceType: 'CASHIER_RECON' as const,
            sourceId: c.id,
            businessDate: toYmdUtc(c.businessDate),
            branchName: c.branch.name,
            amount: round2(Math.abs(dec(c.varianceAmount))),
            status: c.status,
            note: c.reviewComment || c.cashierComment || null,
            attached: c.shortagePayrollLineId === line.id,
          })),
          ...waiterShortages.map((w) => ({
            sourceType: 'DAILY_CLOSE_WAITER' as const,
            sourceId: w.id,
            businessDate: toYmdUtc(w.close.businessDate),
            branchName: w.close.branch.name,
            amount: round2(dec(w.undroppedCash)),
            status: w.close.status,
            note: null,
            attached: w.shortagePayrollLineId === line.id,
          })),
        ].sort((a, b) => b.businessDate.localeCompare(a.businessDate)),
      },
    };
  }

  async handleAbsence(
    userId: string,
    runId: string,
    lineId: string,
    dto: HandlePayrollAbsenceDto,
  ) {
    const { run, line } = await this.loadEditableLine(userId, runId, lineId);
    let absenceDeduction = 0;
    if (dto.action === 'APPLY') {
      if (dto.amount !== undefined) {
        absenceDeduction = round2(dto.amount);
      } else {
        const defaultDays = line.absentDays + dec(line.unpaidLeaveDays);
        const days = dto.days ?? defaultDays;
        const perDay =
          line.payType === 'SALARY' && line.scheduledDays > 0
            ? dec(line.basePay) / line.scheduledDays
            : dec(line.basePay);
        absenceDeduction = round2(days * perDay);
      }
    }

    const updated = await this.recomputeLineDeductions(run, line, {
      absenceStatus: dto.action === 'APPLY' ? 'APPLIED' : 'EXCUSED',
      absenceDeduction,
    });
    return { data: updated };
  }

  async toggleAdvance(
    userId: string,
    runId: string,
    lineId: string,
    dto: TogglePayrollAdvanceDto,
  ) {
    const { context, run, line } = await this.loadEditableLine(
      userId,
      runId,
      lineId,
    );
    const adv = await this.prisma.staffAdvance.findFirst({
      where: {
        id: dto.advanceId,
        tenantId: context.tenantId!,
        staffMembershipId: line.staffMembershipId,
      },
    });
    if (!adv) throw new NotFoundException('Advance not found.');
    if (adv.status === 'SETTLED' || adv.status === 'CANCELLED') {
      throw new ConflictException('Advance can no longer be changed.');
    }

    if (dto.attach) {
      if (adv.payrollLineId && adv.payrollLineId !== line.id) {
        throw new ConflictException(
          'Advance is already attached to another payroll line.',
        );
      }
      await this.prisma.staffAdvance.update({
        where: { id: adv.id },
        data: { status: 'APPLIED', payrollLineId: line.id },
      });
    } else if (adv.payrollLineId === line.id) {
      await this.prisma.staffAdvance.update({
        where: { id: adv.id },
        data: { status: 'OPEN', payrollLineId: null },
      });
    }

    const agg = await this.prisma.staffAdvance.aggregate({
      where: { payrollLineId: line.id, status: { in: ['APPLIED', 'SETTLED'] } },
      _sum: { amount: true },
    });
    const updated = await this.recomputeLineDeductions(run, line, {
      advanceDeduction: round2(dec(agg._sum.amount)),
    });
    return { data: updated };
  }

  async toggleShortage(
    userId: string,
    runId: string,
    lineId: string,
    dto: TogglePayrollShortageDto,
  ) {
    const { context, run, line } = await this.loadEditableLine(
      userId,
      runId,
      lineId,
    );

    if (dto.sourceType === 'CASHIER_RECON') {
      const recon = await this.prisma.cashierReconciliation.findFirst({
        where: {
          id: dto.sourceId,
          tenantId: context.tenantId!,
          cashierSession: { cashierMembershipId: line.staffMembershipId },
        },
      });
      if (!recon) throw new NotFoundException('Shortage record not found.');
      if (recon.shortageSettledAt) {
        throw new ConflictException('This shortage is already settled.');
      }
      if (dto.attach) {
        if (
          recon.shortagePayrollLineId &&
          recon.shortagePayrollLineId !== line.id
        ) {
          throw new ConflictException(
            'Shortage is already linked to another payroll line.',
          );
        }
        await this.prisma.cashierReconciliation.update({
          where: { id: recon.id },
          data: { shortagePayrollLineId: line.id },
        });
      } else if (recon.shortagePayrollLineId === line.id) {
        await this.prisma.cashierReconciliation.update({
          where: { id: recon.id },
          data: { shortagePayrollLineId: null },
        });
      }
    } else {
      const waiterLine = await this.prisma.dailyCloseWaiterLine.findFirst({
        where: {
          id: dto.sourceId,
          tenantId: context.tenantId!,
          waiterMembershipId: line.staffMembershipId,
        },
      });
      if (!waiterLine) throw new NotFoundException('Shortage record not found.');
      if (waiterLine.shortageSettledAt) {
        throw new ConflictException('This shortage is already settled.');
      }
      if (dto.attach) {
        if (
          waiterLine.shortagePayrollLineId &&
          waiterLine.shortagePayrollLineId !== line.id
        ) {
          throw new ConflictException(
            'Shortage is already linked to another payroll line.',
          );
        }
        await this.prisma.dailyCloseWaiterLine.update({
          where: { id: waiterLine.id },
          data: { shortagePayrollLineId: line.id },
        });
      } else if (waiterLine.shortagePayrollLineId === line.id) {
        await this.prisma.dailyCloseWaiterLine.update({
          where: { id: waiterLine.id },
          data: { shortagePayrollLineId: null },
        });
      }
    }

    const [cashierSum, waiterSum] = await Promise.all([
      this.prisma.cashierReconciliation.findMany({
        where: { shortagePayrollLineId: line.id },
        select: { varianceAmount: true },
      }),
      this.prisma.dailyCloseWaiterLine.findMany({
        where: { shortagePayrollLineId: line.id },
        select: { undroppedCash: true },
      }),
    ]);

    const totalShortage = round2(
      cashierSum.reduce((acc, r) => acc + Math.abs(dec(r.varianceAmount)), 0) +
        waiterSum.reduce((acc, w) => acc + Math.max(0, dec(w.undroppedCash)), 0),
    );

    const updated = await this.recomputeLineDeductions(run, line, {
      shortageDeduction: totalShortage,
    });
    return { data: updated };
  }

  async distributeTipPool(
    userId: string,
    runId: string,
    dto: DistributeTipPoolDto,
  ) {
    const context = await this.payroll.requireManage(userId);
    const run = await this.prisma.payrollRun.findFirst({
      where: { id: runId, tenantId: context.tenantId! },
      include: { lines: { orderBy: { staffName: 'asc' } } },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    this.payroll.assertRunAccess(context, run);
    if (run.status === 'PAID' || run.status === 'CANCELLED') {
      throw new ConflictException('Cannot distribute tips on a paid or cancelled run.');
    }

    const selectedSet = dto.lineIds?.length ? new Set(dto.lineIds) : null;
    const eligible = run.lines.filter(
      (l) => !l.paidAt && (!selectedSet || selectedSet.has(l.id)),
    );
    if (eligible.length === 0) {
      throw new BadRequestException('No eligible unpaid lines to split tips.');
    }

    const weights = eligible.map((l) => {
      if (dto.splitBy === 'DAYS_WORKED') return Math.max(0, l.workedDays);
      if (dto.splitBy === 'HOURS_WORKED') {
        return l.payType === 'HOURLY' && l.regularHours != null
          ? Math.max(0, dec(l.regularHours))
          : Math.max(0, l.workedDays * 8);
      }
      return 1;
    });

    const totalWeight = weights.reduce((a, b) => a + b, 0);
    if (totalWeight <= 0) {
      throw new BadRequestException(
        'Selected staff have zero recorded days or hours for weighted split. Use Equal split instead.',
      );
    }

    const pool = round2(dto.totalPoolAmount);
    let allocated = 0;
    const shares = eligible.map((_, idx) => {
      if (idx === eligible.length - 1) {
        return round2(Math.max(0, pool - allocated));
      }
      const share = round2((pool * weights[idx]) / totalWeight);
      allocated = round2(allocated + share);
      return share;
    });

    const taxCfg =
      run.payrollMode === 'ETHIOPIAN_TAX'
        ? await this.payroll.getTenantTaxConfig(context.tenantId!)
        : { transportTaxExemptCap: 600 };

    const mode = dto.mode ?? 'ADD';
    for (let i = 0; i < eligible.length; i++) {
      const line = eligible[i];
      const nextTip =
        mode === 'REPLACE' ? shares[i] : round2(dec(line.tipAmount) + shares[i]);
      const amounts = computeLineAmounts({
        payType: line.payType,
        basePay: line.basePay == null ? null : dec(line.basePay),
        regularHours:
          line.regularHours == null ? null : dec(line.regularHours),
        baseGrossOverride: dec(line.baseGross),
        payrollMode: run.payrollMode,
        pensionExempt: Boolean(line.pensionExempt),
        transportTaxExemptCap: taxCfg.transportTaxExemptCap,
        transportAllowance: dec(line.transportAllowance),
        mealAllowance: dec(line.mealAllowance),
        housingAllowance: dec(line.housingAllowance),
        bonusAmount: dec(line.bonusAmount),
        otHours: dec(line.otHours),
        otRate: line.otRate == null ? null : dec(line.otRate),
        otAmountOverride: dec(line.otAmount),
        tipAmount: nextTip,
        absenceDeduction: dec(line.absenceDeduction),
        advanceDeduction: dec(line.advanceDeduction),
        shortageDeduction: dec(line.shortageDeduction),
        otherDeductions: dec(line.otherDeductions),
      });
      await this.prisma.payrollLine.update({
        where: { id: line.id },
        data: {
          tipAmount: amounts.tipAmount,
          taxableIncome: amounts.taxableIncome,
          incomeTax: amounts.incomeTax,
          employeePension: amounts.employeePension,
          employerPension: amounts.employerPension,
          deductions: amounts.deductions,
          gross: amounts.gross,
          net: amounts.net,
        },
      });
    }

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

    await this.payroll.refreshRunTotals(runId);
    return this.payroll.getRun(userId, runId);
  }
}
