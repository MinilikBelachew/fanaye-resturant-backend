import {
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import {
  computeAttendanceSnapshot,
  computeEthiopianIncomeTax,
  computeLineAmounts,
  isWithinAutoDraftWindow,
  resolveCurrentMonthlyBounds,
} from './payroll-attendance.util';
import { PayrollAdjustmentsService } from './payroll-adjustments.service';
import { PayrollService } from './payroll.service';

const ownerContext = {
  userId: 'owner-1',
  tenantId: 'tenant-1',
  branchId: 'branch-1',
  roleCode: 'OWNER_ADMIN',
  staffMembershipId: 'member-owner',
  shiftSessionId: null,
};

const managerBranch1 = {
  userId: 'mgr-1',
  tenantId: 'tenant-1',
  branchId: 'branch-1',
  roleCode: 'MANAGER',
  staffMembershipId: 'member-mgr-1',
  shiftSessionId: null,
};

function makeService(prisma: Record<string, unknown>, caslCan = true) {
  return new PayrollService(
    prisma as never,
    {
      getByUserId: jest
        .fn()
        .mockImplementation((uid: string) =>
          Promise.resolve(uid === 'owner-1' ? ownerContext : managerBranch1),
        ),
    } as never,
    { can: jest.fn().mockReturnValue(caslCan) } as never,
  );
}

describe('PayrollService Phase 1 & 2 rules', () => {
  it('should resolve branch override over tenant setting and fall back to tenant when null', async () => {
    const service = makeService({
      branch: {
        findFirst: jest.fn().mockResolvedValue({ id: 'branch-1', name: 'Bole' }),
      },
      tenantSettings: {
        findUnique: jest.fn().mockResolvedValue({
          calendarPreference: 'ETHIOPIAN',
          payrollMode: 'SIMPLE_NET',
        }),
      },
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue({
          calendarPreferenceOverride: 'GREGORIAN',
          payrollModeOverride: null,
        }),
      },
    });

    const res = await service.getSettings('mgr-1');
    expect(res.data).toEqual({
      branchId: 'branch-1',
      branchName: 'Bole',
      tenantCalendarPreference: 'ETHIOPIAN',
      tenantPayrollMode: 'SIMPLE_NET',
      branchCalendarPreferenceOverride: 'GREGORIAN',
      branchPayrollModeOverride: null,
      calendarPreference: 'GREGORIAN',
      payrollMode: 'SIMPLE_NET',
      calendarPreferenceSource: 'branch',
      payrollModeSource: 'tenant',
      transportTaxExemptCap: 600,
      payrollAutoDraftEnabled: false,
      payrollAutoDraftLeadDays: 2,
      payrollAutoDraftScope: 'PER_BRANCH',
    });
  });

  it('should prevent managers from accessing payroll runs belonging to another branch', async () => {
    const service = makeService({
      payrollRun: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'run-2',
          tenantId: 'tenant-1',
          branchId: 'branch-2',
          status: 'DRAFT',
          periodStart: new Date('2026-12-01T00:00:00Z'),
          periodEnd: new Date('2026-12-31T00:00:00Z'),
          label: 'Dec',
          currencyCode: 'ETB',
          totalGross: 0,
          totalOt: 0,
          totalTips: 0,
          totalDeductions: 0,
          totalNet: 0,
          approvedAt: null,
          paidAt: null,
          createdAt: new Date(),
          lines: [],
        }),
      },
    });

    await expect(service.getRun('mgr-1', 'run-2')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('should reject creating a duplicate active payroll run for the same branch and period', async () => {
    const service = makeService({
      branch: {
        findFirst: jest.fn().mockResolvedValue({ id: 'branch-1', name: 'Bole' }),
      },
      payrollRun: {
        findFirst: jest.fn().mockResolvedValue({ id: 'existing-run' }),
      },
    });

    await expect(
      service.createRun('mgr-1', {
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('should block cancelling a run that already has paid lines', async () => {
    const service = makeService({
      payrollRun: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'run-1',
          tenantId: 'tenant-1',
          branchId: 'branch-1',
          status: 'APPROVED',
        }),
      },
      payrollLine: {
        count: jest.fn().mockResolvedValue(2),
      },
    });

    await expect(service.cancelRun('mgr-1', 'run-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('should forbid non-owners from modifying tenant-level payroll defaults', async () => {
    const service = makeService({});
    await expect(
      service.updateSettings('mgr-1', { payrollMode: 'ETHIOPIAN_TAX' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('should attach openShiftCount for hourly staff in getRun', async () => {
    const service = makeService({
      payrollRun: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'run-1',
          tenantId: 'tenant-1',
          branchId: 'branch-1',
          status: 'DRAFT',
          periodStart: new Date('2026-12-01T00:00:00Z'),
          periodEnd: new Date('2026-12-31T00:00:00Z'),
          label: 'Dec 2026',
          currencyCode: 'ETB',
          calendarMode: 'ETHIOPIAN',
          payrollMode: 'SIMPLE_NET',
          branch: { name: 'Bole' },
          totalGross: 2000,
          totalOt: 0,
          totalTips: 0,
          totalDeductions: 0,
          totalNet: 2000,
          approvedAt: null,
          paidAt: null,
          createdAt: new Date(),
          lines: [
            {
              id: 'line-1',
              runId: 'run-1',
              staffMembershipId: 'mem-hourly',
              staffName: 'Abebe',
              roleCode: 'WAITER',
              payType: 'HOURLY',
              basePay: 100,
              regularHours: 20,
              otHours: 0,
              otRate: 150,
              otAmount: 0,
              tipAmount: 0,
              baseGross: 2000,
              deductions: 0,
              gross: 2000,
              net: 2000,
              payMethod: null,
              paidAt: null,
              notes: null,
            },
          ],
          _count: { lines: 1 },
        }),
      },
      shiftSession: {
        groupBy: jest.fn().mockResolvedValue([
          { staffMembershipId: 'mem-hourly', _count: { _all: 1 } },
        ]),
      },
      tenantSettings: {
        findUnique: jest.fn().mockResolvedValue({ transportTaxExemptCap: 600 }),
      },
    });

    const res = await service.getRun('mgr-1', 'run-1');
    expect(res.data.lines[0].openShiftCount).toBe(1);
    expect(res.data.branchName).toBe('Bole');
  });

  it('should recalculate draft run preserving tips and deductions while syncing active staff', async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const lineUpdate = jest.fn().mockResolvedValue({});
    const lineCreate = jest.fn().mockResolvedValue({ id: 'line-new' });
    const runUpdate = jest.fn().mockResolvedValue({});
    const findRun = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'run-1',
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        status: 'DRAFT',
        calendarMode: 'ETHIOPIAN',
        payrollMode: 'SIMPLE_NET',
        periodStart: new Date('2026-12-01T00:00:00Z'),
        periodEnd: new Date('2026-12-30T00:00:00Z'),
        lines: [
          {
            id: 'line-keep',
            staffMembershipId: 'mem-1',
            otHours: 2,
            otRate: 100,
            otAmount: 200,
            tipAmount: 150,
            absenceStatus: 'EXCUSED',
            absenceDeduction: 0,
            shortageDeduction: 0,
            otherDeductions: 50,
            deductions: 50,
            paidAt: null,
          },
          {
            id: 'line-stale',
            staffMembershipId: 'mem-gone',
            otHours: 0,
            otRate: null,
            otAmount: 0,
            tipAmount: 0,
            deductions: 0,
            paidAt: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        id: 'run-1',
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        status: 'DRAFT',
        calendarMode: 'ETHIOPIAN',
        payrollMode: 'SIMPLE_NET',
        periodStart: new Date('2026-12-01T00:00:00Z'),
        periodEnd: new Date('2026-12-30T00:00:00Z'),
        label: 'Dec 2026',
        currencyCode: 'ETB',
        branch: { name: 'Bole' },
        totalGross: 5350,
        totalOt: 200,
        totalTips: 150,
        totalDeductions: 50,
        totalNet: 5300,
        approvedAt: null,
        paidAt: null,
        createdAt: new Date(),
        lines: [],
        _count: { lines: 2 },
      });

    const service = makeService({
      branch: {
        findFirst: jest.fn().mockResolvedValue({ id: 'branch-1', name: 'Bole' }),
      },
      tenantSettings: {
        findUnique: jest.fn().mockResolvedValue({
          calendarPreference: 'ETHIOPIAN',
          payrollMode: 'SIMPLE_NET',
          transportTaxExemptCap: 600,
        }),
      },
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      payrollRun: { findFirst: findRun, update: runUpdate },
      tenantStaffMembership: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'mem-1',
            employeeDisplayName: 'Abebe',
            payType: 'SALARY',
            basePay: 3000,
            hireDate: null,
            deactivatedAt: null,
            workingDays: [],
            roleAssignments: [{ role: { code: 'WAITER' } }],
          },
          {
            id: 'mem-new',
            employeeDisplayName: 'Sara',
            payType: 'SALARY',
            basePay: 2000,
            hireDate: null,
            deactivatedAt: null,
            workingDays: [],
            roleAssignments: [{ role: { code: 'CASHIER' } }],
          },
        ]),
      },
      shiftSession: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      staffLeaveRequest: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      staffAdvance: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      cashierReconciliation: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      dailyCloseWaiterLine: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      payrollLine: {
        deleteMany,
        update: lineUpdate,
        create: lineCreate,
        aggregate: jest.fn().mockResolvedValue({
          _sum: {
            baseGross: 5000,
            otAmount: 200,
            tipAmount: 150,
            deductions: 50,
            gross: 5350,
            net: 5300,
          },
        }),
      },
    });

    await service.recalculateRun('mgr-1', 'run-1');

    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['line-stale'] } },
    });
    expect(lineUpdate).toHaveBeenCalledWith({
      where: { id: 'line-keep' },
      data: expect.objectContaining({
        baseGross: 3000,
        otAmount: 200,
        absenceStatus: 'EXCUSED',
        gross: 3350,
        net: 3300,
      }),
    });
    expect(lineCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        staffMembershipId: 'mem-new',
        baseGross: 2000,
        net: 2000,
      }),
    });
  });

  it('should prorate monthly salary by hireDate and detect absent days with paid/unpaid leave', () => {
    // 10-day period (Dec 1-10), hired on Dec 6 -> payable 5/10 days -> half of 2000 = 1000
    const snap = computeAttendanceSnapshot({
      periodStart: new Date('2026-12-01T00:00:00.000Z'),
      periodEnd: new Date('2026-12-10T00:00:00.000Z'),
      payType: 'SALARY',
      basePay: 2000,
      hireDate: new Date('2026-12-06T00:00:00.000Z'),
      sessions: [
        {
          clockInAt: new Date('2026-12-06T08:00:00.000Z'),
          clockOutAt: new Date('2026-12-06T16:00:00.000Z'),
          businessDate: new Date('2026-12-06T00:00:00.000Z'),
        },
        {
          clockInAt: new Date('2026-12-07T08:00:00.000Z'),
          clockOutAt: new Date('2026-12-07T16:00:00.000Z'),
          businessDate: new Date('2026-12-07T00:00:00.000Z'),
        },
      ],
      leaves: [
        {
          startDate: new Date('2026-12-08T00:00:00.000Z'),
          endDate: new Date('2026-12-08T00:00:00.000Z'),
          isPaid: true,
        },
        {
          startDate: new Date('2026-12-09T00:00:00.000Z'),
          endDate: new Date('2026-12-09T00:00:00.000Z'),
          isPaid: false,
        },
      ],
    });

    expect(snap.included).toBe(true);
    if (!snap.included) return;
    expect(snap.scheduledDays).toBe(10);
    expect(snap.payableDays).toBe(5);
    expect(snap.workedDays).toBe(2);
    expect(snap.paidLeaveDays).toBe(1);
    expect(snap.unpaidLeaveDays).toBe(1);
    expect(snap.absentDays).toBe(1);
    expect(snap.baseGross).toBe(1000);
    expect(snap.proratedNote).toContain('2026-12-06');
  });

  it('should exclude staff hired after periodEnd and compute DAILY pay from worked + paid leave days', () => {
    const excluded = computeAttendanceSnapshot({
      periodStart: new Date('2026-11-01T00:00:00.000Z'),
      periodEnd: new Date('2026-11-30T00:00:00.000Z'),
      payType: 'SALARY',
      basePay: 2000,
      hireDate: new Date('2026-12-02T00:00:00.000Z'),
      sessions: [],
      leaves: [],
    });
    expect(excluded.included).toBe(false);

    const daily = computeAttendanceSnapshot({
      periodStart: new Date('2026-12-01T00:00:00.000Z'),
      periodEnd: new Date('2026-12-05T00:00:00.000Z'),
      payType: 'DAILY',
      basePay: 300,
      sessions: [
        {
          clockInAt: new Date('2026-12-01T08:00:00.000Z'),
          clockOutAt: new Date('2026-12-01T16:00:00.000Z'),
          businessDate: new Date('2026-12-01T00:00:00.000Z'),
        },
        {
          clockInAt: new Date('2026-12-02T08:00:00.000Z'),
          clockOutAt: new Date('2026-12-02T16:00:00.000Z'),
          businessDate: new Date('2026-12-02T00:00:00.000Z'),
        },
      ],
      leaves: [],
    });
    expect(daily.included).toBe(true);
    if (!daily.included) return;
    expect(daily.workedDays).toBe(2);
    expect(daily.baseGross).toBe(600);
  });

  it('should clamp open hourly shifts at periodEnd so past runs do not bleed into future months', () => {
    const snap = computeAttendanceSnapshot({
      periodStart: new Date('2026-12-01T00:00:00.000Z'),
      periodEnd: new Date('2026-12-01T00:00:00.000Z'),
      payType: 'HOURLY',
      basePay: 100,
      sessions: [
        {
          clockInAt: new Date('2026-12-01T16:00:00.000Z'),
          clockOutAt: null,
          businessDate: new Date('2026-12-01T00:00:00.000Z'),
        },
      ],
      leaves: [],
      now: new Date('2026-12-15T12:00:00.000Z'),
    });
    expect(snap.included).toBe(true);
    if (!snap.included) return;
    expect(snap.openShiftCount).toBe(1);
    expect(snap.regularHours).toBe(8);
    expect(snap.baseGross).toBe(800);
  });

  it('should apply absence deduction via PayrollAdjustmentsService without wiping other deductions', async () => {
    const lineUpdate = jest.fn().mockImplementation(({ data }) =>
      Promise.resolve({
        id: 'line-1',
        runId: 'run-1',
        staffMembershipId: 'mem-1',
        staffName: 'Abebe',
        roleCode: 'WAITER',
        payType: 'SALARY',
        basePay: 3000,
        regularHours: null,
        scheduledDays: 30,
        payableDays: 30,
        workedDays: 28,
        paidLeaveDays: 0,
        unpaidLeaveDays: 0,
        absentDays: 2,
        absenceStatus: data.absenceStatus,
        absenceDeduction: data.absenceDeduction,
        advanceDeduction: data.advanceDeduction,
        shortageDeduction: data.shortageDeduction,
        otherDeductions: 100,
        otHours: 0,
        otRate: null,
        otAmount: 0,
        tipAmount: 0,
        baseGross: 3000,
        deductions: data.deductions,
        gross: data.gross,
        net: data.net,
        payMethod: null,
        paidAt: null,
        notes: null,
      }),
    );

    const prismaMock = {
      payrollRun: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'run-1',
          tenantId: 'tenant-1',
          branchId: 'branch-1',
          status: 'DRAFT',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      payrollLine: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'line-1',
          runId: 'run-1',
          payType: 'SALARY',
          basePay: 3000,
          regularHours: null,
          scheduledDays: 30,
          absentDays: 2,
          unpaidLeaveDays: 0,
          absenceDeduction: 0,
          advanceDeduction: 500,
          shortageDeduction: 0,
          otherDeductions: 100,
          otHours: 0,
          otRate: null,
          otAmount: 0,
          tipAmount: 0,
          baseGross: 3000,
          paidAt: null,
        }),
        update: lineUpdate,
        aggregate: jest.fn().mockResolvedValue({
          _sum: {
            baseGross: 3000,
            otAmount: 0,
            tipAmount: 0,
            deductions: 800,
            gross: 3000,
            net: 2200,
          },
        }),
      },
    };

    const service = makeService(prismaMock);
    const adjustments = new PayrollAdjustmentsService(
      prismaMock as never,
      service,
    );

    const res = await adjustments.handleAbsence('mgr-1', 'run-1', 'line-1', {
      action: 'APPLY',
    });

    expect(res.data.absenceStatus).toBe('APPLIED');
    expect(res.data.absenceDeduction).toBe(200);
    expect(res.data.deductions).toBe(800);
    expect(res.data.net).toBe(2200);
  });

  it('should compute Ethiopian Proclamation 1395/2025 progressive income tax across all brackets', () => {
    expect(computeEthiopianIncomeTax(0)).toBe(0);
    expect(computeEthiopianIncomeTax(2000)).toBe(0);
    expect(computeEthiopianIncomeTax(3000)).toBe(150);
    expect(computeEthiopianIncomeTax(4000)).toBe(300);
    expect(computeEthiopianIncomeTax(6000)).toBe(700);
    expect(computeEthiopianIncomeTax(7000)).toBe(900);
    expect(computeEthiopianIncomeTax(10000)).toBe(1650);
    expect(computeEthiopianIncomeTax(12000)).toBe(2250);
    expect(computeEthiopianIncomeTax(20000)).toBe(4950);
  });

  it('should compute ETHIOPIAN_TAX amounts with 600 ETB transport exemption and 7%/11% pension', () => {
    const taxable = computeLineAmounts({
      payType: 'SALARY',
      basePay: 10000,
      regularHours: null,
      payrollMode: 'ETHIOPIAN_TAX',
      pensionExempt: false,
      transportAllowance: 1000,
      mealAllowance: 500,
      housingAllowance: 0,
      bonusAmount: 0,
      otHours: 0,
      otRate: null,
      otAmountOverride: 500,
      tipAmount: 300,
      advanceDeduction: 1000,
    });

    // Transport 1000 - 600 exempt = 400 taxable.
    // Taxable income = 10000 + 400 + 500 + 500 = 11400
    // Tax = 11400 * 0.30 - 1350 = 2070
    // Pension on baseGross (10000): 7% = 700 employee, 11% = 1100 employer
    // Gross = 10000 + 1500 + 500 + 300 = 12300
    // Deductions = 2070 + 700 + 1000 = 3770 -> Net = 8530
    expect(taxable.taxableIncome).toBe(11400);
    expect(taxable.incomeTax).toBe(2070);
    expect(taxable.employeePension).toBe(700);
    expect(taxable.employerPension).toBe(1100);
    expect(taxable.gross).toBe(12300);
    expect(taxable.deductions).toBe(3770);
    expect(taxable.net).toBe(8530);

    const exemptPension = computeLineAmounts({
      payType: 'SALARY',
      basePay: 10000,
      regularHours: null,
      payrollMode: 'ETHIOPIAN_TAX',
      pensionExempt: true,
      otHours: 0,
      otRate: null,
    });
    expect(exemptPension.incomeTax).toBe(1650);
    expect(exemptPension.employeePension).toBe(0);
    expect(exemptPension.employerPension).toBe(0);

    const simpleNet = computeLineAmounts({
      payType: 'SALARY',
      basePay: 10000,
      regularHours: null,
      payrollMode: 'SIMPLE_NET',
      transportAllowance: 1000,
      otHours: 0,
      otRate: null,
    });
    expect(simpleNet.taxableIncome).toBe(0);
    expect(simpleNet.incomeTax).toBe(0);
    expect(simpleNet.employeePension).toBe(0);
    expect(simpleNet.employerPension).toBe(0);
    expect(simpleNet.gross).toBe(11000);
    expect(simpleNet.net).toBe(11000);
  });

  it('should return paginated self-service payslips for the signed-in staff member', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'line-self-1',
        runId: 'run-1',
        staffMembershipId: 'member-mgr-1',
        staffName: 'Abel Tesfaye',
        roleCode: 'WAITER',
        payType: 'SALARY',
        basePay: 6000,
        bankName: 'CBE',
        bankAccountNumber: '1000123456',
        tinNumber: '00998877',
        pensionExempt: false,
        regularHours: null,
        scheduledDays: 30,
        payableDays: 30,
        workedDays: 30,
        paidLeaveDays: 0,
        unpaidLeaveDays: 0,
        absentDays: 0,
        absenceStatus: 'NONE',
        absenceDeduction: 0,
        advanceDeduction: 0,
        shortageDeduction: 0,
        otherDeductions: 0,
        proratedNote: null,
        transportAllowance: 600,
        mealAllowance: 0,
        housingAllowance: 0,
        bonusAmount: 0,
        otHours: 0,
        otRate: null,
        otAmount: 0,
        tipAmount: 0,
        baseGross: 6000,
        taxableIncome: 6000,
        incomeTax: 700,
        employeePension: 420,
        employerPension: 660,
        deductions: 1120,
        gross: 6600,
        net: 5480,
        payMethod: 'BANK',
        paidAt: new Date('2026-12-31T12:00:00Z'),
        notes: null,
        tenant: { displayName: 'Zema Kitchen' },
        run: {
          id: 'run-1',
          label: 'Tahsas 2019',
          periodStart: new Date('2026-12-10T00:00:00Z'),
          periodEnd: new Date('2027-01-08T00:00:00Z'),
          status: 'PAID',
          payrollMode: 'ETHIOPIAN_TAX',
          calendarMode: 'ETHIOPIAN',
          currencyCode: 'ETB',
          branch: { name: 'Bole' },
        },
      },
    ]);

    const service = makeService({
      payrollLine: {
        count: jest.fn().mockResolvedValue(1),
        findMany,
      },
    });

    const res = await service.listMyPayslips('mgr-1', 1, 20);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: 'tenant-1',
          staffMembershipId: 'member-mgr-1',
          run: { status: { in: ['APPROVED', 'PAID'] } },
        },
      }),
    );
    expect(res.data).toHaveLength(1);
    expect(res.data[0].tenantName).toBe('Zema Kitchen');
    expect(res.data[0].incomeTax).toBe(700);
    expect(res.data[0].employeePension).toBe(420);
    expect(res.data[0].net).toBe(5480);
  });

  it('should resolve Ethiopian/Gregorian monthly bounds and auto-draft trigger windows', () => {
    const ethBounds = resolveCurrentMonthlyBounds('ETHIOPIAN', '2026-12-28');
    expect(ethBounds).toEqual({
      periodStart: '2026-12-10',
      periodEnd: '2027-01-08',
      label: 'Tahsas 2019',
    });

    const gregBounds = resolveCurrentMonthlyBounds('GREGORIAN', '2026-12-28');
    expect(gregBounds).toEqual({
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      label: 'December 2026',
    });

    expect(isWithinAutoDraftWindow('2027-01-05', '2026-12-10', '2027-01-08', 2)).toBe(false);
    expect(isWithinAutoDraftWindow('2027-01-06', '2026-12-10', '2027-01-08', 2)).toBe(true);
    expect(isWithinAutoDraftWindow('2027-01-08', '2026-12-10', '2027-01-08', 2)).toBe(true);
  });

  it('should auto-draft missing branch runs inside the lead window and respect cancelled runs', async () => {
    const createRunMock = jest.fn().mockResolvedValue({ id: 'new-run-1' });
    const service = makeService({
      tenantSettings: {
        findMany: jest.fn().mockResolvedValue([
          {
            tenantId: 'tenant-1',
            payrollAutoDraftLeadDays: 3,
            payrollAutoDraftScope: 'PER_BRANCH',
          },
        ]),
        findUnique: jest.fn().mockResolvedValue({
          calendarPreference: 'ETHIOPIAN',
          payrollMode: 'SIMPLE_NET',
          transportTaxExemptCap: 600,
          payrollAutoDraftEnabled: true,
          payrollAutoDraftLeadDays: 3,
          payrollAutoDraftScope: 'PER_BRANCH',
        }),
      },
      branch: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'b-bole' }, { id: 'b-piassa' }]),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'b-bole', name: 'Bole' })
          .mockResolvedValueOnce({ id: 'b-piassa', name: 'Piassa' }),
      },
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      payrollRun: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'cancelled-or-existing' })
          .mockResolvedValueOnce(null),
        create: createRunMock,
      },
      tenantStaffMembership: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      payrollLine: {
        aggregate: jest.fn().mockResolvedValue({ _sum: {} }),
      },
      payrollRunUpdate: jest.fn(),
    });

    // Wire payrollRun.update cleanly on the mock
    (service as unknown as { prisma: { payrollRun: Record<string, unknown> } }).prisma.payrollRun.update =
      jest.fn().mockResolvedValue({});

    const summary = await service.runAutoDraftTick(
      new Date('2027-01-06T12:00:00Z'),
    );
    expect(summary).toEqual({ checkedTenants: 1, createdCount: 1 });
    expect(createRunMock).toHaveBeenCalledTimes(1);
    expect(createRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant-1',
          branchId: 'b-piassa',
          label: 'Tahsas 2019',
          status: 'DRAFT',
        }),
      }),
    );
  });
});
