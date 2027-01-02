import {
  asWaiterFloorMode,
  ensureRosterShiftSession,
  resolveStationDirectOrderShift,
} from './waiter-floor-access';

describe('waiter floor access', () => {
  it('should asWaiterFloorMode defaults to SHIFT', () => {
    expect(asWaiterFloorMode(undefined)).toBe('SHIFT');
    expect(asWaiterFloorMode('ROSTER')).toBe('ROSTER');
    expect(asWaiterFloorMode('SHIFT')).toBe('SHIFT');
  });

  it('should reuses open session on the same business day', async () => {
    const today = new Date('2026-12-12T00:00:00.000Z');
    const prisma = {
      shiftSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-1',
          businessDate: today,
        }),
        update: jest.fn(),
        create: jest.fn(),
      },
    };

    const id = await ensureRosterShiftSession(
      prisma as any,
      {
        tenantId: 't1',
        branchId: 'b1',
        staffMembershipId: 'm1',
        shiftSessionId: null,
      },
      {
        waiterFloorMode: 'ROSTER',
        businessDayCutoffHour: 6,
        timezone: 'Africa/Addis_Ababa',
      },
      // Sat 10:00 Addis = Sat 07:00 UTC → business day Dec 12 with cutoff 6
      new Date('2026-12-12T07:00:00.000Z'),
    );

    expect(id).toBe('sess-1');
    expect(prisma.shiftSession.update).not.toHaveBeenCalled();
    expect(prisma.shiftSession.create).not.toHaveBeenCalled();
  });

  it('should closes stale session and opens a new one after cutoff roll', async () => {
    const yesterday = new Date('2026-12-11T00:00:00.000Z');
    const prisma = {
      shiftSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-old',
          businessDate: yesterday,
        }),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({ id: 'sess-new' }),
      },
    };

    const now = new Date('2026-12-12T07:00:00.000Z'); // Sat 10:00 Addis
    const id = await ensureRosterShiftSession(
      prisma as any,
      {
        tenantId: 't1',
        branchId: 'b1',
        staffMembershipId: 'm1',
        shiftSessionId: 'sess-old',
      },
      {
        waiterFloorMode: 'ROSTER',
        businessDayCutoffHour: 6,
        timezone: 'Africa/Addis_Ababa',
      },
      now,
    );

    expect(prisma.shiftSession.update).toHaveBeenCalledWith({
      where: { id: 'sess-old' },
      data: { state: 'CLOSED', clockOutAt: now },
    });
    expect(prisma.shiftSession.create).toHaveBeenCalled();
    expect(id).toBe('sess-new');
  });

  it('should opens quiet session for Spot Orders in SHIFT mode', async () => {
    const prisma = {
      branch: {
        findUnique: jest.fn().mockResolvedValue({
          timezone: 'Africa/Addis_Ababa',
        }),
      },
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue({
          waiterFloorMode: 'SHIFT',
          businessDayCutoffHour: 6,
        }),
      },
      shiftSession: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 'sess-quiet' }),
      },
    };

    const result = await resolveStationDirectOrderShift(
      prisma as any,
      {
        tenantId: 't1',
        branchId: 'b1',
        staffMembershipId: 'm1',
        shiftSessionId: null,
      } as any,
      { directOrderEnabled: true, require: true },
      new Date('2026-12-12T07:00:00.000Z'),
    );

    expect(result.shiftSessionId).toBe('sess-quiet');
    expect(prisma.shiftSession.create).toHaveBeenCalled();
  });

  it('should recover from P2002 race on concurrent ensureRosterShiftSession calls', async () => {
    const today = new Date('2026-12-12T00:00:00.000Z');
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'sess-winner', businessDate: today });
    const create = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('P2002'), { code: 'P2002' }));
    const prisma = {
      shiftSession: {
        findFirst,
        update: jest.fn(),
        create,
      },
    };

    const id = await ensureRosterShiftSession(
      prisma as any,
      {
        tenantId: 't1',
        branchId: 'b1',
        staffMembershipId: 'm1',
        shiftSessionId: null,
      },
      {
        waiterFloorMode: 'ROSTER',
        businessDayCutoffHour: 6,
        timezone: 'Africa/Addis_Ababa',
      },
      new Date('2026-12-12T07:00:00.000Z'),
    );

    expect(id).toBe('sess-winner');
    expect(create).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledTimes(2);
  });
});
