import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../../casl/casl.service';
import { businessDateUtc } from '../../common/business-date';
import { PrismaService } from '../../database/prisma.service';
import { normalizeBankKey } from '../../payment-banks/payment-banks.constants';
import { RoomsAccessService } from '../access/rooms-access.service';
import {
  STAY_LIST_INCLUDE,
} from '../shared/rooms-constants';
import {
  computeFolioTotals,
  computeHours,
  computeNights,
  localYmd,
  num,
  parseCheckIn,
  parseCheckout,
  round2,
  startOfLocalDay,
  toRoomDto,
  toStayDto,
} from '../shared/rooms-format';

@Injectable()
export class RoomsReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: RoomsAccessService,
    private readonly casl: CaslService,
  ) {}

  async listInHouseStays(userId: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);
    const rows = await this.prisma.roomStay.findMany({
      where: { branchId: context.branchId!, status: 'IN_HOUSE' },
      include: STAY_LIST_INCLUDE,
      orderBy: { checkInAt: 'desc' },
      take: 200,
    });
    return {
      data: rows.map((row) => toStayDto(row)),
    };
  }

  async listStays(
    userId: string,
    filters: {
      status?: string;
      from?: string;
      to?: string;
      search?: string;
      roomId?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);

    const statusParam = (filters.status || '').trim().toUpperCase();
    const validStatuses = [
      'RESERVED',
      'IN_HOUSE',
      'CHECKED_OUT',
      'CANCELLED',
      'NO_SHOW',
    ];
    let statusWhere: Prisma.RoomStayWhereInput['status'];
    if (statusParam === 'HISTORY') {
      statusWhere = { in: ['CHECKED_OUT', 'CANCELLED', 'NO_SHOW'] };
    } else if (statusParam === 'ACTIVE') {
      statusWhere = { in: ['RESERVED', 'IN_HOUSE'] };
    } else if (statusParam && validStatuses.includes(statusParam)) {
      statusWhere = statusParam;
    }

    const search = filters.search?.trim();
    const fromDate = filters.from ? parseCheckIn(filters.from) : null;
    const toDate = filters.to ? parseCheckout(filters.to) : null;
    if (toDate) {
      toDate.setHours(23, 59, 59, 999);
    }

    const where: Prisma.RoomStayWhereInput = {
      branchId: context.branchId!,
      ...(statusWhere ? { status: statusWhere } : {}),
      ...(filters.roomId ? { hotelRoomId: filters.roomId } : {}),
      ...(fromDate ? { plannedCheckOutAt: { gte: fromDate } } : {}),
      ...(toDate ? { checkInAt: { lte: toDate } } : {}),
      ...(search
        ? {
            OR: [
              { guestName: { contains: search, mode: 'insensitive' } },
              { guestPhone: { contains: search, mode: 'insensitive' } },
              { reservationCode: { contains: search, mode: 'insensitive' } },
              {
                hotelRoom: {
                  roomNumber: { contains: search, mode: 'insensitive' },
                },
              },
            ],
          }
        : {}),
    };
    const page = Math.max(Number(filters.page) || 1, 1);
    const limit = Math.min(Math.max(Number(filters.limit) || 20, 1), 100);
    const [rows, total] = await Promise.all([
      this.prisma.roomStay.findMany({
        where,
        include: STAY_LIST_INCLUDE,
        orderBy:
          statusParam === 'RESERVED'
            ? [{ checkInAt: 'asc' }, { id: 'asc' }]
            : [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.roomStay.count({ where }),
    ]);

    return {
      data: rows.map((row) => toStayDto(row)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async checkAvailability(
    userId: string,
    fromRaw: string,
    toRaw: string,
    excludeStayId?: string,
  ) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);
    if (!fromRaw || !toRaw) {
      throw new UnprocessableEntityException(
        'Both from and to dates are required.',
      );
    }
    const startAt = parseCheckIn(fromRaw);
    const endAt = parseCheckout(toRaw);
    if (endAt <= startAt) {
      throw new UnprocessableEntityException(
        'Check-out date must be after check-in date.',
      );
    }

    const nights = computeNights(startAt, endAt);
    const hours = computeHours(startAt, endAt);
    // Overlap: requested [startAt, endAt) vs stay [plannedCheckIn|checkIn, plannedCheckOut).
    // Push the date window into SQL so we do not load every active stay for every room.
    const rooms = await this.prisma.hotelRoom.findMany({
      where: { branchId: context.branchId!, archivedAt: null },
      include: {
        defaultWaiter: { select: { id: true, employeeDisplayName: true } },
        stays: {
          where: {
            status: { in: ['RESERVED', 'IN_HOUSE'] },
            ...(excludeStayId ? { id: { not: excludeStayId } } : {}),
            plannedCheckOutAt: { gt: startAt },
            OR: [
              { plannedCheckInAt: { lt: endAt } },
              {
                AND: [
                  { plannedCheckInAt: null },
                  { checkInAt: { lt: endAt } },
                ],
              },
            ],
          },
          select: {
            id: true,
            status: true,
            stayMode: true,
            guestName: true,
            reservationCode: true,
            checkInAt: true,
            plannedCheckInAt: true,
            plannedCheckOutAt: true,
            mealPlan: true,
          },
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { roomNumber: 'asc' }],
    });

    const data = rooms.map((room) => {
      // Belt-and-suspenders for coalesce(plannedCheckInAt, checkInAt) edge cases.
      const conflicts = room.stays.filter((s) => {
        const sStart = s.plannedCheckInAt ?? s.checkInAt;
        const sEnd = s.plannedCheckOutAt;
        return startAt < sEnd && endAt > sStart;
      });
      const available = room.status !== 'OOO' && conflicts.length === 0;
      const hourlyRate = num(room.hourlyRate);
      const dayUseRate = num(room.dayUseRate);
      const estimatedDayUseTotal =
        hourlyRate > 0
          ? round2(hours * hourlyRate)
          : dayUseRate > 0
            ? round2(dayUseRate)
            : round2(num(room.pricePerNight));
      return {
        ...toRoomDto(room),
        availableForDates: available,
        estimatedNights: nights,
        estimatedHours: hours,
        estimatedRoomTotal: round2(nights * num(room.pricePerNight)),
        estimatedDayUseTotal,
        conflicts: conflicts.map((c) => ({
          id: c.id,
          status: c.status,
          stayMode: c.stayMode,
          guestName: c.guestName,
          reservationCode: c.reservationCode,
          checkInAt: c.plannedCheckInAt ?? c.checkInAt,
          plannedCheckOutAt: c.plannedCheckOutAt,
        })),
      };
    });

    return { data, meta: { from: startAt, to: endAt, nights, hours } };
  }

  async getStayFolio(userId: string, stayId: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);

    const stay = await this.prisma.roomStay.findFirst({
      where: { id: stayId, branchId: context.branchId! },
      include: {
        hotelRoom: {
          select: {
            roomNumber: true,
            roomType: true,
            floor: true,
            wing: true,
            status: true,
          },
        },
        tenant: { select: { displayName: true } },
        branch: { select: { name: true } },
        checkedInBy: { select: { employeeDisplayName: true } },
        checkedOutBy: { select: { employeeDisplayName: true } },
        entitlements: {
          orderBy: { businessDate: 'asc' },
          select: {
            id: true,
            mealType: true,
            businessDate: true,
            qtyAllowed: true,
            qtyUsed: true,
          },
        },
        // Keep voided rows — folio UI shows them struck through.
        folioCharges: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            chargeType: true,
            description: true,
            quantity: true,
            unitAmount: true,
            totalAmount: true,
            billId: true,
            businessDate: true,
            voidedAt: true,
            voidReason: true,
            createdAt: true,
            createdBy: { select: { employeeDisplayName: true } },
            bill: { select: { id: true, billNumber: true, totalAmount: true } },
          },
        },
        payments: {
          orderBy: { paidAt: 'asc' },
          select: {
            id: true,
            paymentStage: true,
            method: true,
            bankProvider: true,
            referenceNumber: true,
            receiptImageUrl: true,
            amount: true,
            note: true,
            businessDate: true,
            voidedAt: true,
            voidReason: true,
            paidAt: true,
            collectedBy: { select: { employeeDisplayName: true } },
          },
        },
        // Folio only needs open room-service sessions (CLOSED filtered on FE too).
        sessions: {
          where: { status: { not: 'CLOSED' } },
          orderBy: { openedAt: 'desc' },
          select: {
            id: true,
            status: true,
            version: true,
            openedAt: true,
            closedAt: true,
            closeReason: true,
            primaryWaiter: { select: { employeeDisplayName: true } },
            bill: {
              select: {
                id: true,
                billNumber: true,
                status: true,
                totalAmount: true,
                amountPaid: true,
              },
            },
            orderItems: {
              where: { cancelledAt: null, state: { not: 'CANCELLED' } },
              select: {
                id: true,
                itemNameSnapshot: true,
                quantity: true,
                unitPriceSnapshot: true,
                state: true,
              },
            },
          },
        },
      },
    });

    if (!stay) throw new NotFoundException('Stay not found.');

    const totals = computeFolioTotals({
      nights: stay.nights,
      hours: stay.hours,
      hourlyBilling: stay.hourlyBilling,
      stayMode: stay.stayMode,
      mealPlan: stay.mealPlan,
      ratePerNightSnapshot: stay.ratePerNightSnapshot,
      breakfastRateSnapshot: stay.breakfastRateSnapshot,
      discountAmount: stay.discountAmount,
      folioCharges: stay.folioCharges.filter((c) => !c.voidedAt),
      payments: stay.payments.filter((p) => !p.voidedAt),
    });

    return {
      data: {
        stay: toStayDto({
          ...stay,
          folioCharges: stay.folioCharges.filter((c) => !c.voidedAt),
          payments: stay.payments.filter((p) => !p.voidedAt),
          sessions: stay.sessions.map((s) => ({
            id: s.id,
            status: s.status,
            version: s.version,
          })),
        }),
        restaurantName: stay.tenant.displayName,
        branchName: stay.branch.name,
        checkedInByName: stay.checkedInBy?.employeeDisplayName ?? null,
        checkedOutByName: stay.checkedOutBy?.employeeDisplayName ?? null,
        totals,
        charges: stay.folioCharges.map((c) => ({
          id: c.id,
          chargeType: c.chargeType,
          description: c.description,
          quantity: num(c.quantity),
          unitAmount: num(c.unitAmount),
          totalAmount: num(c.totalAmount),
          billId: c.billId,
          billNumber: c.bill?.billNumber ?? null,
          businessDate: localYmd(c.businessDate),
          createdByName: c.createdBy?.employeeDisplayName ?? null,
          voidedAt: c.voidedAt,
          voidReason: c.voidReason,
          createdAt: c.createdAt,
        })),
        payments: stay.payments.map((p) => ({
          id: p.id,
          paymentStage: p.paymentStage,
          method: p.method,
          bankProvider: p.bankProvider,
          referenceNumber: p.referenceNumber,
          receiptImageUrl: p.receiptImageUrl,
          amount: num(p.amount),
          note: p.note,
          businessDate: localYmd(p.businessDate),
          collectedByName: p.collectedBy?.employeeDisplayName ?? null,
          voidedAt: p.voidedAt,
          voidReason: p.voidReason,
          paidAt: p.paidAt,
        })),
        roomSessions: stay.sessions.map((s) => ({
          id: s.id,
          status: s.status,
          version: s.version,
          openedAt: s.openedAt,
          closedAt: s.closedAt,
          closeReason: s.closeReason,
          waiterName: s.primaryWaiter?.employeeDisplayName ?? null,
          billId: s.bill?.id ?? null,
          billNumber: s.bill?.billNumber ?? null,
          billStatus: s.bill?.status ?? null,
          billTotal: s.bill ? num(s.bill.totalAmount) : null,
          billAmountPaid: s.bill ? num(s.bill.amountPaid) : null,
          items: s.orderItems.map((i) => ({
            id: i.id,
            itemName: i.itemNameSnapshot,
            quantity: i.quantity,
            unitPrice: num(i.unitPriceSnapshot),
            state: i.state,
          })),
        })),
      },
    };
  }

  async getSummary(userId: string, fromRaw?: string, toRaw?: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);

    const today = businessDateUtc();
    const todayYmd = localYmd(today);
    const fromDate = fromRaw ? startOfLocalDay(parseCheckIn(fromRaw)) : today;
    const toDate = toRaw ? startOfLocalDay(parseCheckIn(toRaw)) : today;
    const endExclusive = new Date(toDate);
    endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);

    const [
      rooms,
      activeStays,
      rangePayments,
      rangeCharges,
      allCashPaymentsAgg,
      allHandovers,
      rangeHandovers,
    ] = await Promise.all([
      this.prisma.hotelRoom.findMany({
        where: { branchId: context.branchId!, archivedAt: null },
        select: { id: true, status: true },
      }),
      this.prisma.roomStay.findMany({
        where: {
          branchId: context.branchId!,
          status: { in: ['IN_HOUSE', 'RESERVED'] },
        },
        include: STAY_LIST_INCLUDE,
        take: 300,
      }),
      this.prisma.roomStayPayment.findMany({
        where: {
          branchId: context.branchId!,
          voidedAt: null,
          businessDate: { gte: fromDate, lt: endExclusive },
        },
        include: {
          roomStay: {
            select: {
              id: true,
              guestName: true,
              reservationCode: true,
              hotelRoom: { select: { roomNumber: true } },
            },
          },
          collectedBy: { select: { id: true, employeeDisplayName: true } },
        },
        orderBy: { paidAt: 'desc' },
        take: 500,
      }),
      this.prisma.roomFolioCharge.findMany({
        where: {
          branchId: context.branchId!,
          voidedAt: null,
          businessDate: { gte: fromDate, lt: endExclusive },
        },
        select: { chargeType: true, totalAmount: true },
      }),
      this.prisma.roomStayPayment.groupBy({
        by: ['paymentStage'],
        where: {
          branchId: context.branchId!,
          voidedAt: null,
          method: 'CASH',
        },
        _sum: { amount: true },
      }),
      this.prisma.roomCashHandover.groupBy({
        by: ['status'],
        where: { branchId: context.branchId! },
        _sum: { amount: true },
      }),
      this.prisma.roomCashHandover.findMany({
        where: { branchId: context.branchId! },
        include: {
          handedOverBy: { select: { employeeDisplayName: true } },
          receivedBy: { select: { employeeDisplayName: true } },
        },
        orderBy: { handedOverAt: 'desc' },
        take: 50,
      }),
    ]);

    const totalRooms = rooms.length;
    const occupiedRooms = rooms.filter((r) => r.status === 'OCCUPIED').length;
    const availableRooms = rooms.filter((r) => r.status === 'AVAILABLE').length;
    const cleaningRooms = rooms.filter((r) => r.status === 'CLEANING').length;
    const oooRooms = rooms.filter((r) => r.status === 'OOO').length;
    const occupancyPct =
      totalRooms > 0 ? round2((occupiedRooms / totalRooms) * 100) : 0;

    const inHouseStays = activeStays.filter((s) => s.status === 'IN_HOUSE');
    const reservedStays = activeStays.filter((s) => s.status === 'RESERVED');

    const arrivalsToday = reservedStays.filter(
      (s) => localYmd(s.plannedCheckInAt ?? s.checkInAt) === todayYmd,
    ).length;
    const departuresToday = inHouseStays.filter(
      (s) => localYmd(s.plannedCheckOutAt) === todayYmd,
    ).length;

    let outstandingInHouseBalance = 0;
    let inHouseRoomCharges = 0;
    for (const stay of inHouseStays) {
      const totals = computeFolioTotals(stay);
      if (totals.balanceRemaining > 0) {
        outstandingInHouseBalance += totals.balanceRemaining;
      }
      inHouseRoomCharges += totals.roomChargesTotal + totals.breakfastChargesTotal;
    }

    let reservationDepositsHeld = 0;
    for (const stay of reservedStays) {
      const totals = computeFolioTotals(stay);
      if (totals.amountPaid > 0) {
        reservationDepositsHeld += totals.amountPaid;
      }
    }

    let cashCollected = 0;
    let transferCollected = 0;
    let cardCollected = 0;
    let refundsTotal = 0;
    const byStaff = new Map<
      string,
      { staffName: string; cash: number; transfer: number; card: number; total: number; count: number }
    >();
    const byBank = new Map<string, { bank: string; amount: number; count: number }>();

    for (const p of rangePayments) {
      const raw = num(p.amount);
      const signed = p.paymentStage === 'REFUND' ? -Math.abs(raw) : raw;
      if (p.paymentStage === 'REFUND') {
        refundsTotal += Math.abs(raw);
      }
      if (p.method === 'CASH') cashCollected += signed;
      else if (p.method === 'TRANSFER') {
        transferCollected += signed;
        const bankKey = normalizeBankKey(p.bankProvider) ?? 'other';
        const b = byBank.get(bankKey) ?? { bank: bankKey, amount: 0, count: 0 };
        b.amount = round2(b.amount + signed);
        b.count += 1;
        byBank.set(bankKey, b);
      } else if (p.method === 'CARD') cardCollected += signed;

      const sKey = p.collectedBy?.id ?? 'unknown';
      const sName = p.collectedBy?.employeeDisplayName ?? 'Front Desk';
      const entry = byStaff.get(sKey) ?? {
        staffName: sName,
        cash: 0,
        transfer: 0,
        card: 0,
        total: 0,
        count: 0,
      };
      if (p.method === 'CASH') entry.cash = round2(entry.cash + signed);
      else if (p.method === 'TRANSFER')
        entry.transfer = round2(entry.transfer + signed);
      else if (p.method === 'CARD') entry.card = round2(entry.card + signed);
      entry.total = round2(entry.total + signed);
      entry.count += 1;
      byStaff.set(sKey, entry);
    }

    const foodPostedToRoom = round2(
      rangeCharges
        .filter((c) => c.chargeType === 'ROOM_SERVICE')
        .reduce((acc, c) => acc + num(c.totalAmount), 0),
    );
    const extraChargesInRange = round2(
      rangeCharges
        .filter(
          (c) => c.chargeType !== 'ROOM_SERVICE' && c.chargeType !== 'DISCOUNT',
        )
        .reduce((acc, c) => acc + num(c.totalAmount), 0),
    );

    const allTimeNetCash = allCashPaymentsAgg.reduce((acc, row) => {
      const raw = num(row._sum.amount);
      return (
        acc + (row.paymentStage === 'REFUND' ? -Math.abs(raw) : raw)
      );
    }, 0);
    const confirmedHandoverTotal = allHandovers
      .filter((h) => h.status === 'CONFIRMED')
      .reduce((acc, h) => acc + num(h._sum.amount), 0);
    const pendingHandoverTotal = allHandovers
      .filter((h) => h.status === 'PENDING')
      .reduce((acc, h) => acc + num(h._sum.amount), 0);
    const cashInDrawer = round2(
      Math.max(0, allTimeNetCash - confirmedHandoverTotal - pendingHandoverTotal),
    );

    const totalCollected = round2(
      cashCollected + transferCollected + cardCollected,
    );

    return {
      data: {
        from: localYmd(fromDate),
        to: localYmd(toDate),
        occupancy: {
          totalRooms,
          occupiedRooms,
          availableRooms,
          cleaningRooms,
          oooRooms,
          occupancyPct,
          activeReservations: reservedStays.length,
          arrivalsToday,
          departuresToday,
        },
        revenue: {
          cashCollected: round2(cashCollected),
          transferCollected: round2(transferCollected),
          cardCollected: round2(cardCollected),
          refundsTotal: round2(refundsTotal),
          totalCollected,
          foodPostedToRoom,
          extraChargesInRange,
          roomRevenueNetOfFood: round2(
            Math.max(0, totalCollected - foodPostedToRoom),
          ),
          inHouseRoomCharges: round2(inHouseRoomCharges),
          outstandingInHouseBalance: round2(outstandingInHouseBalance),
          reservationDepositsHeld: round2(reservationDepositsHeld),
        },
        drawer: {
          allTimeNetCash: round2(allTimeNetCash),
          confirmedHandoverTotal: round2(confirmedHandoverTotal),
          pendingHandoverTotal: round2(pendingHandoverTotal),
          cashInDrawer,
        },
        byStaff: Array.from(byStaff.values()),
        byBank: Array.from(byBank.values()),
        payments: rangePayments.map((p) => ({
          id: p.id,
          roomStayId: p.roomStayId,
          roomNumber: p.roomStay.hotelRoom.roomNumber,
          guestName: p.roomStay.guestName,
          reservationCode: p.roomStay.reservationCode,
          paymentStage: p.paymentStage,
          method: p.method,
          bankProvider: p.bankProvider,
          referenceNumber: p.referenceNumber,
          receiptImageUrl: p.receiptImageUrl,
          amount: num(p.amount),
          note: p.note,
          collectedByName: p.collectedBy?.employeeDisplayName ?? null,
          businessDate: localYmd(p.businessDate),
          paidAt: p.paidAt,
        })),
        handovers: rangeHandovers.map((h) => ({
          id: h.id,
          businessDate: localYmd(h.businessDate),
          amount: num(h.amount),
          note: h.note,
          status: h.status,
          handedOverByName: h.handedOverBy?.employeeDisplayName ?? null,
          receivedByName: h.receivedBy?.employeeDisplayName ?? null,
          handedOverAt: h.handedOverAt,
          confirmedAt: h.confirmedAt,
        })),
      },
    };
  }

  async listCoverages(userId: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(context, 'read', 'Room', 'Rooms access required.');
    await this.access.requireRoomServiceEnabled(context);
    const rows = await this.prisma.roomFloorCoverage.findMany({
      where: { branchId: context.branchId! },
      include: {
        waiter: { select: { id: true, employeeDisplayName: true } },
      },
      orderBy: [{ floor: 'asc' }],
    });
    return {
      data: rows.map((row) => ({
        id: row.id,
        floor: row.floor,
        waiterMembershipId: row.waiterMembershipId,
        waiterName: row.waiter.employeeDisplayName,
        shiftDefinitionId: row.shiftDefinitionId,
      })),
    };
  }

  async listMyRooms(userId: string) {
    const context = await this.access.requireWaiter(userId);
    await this.access.requireRoomServiceEnabled(context);
    const rooms = await this.prisma.hotelRoom.findMany({
      where: {
        branchId: context.branchId!,
        archivedAt: null,
        status: { not: 'OOO' },
      },
      include: {
        stays: {
          where: { status: 'IN_HOUSE' },
          take: 1,
          orderBy: { checkInAt: 'desc' },
        },
        sessions: {
          where: { status: { not: 'CLOSED' } },
          take: 1,
          orderBy: { openedAt: 'desc' },
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { roomNumber: 'asc' }],
    });

    const floors = [
      ...new Set(
        rooms.map((r) => r.floor).filter((f): f is string => Boolean(f)),
      ),
    ];
    const coverages =
      floors.length > 0
        ? await this.prisma.roomFloorCoverage.findMany({
            where: {
              branchId: context.branchId!,
              floor: { in: floors },
              waiterMembershipId: context.staffMembershipId!,
            },
          })
        : [];
    const coveredFloors = new Set(coverages.map((c) => c.floor));

    const data = rooms
      .filter((room) => {
        if (room.defaultWaiterMembershipId === context.staffMembershipId) {
          return true;
        }
        if (room.floor && coveredFloors.has(room.floor)) return true;
        if (
          room.sessions.some(
            (s) => s.primaryWaiterMembershipId === context.staffMembershipId,
          )
        ) {
          return true;
        }
        return false;
      })
      .map((room) => {
        const stay = room.stays[0] ?? null;
        const session = room.sessions[0] ?? null;
        const assignedByDefaultOrFloor =
          room.defaultWaiterMembershipId === context.staffMembershipId ||
          Boolean(room.floor && coveredFloors.has(room.floor));
        return {
          hotelRoomId: room.id,
          roomNumber: room.roomNumber,
          roomType: room.roomType,
          floor: room.floor,
          status: room.status,
          stayId: stay?.id ?? null,
          guestName: stay?.guestName ?? null,
          mealPlan: stay?.mealPlan ?? null,
          roomSessionId: session?.id ?? null,
          sessionStatus: session?.status ?? null,
          sessionVersion: session?.version ?? null,
          mine: session
            ? session.primaryWaiterMembershipId === context.staffMembershipId
            : assignedByDefaultOrFloor,
        };
      });

    return { data };
  }

  async listEntitlements(userId: string, stayId: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    const stay = await this.prisma.roomStay.findFirst({
      where: { id: stayId, branchId: context.branchId! },
    });
    if (!stay) throw new NotFoundException('Stay not found.');
    const rows = await this.prisma.stayMealEntitlement.findMany({
      where: { roomStayId: stay.id },
      orderBy: { businessDate: 'asc' },
    });
    return {
      data: rows.map((row) => ({
        id: row.id,
        mealType: row.mealType,
        businessDate: localYmd(row.businessDate),
        qtyAllowed: row.qtyAllowed,
        qtyUsed: row.qtyUsed,
        qtyRemaining: Math.max(0, row.qtyAllowed - row.qtyUsed),
      })),
    };
  }
}
