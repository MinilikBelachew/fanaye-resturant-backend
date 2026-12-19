import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { CaslService } from '../casl/casl.service';
import {
  businessDateUtc,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../common/business-date';
import { resolveWaiterFloorAccess } from '../common/waiter-floor-access';
import { PrismaService } from '../database/prisma.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import { IdentityContextService } from '../identity/identity-context.service';
import { normalizeBankKey } from '../payment-banks/payment-banks.constants';
import { PaymentBanksService } from '../payment-banks/payment-banks.service';
import {
  AddFolioChargeDto,
  CancelStayDto,
  CheckInReservationDto,
  CheckInRoomStayDto,
  CheckOutStayDto,
  CreateHotelRoomDto,
  CreateReservationDto,
  CreateRoomCashHandoverDto,
  ForceCloseRoomSessionDto,
  InlineStayPaymentDto,
  OpenRoomSessionDto,
  RecordStayPaymentDto,
  RedeemBreakfastDto,
  UpdateHotelRoomDto,
  UpdateRoomServiceSettingsDto,
  UpdateRoomStayDto,
  UpsertRoomFloorCoverageDto,
  VoidFolioItemDto,
} from './dto/rooms.dto';

/** Full include for single-stay folio / mutations that need rich graphs. */
const STAY_SUMMARY_INCLUDE = {
  hotelRoom: true,
  entitlements: {
    orderBy: { businessDate: 'asc' as const },
  },
  folioCharges: {
    where: { voidedAt: null },
    orderBy: { createdAt: 'asc' as const },
  },
  payments: {
    where: { voidedAt: null },
    orderBy: { paidAt: 'asc' as const },
  },
  sessions: {
    where: { status: { not: 'CLOSED' } },
    take: 1,
    orderBy: { openedAt: 'desc' as const },
    select: { id: true, status: true, version: true },
  },
} satisfies Prisma.RoomStayInclude;

/**
 * Slim include for Front Desk lists + KPI summary.
 * Enough for computeFolioTotals / toStayDto without shipping full charge rows.
 */
const STAY_LIST_INCLUDE = {
  hotelRoom: {
    select: {
      roomNumber: true,
      roomType: true,
      floor: true,
      wing: true,
      status: true,
    },
  },
  entitlements: {
    orderBy: { businessDate: 'asc' as const },
    select: {
      id: true,
      mealType: true,
      businessDate: true,
      qtyAllowed: true,
      qtyUsed: true,
    },
  },
  folioCharges: {
    where: { voidedAt: null },
    select: { chargeType: true, totalAmount: true },
  },
  payments: {
    where: { voidedAt: null },
    select: { paymentStage: true, amount: true },
  },
  sessions: {
    where: { status: { not: 'CLOSED' } },
    take: 1,
    orderBy: { openedAt: 'desc' as const },
    select: { id: true, status: true, version: true },
  },
} satisfies Prisma.RoomStayInclude;

@Injectable()
export class RoomsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly paymentBanks: PaymentBanksService,
  ) {}

  async getSettings(userId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(context, 'read', 'Room', 'Rooms access required.');
    await this.assertRoomServiceOrAdmin(context);
    const settings = await this.ensureSettings(context.tenantId!);
    return {
      data: {
        roomServiceEnabled: settings.roomServiceEnabled,
        breakfastEntitlementEnabled: settings.breakfastEntitlementEnabled,
        breakfastValidFromLocal: settings.breakfastValidFromLocal,
        breakfastValidToLocal: settings.breakfastValidToLocal,
        breakfastMenuItemId: settings.breakfastMenuItemId,
      },
    };
  }

  async updateSettings(userId: string, dto: UpdateRoomServiceSettingsDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Room management permission required.',
    );
    await this.ensureSettings(context.tenantId!);
    const updated = await this.prisma.tenantSettings.update({
      where: { tenantId: context.tenantId! },
      data: {
        ...(dto.roomServiceEnabled !== undefined
          ? { roomServiceEnabled: dto.roomServiceEnabled }
          : {}),
        ...(dto.breakfastEntitlementEnabled !== undefined
          ? { breakfastEntitlementEnabled: dto.breakfastEntitlementEnabled }
          : {}),
        ...(dto.breakfastValidFromLocal !== undefined
          ? { breakfastValidFromLocal: dto.breakfastValidFromLocal }
          : {}),
        ...(dto.breakfastValidToLocal !== undefined
          ? { breakfastValidToLocal: dto.breakfastValidToLocal }
          : {}),
        ...(dto.breakfastMenuItemId !== undefined
          ? { breakfastMenuItemId: dto.breakfastMenuItemId }
          : {}),
        updatedByMembershipId: context.staffMembershipId ?? null,
        settingsVersion: { increment: 1 },
      },
    });
    return {
      data: {
        roomServiceEnabled: updated.roomServiceEnabled,
        breakfastEntitlementEnabled: updated.breakfastEntitlementEnabled,
        breakfastValidFromLocal: updated.breakfastValidFromLocal,
        breakfastValidToLocal: updated.breakfastValidToLocal,
        breakfastMenuItemId: updated.breakfastMenuItemId,
      },
    };
  }

  async listBranchWaiters(userId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(context, 'manage', 'Room', 'Room access required.');
    const rows = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: { branchId: context.branchId!, status: 'ACTIVE' },
        },
        roleAssignments: {
          some: {
            status: 'ACTIVE',
            role: { code: 'WAITER' },
          },
        },
      },
      select: {
        id: true,
        employeeDisplayName: true,
        user: { select: { displayName: true } },
      },
      orderBy: { employeeDisplayName: 'asc' },
    });
    return {
      data: rows.map((row) => ({
        id: row.id,
        displayName:
          row.employeeDisplayName || row.user?.displayName || 'Waiter',
      })),
    };
  }

  async listRooms(userId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(context, 'read', 'Room', 'Rooms access required.');
    await this.requireRoomServiceEnabled(context);
    const rows = await this.prisma.hotelRoom.findMany({
      where: { branchId: context.branchId!, archivedAt: null },
      include: {
        defaultWaiter: { select: { id: true, employeeDisplayName: true } },
        stays: {
          where: { status: { in: ['IN_HOUSE', 'RESERVED'] } },
          orderBy: { checkInAt: 'asc' },
          select: {
            id: true,
            status: true,
            guestName: true,
            mealPlan: true,
            checkInAt: true,
            plannedCheckInAt: true,
            plannedCheckOutAt: true,
            reservationCode: true,
          },
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { roomNumber: 'asc' }],
    });
    return {
      data: rows.map((row) => this.toRoomDto(row)),
    };
  }

  async createRoom(userId: string, dto: CreateHotelRoomDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can create rooms.',
    );
    await this.requireRoomServiceEnabled(context);
    const roomNumber = dto.roomNumber.trim();
    const roomType = (dto.roomType?.trim() || 'STANDARD').toUpperCase();
    try {
      const created = await this.prisma.hotelRoom.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          roomNumber,
          roomType,
          floor: dto.floor?.trim() || null,
          wing: dto.wing?.trim() || null,
          pricePerNight: round2(dto.pricePerNight ?? 0),
          dayUseRate: round2(dto.dayUseRate ?? 0),
          hourlyRate: round2(dto.hourlyRate ?? 0),
          breakfastRatePerNight: round2(dto.breakfastRatePerNight ?? 0),
          maxGuests: dto.maxGuests ?? 2,
          notes: dto.notes?.trim() || null,
          defaultWaiterMembershipId: dto.defaultWaiterMembershipId ?? null,
          sortOrder: dto.sortOrder ?? 0,
          status: 'AVAILABLE',
        },
        include: {
          defaultWaiter: { select: { id: true, employeeDisplayName: true } },
          stays: {
            where: { status: { in: ['IN_HOUSE', 'RESERVED'] } },
            orderBy: { checkInAt: 'asc' },
            select: {
              id: true,
              status: true,
              guestName: true,
              mealPlan: true,
              checkInAt: true,
              plannedCheckInAt: true,
              plannedCheckOutAt: true,
              reservationCode: true,
            },
          },
        },
      });
      return { data: this.toRoomDto(created) };
    } catch {
      throw new ConflictException({
        status: 409,
        errors: { roomNumber: 'duplicate' },
      });
    }
  }

  async updateRoom(userId: string, roomId: string, dto: UpdateHotelRoomDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can update rooms.',
    );
    await this.requireRoomServiceEnabled(context);
    const existing = await this.prisma.hotelRoom.findFirst({
      where: { id: roomId, branchId: context.branchId!, archivedAt: null },
    });
    if (!existing) throw new NotFoundException('Room not found.');
    try {
      const updated = await this.prisma.hotelRoom.update({
        where: { id: existing.id },
        data: {
          ...(dto.roomNumber !== undefined
            ? { roomNumber: dto.roomNumber.trim() }
            : {}),
          ...(dto.roomType !== undefined
            ? { roomType: (dto.roomType.trim() || 'STANDARD').toUpperCase() }
            : {}),
          ...(dto.floor !== undefined
            ? { floor: dto.floor?.trim() || null }
            : {}),
          ...(dto.wing !== undefined ? { wing: dto.wing?.trim() || null } : {}),
          ...(dto.pricePerNight !== undefined
            ? { pricePerNight: round2(dto.pricePerNight) }
            : {}),
          ...(dto.dayUseRate !== undefined
            ? { dayUseRate: round2(dto.dayUseRate) }
            : {}),
          ...(dto.hourlyRate !== undefined
            ? { hourlyRate: round2(dto.hourlyRate) }
            : {}),
          ...(dto.breakfastRatePerNight !== undefined
            ? { breakfastRatePerNight: round2(dto.breakfastRatePerNight) }
            : {}),
          ...(dto.maxGuests !== undefined ? { maxGuests: dto.maxGuests } : {}),
          ...(dto.notes !== undefined
            ? { notes: dto.notes?.trim() || null }
            : {}),
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(dto.defaultWaiterMembershipId !== undefined
            ? { defaultWaiterMembershipId: dto.defaultWaiterMembershipId }
            : {}),
          ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        },
        include: {
          defaultWaiter: { select: { id: true, employeeDisplayName: true } },
          stays: {
            where: { status: { in: ['IN_HOUSE', 'RESERVED'] } },
            orderBy: { checkInAt: 'asc' },
            select: {
              id: true,
              status: true,
              guestName: true,
              mealPlan: true,
              checkInAt: true,
              plannedCheckInAt: true,
              plannedCheckOutAt: true,
              reservationCode: true,
            },
          },
        },
      });
      return { data: this.toRoomDto(updated) };
    } catch {
      throw new ConflictException({
        status: 409,
        errors: { roomNumber: 'duplicate' },
      });
    }
  }

  async markRoomClean(userId: string, roomId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);
    const existing = await this.prisma.hotelRoom.findFirst({
      where: { id: roomId, branchId: context.branchId!, archivedAt: null },
      include: {
        stays: { where: { status: 'IN_HOUSE' }, take: 1 },
      },
    });
    if (!existing) throw new NotFoundException('Room not found.');
    if (existing.stays.length > 0) {
      throw new ConflictException(
        'Cannot mark occupied room available while guest is in house.',
      );
    }
    const updated = await this.prisma.hotelRoom.update({
      where: { id: existing.id },
      data: { status: 'AVAILABLE' },
      include: {
        defaultWaiter: { select: { id: true, employeeDisplayName: true } },
        stays: {
          where: { status: { in: ['IN_HOUSE', 'RESERVED'] } },
          orderBy: { checkInAt: 'asc' },
          select: {
            id: true,
            status: true,
            guestName: true,
            mealPlan: true,
            checkInAt: true,
            plannedCheckInAt: true,
            plannedCheckOutAt: true,
            reservationCode: true,
          },
        },
      },
    });
    return { data: this.toRoomDto(updated) };
  }

  async archiveRoom(userId: string, roomId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can archive rooms.',
    );
    const existing = await this.prisma.hotelRoom.findFirst({
      where: { id: roomId, branchId: context.branchId!, archivedAt: null },
      include: {
        stays: { where: { status: { in: ['IN_HOUSE', 'RESERVED'] } }, take: 1 },
      },
    });
    if (!existing) throw new NotFoundException('Room not found.');
    if (existing.stays.length > 0) {
      const msg =
        existing.stays[0].status === 'IN_HOUSE'
          ? 'Check out the guest before archiving.'
          : 'Cancel or move active reservations before archiving.';
      throw new UnprocessableEntityException(msg);
    }
    await this.prisma.hotelRoom.update({
      where: { id: existing.id },
      data: { archivedAt: new Date(), status: 'OOO' },
    });
    return { success: true, message: 'Room archived.' };
  }

  async listInHouseStays(userId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);
    const rows = await this.prisma.roomStay.findMany({
      where: { branchId: context.branchId!, status: 'IN_HOUSE' },
      include: STAY_LIST_INCLUDE,
      orderBy: { checkInAt: 'desc' },
      take: 200,
    });
    return {
      data: rows.map((row) => this.toStayDto(row)),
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
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);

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
      data: rows.map((row) => this.toStayDto(row)),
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
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);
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
        ...this.toRoomDto(room),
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

  async createReservation(userId: string, dto: CreateReservationDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);
    if (!context.staffMembershipId) {
      throw new ForbiddenException('No staff membership.');
    }

    const settings = await this.ensureSettings(context.tenantId!);
    const room = await this.prisma.hotelRoom.findFirst({
      where: {
        id: dto.hotelRoomId,
        branchId: context.branchId!,
        archivedAt: null,
      },
    });
    if (!room) throw new NotFoundException('Room not found.');
    if (room.status === 'OOO') {
      throw new UnprocessableEntityException('Room is out of order.');
    }

    const plannedCheckInAt = parseCheckIn(dto.plannedCheckInAt);
    const plannedCheckOutAt = parseCheckout(dto.plannedCheckOutAt);
    if (plannedCheckOutAt <= plannedCheckInAt) {
      throw new UnprocessableEntityException(
        'Check-out must be after check-in.',
      );
    }

    await this.assertNoDateConflict(
      this.prisma,
      room.id,
      plannedCheckInAt,
      plannedCheckOutAt,
    );

    const stayMode = dto.stayMode === 'DAY_USE' ? 'DAY_USE' : 'OVERNIGHT';
    const mealPlan =
      dto.mealPlan === 'BREAKFAST' && settings.breakfastEntitlementEnabled
        ? 'BREAKFAST'
        : 'NONE';
    const isDayUse = stayMode === 'DAY_USE';
    const nights = isDayUse
      ? 0
      : computeNights(plannedCheckInAt, plannedCheckOutAt);
    const hours = isDayUse
      ? computeHours(plannedCheckInAt, plannedCheckOutAt)
      : 0;
    const hourlyBilling =
      isDayUse &&
      (dto.hourlyBilling !== undefined
        ? dto.hourlyBilling
        : num(room.hourlyRate) > 0);
    const defaultDayRate = hourlyBilling
      ? num(room.hourlyRate)
      : num(room.dayUseRate) > 0
        ? num(room.dayUseRate)
        : num(room.pricePerNight);
    const ratePerNightSnapshot = round2(
      dto.ratePerNight !== undefined
        ? dto.ratePerNight
        : isDayUse
          ? defaultDayRate
          : num(room.pricePerNight),
    );
    const breakfastRateSnapshot = round2(
      dto.breakfastRatePerNight !== undefined
        ? dto.breakfastRatePerNight
        : num(room.breakfastRatePerNight),
    );
    const discountAmount = round2(dto.discountAmount ?? 0);
    const reservationCode = generateReservationCode();

    const stay = await this.prisma.$transaction(async (tx) => {
      const created = await tx.roomStay.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          hotelRoomId: room.id,
          guestName: dto.guestName.trim(),
          guestPhone: dto.guestPhone?.trim() || null,
          adults: dto.adults ?? 1,
          kids: dto.kids ?? 0,
          stayMode,
          mealPlan,
          status: 'RESERVED',
          reservationCode,
          plannedCheckInAt,
          checkInAt: plannedCheckInAt,
          plannedCheckOutAt,
          ratePerNightSnapshot,
          breakfastRateSnapshot,
          nights,
          hours,
          hourlyBilling,
          discountAmount,
          notes: dto.notes?.trim() || null,
          guestIdImageUrl: dto.guestIdImageUrl?.trim() || null,
          checkedInByMembershipId: context.staffMembershipId!,
        },
      });

      if (dto.depositPayment && dto.depositPayment.amount > 0) {
        await this.insertPaymentTx(
          tx,
          context,
          created.id,
          dto.depositPayment,
          'DEPOSIT',
        );
      }

      return tx.roomStay.findUniqueOrThrow({
        where: { id: created.id },
        include: STAY_SUMMARY_INCLUDE,
      });
    });

    return { data: this.toStayDto(stay) };
  }

  async checkIn(userId: string, dto: CheckInRoomStayDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);
    if (!context.staffMembershipId) {
      throw new ForbiddenException('No staff membership.');
    }
    const settings = await this.ensureSettings(context.tenantId!);
    const room = await this.prisma.hotelRoom.findFirst({
      where: {
        id: dto.hotelRoomId,
        branchId: context.branchId!,
        archivedAt: null,
      },
    });
    if (!room) throw new NotFoundException('Room not found.');
    if (room.status === 'OOO') {
      throw new UnprocessableEntityException('Room is out of order.');
    }
    if (room.status === 'CLEANING') {
      throw new UnprocessableEntityException(
        'Room is currently marked for cleaning. Mark it clean before check-in.',
      );
    }
    const openStay = await this.prisma.roomStay.findFirst({
      where: { hotelRoomId: room.id, status: 'IN_HOUSE' },
    });
    if (openStay) {
      throw new ConflictException('Room already has an in-house guest.');
    }

    const stayMode = dto.stayMode === 'DAY_USE' ? 'DAY_USE' : 'OVERNIGHT';
    const isDayUse = stayMode === 'DAY_USE';
    const mealPlan =
      dto.mealPlan === 'BREAKFAST' && settings.breakfastEntitlementEnabled
        ? 'BREAKFAST'
        : 'NONE';
    const checkInAt =
      isDayUse && dto.plannedCheckInAt
        ? parseCheckIn(dto.plannedCheckInAt)
        : new Date();
    const plannedCheckOutAt = parseCheckout(dto.plannedCheckOutAt);
    if (plannedCheckOutAt <= checkInAt) {
      throw new UnprocessableEntityException(
        'Checkout must be after check-in.',
      );
    }

    await this.assertNoDateConflict(
      this.prisma,
      room.id,
      checkInAt,
      plannedCheckOutAt,
    );

    const adults = dto.adults ?? 1;
    const kids = dto.kids ?? 0;
    const nights = isDayUse ? 0 : computeNights(checkInAt, plannedCheckOutAt);
    const hours = isDayUse ? computeHours(checkInAt, plannedCheckOutAt) : 0;
    const hourlyBilling =
      isDayUse &&
      (dto.hourlyBilling !== undefined
        ? dto.hourlyBilling
        : num(room.hourlyRate) > 0);
    const defaultDayRate = hourlyBilling
      ? num(room.hourlyRate)
      : num(room.dayUseRate) > 0
        ? num(room.dayUseRate)
        : num(room.pricePerNight);
    const ratePerNightSnapshot = round2(
      dto.ratePerNight !== undefined
        ? dto.ratePerNight
        : isDayUse
          ? defaultDayRate
          : num(room.pricePerNight),
    );
    const breakfastRateSnapshot = round2(
      dto.breakfastRatePerNight !== undefined
        ? dto.breakfastRatePerNight
        : num(room.breakfastRatePerNight),
    );
    const discountAmount = round2(dto.discountAmount ?? 0);
    const reservationCode = generateReservationCode();

    const stay = await this.prisma.$transaction(async (tx) => {
      const created = await tx.roomStay.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          hotelRoomId: room.id,
          guestName: dto.guestName.trim(),
          guestPhone: dto.guestPhone?.trim() || null,
          adults,
          kids,
          stayMode,
          mealPlan,
          status: 'IN_HOUSE',
          reservationCode,
          plannedCheckInAt: checkInAt,
          checkInAt,
          plannedCheckOutAt,
          ratePerNightSnapshot,
          breakfastRateSnapshot,
          nights,
          hours,
          hourlyBilling,
          discountAmount,
          notes: dto.notes?.trim() || null,
          guestIdImageUrl: dto.guestIdImageUrl?.trim() || null,
          checkedInByMembershipId: context.staffMembershipId!,
        },
      });
      await tx.hotelRoom.update({
        where: { id: room.id },
        data: { status: 'OCCUPIED' },
      });
      if (mealPlan === 'BREAKFAST') {
        await this.syncBreakfastEntitlementsTx(
          tx,
          context.tenantId!,
          context.branchId!,
          created.id,
          checkInAt,
          plannedCheckOutAt,
          adults,
        );
      }
      if (dto.initialPayment && dto.initialPayment.amount > 0) {
        await this.insertPaymentTx(
          tx,
          context,
          created.id,
          dto.initialPayment,
          'CHECK_IN',
        );
      }
      return tx.roomStay.findUniqueOrThrow({
        where: { id: created.id },
        include: STAY_SUMMARY_INCLUDE,
      });
    });

    return { data: this.toStayDto(stay) };
  }

  async checkInReservation(
    userId: string,
    stayId: string,
    dto?: CheckInReservationDto,
  ) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);
    if (!context.staffMembershipId) {
      throw new ForbiddenException('No staff membership.');
    }

    const stay = await this.prisma.roomStay.findFirst({
      where: { id: stayId, branchId: context.branchId!, status: 'RESERVED' },
      include: { hotelRoom: true },
    });
    if (!stay) {
      throw new NotFoundException('Active reservation not found.');
    }
    if (stay.hotelRoom.status === 'OOO') {
      throw new UnprocessableEntityException('Room is out of order.');
    }
    if (stay.hotelRoom.status === 'CLEANING') {
      throw new UnprocessableEntityException(
        `Room ${stay.hotelRoom.roomNumber} needs cleaning first. Mark it clean before check-in.`,
      );
    }
    const occupied = await this.prisma.roomStay.findFirst({
      where: {
        hotelRoomId: stay.hotelRoomId,
        status: 'IN_HOUSE',
        id: { not: stay.id },
      },
    });
    if (occupied) {
      throw new ConflictException(
        `Room ${stay.hotelRoom.roomNumber} still has ${occupied.guestName} checked in.`,
      );
    }

    const now = new Date();
    const plannedCheckOutAt = dto?.plannedCheckOutAt
      ? parseCheckout(dto.plannedCheckOutAt)
      : stay.plannedCheckOutAt;
    if (plannedCheckOutAt <= now) {
      throw new UnprocessableEntityException(
        'Checkout must be after current time. Update checkout date first.',
      );
    }

    await this.assertNoDateConflict(
      this.prisma,
      stay.hotelRoomId,
      now,
      plannedCheckOutAt,
      stay.id,
    );

    const isDayUse = stay.stayMode === 'DAY_USE';
    const nights = isDayUse ? 0 : computeNights(now, plannedCheckOutAt);
    const hours = isDayUse
      ? dto?.plannedCheckOutAt
        ? computeHours(now, plannedCheckOutAt)
        : stay.hours || computeHours(stay.plannedCheckInAt ?? stay.checkInAt, plannedCheckOutAt)
      : 0;
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.roomStay.update({
        where: { id: stay.id },
        data: {
          status: 'IN_HOUSE',
          checkInAt: now,
          plannedCheckOutAt,
          nights,
          hours,
          ...(dto?.guestIdImageUrl !== undefined
            ? { guestIdImageUrl: dto.guestIdImageUrl.trim() || null }
            : {}),
          ...(dto?.notes !== undefined
            ? { notes: dto.notes.trim() || null }
            : {}),
          checkedInByMembershipId: context.staffMembershipId!,
        },
      });
      await tx.hotelRoom.update({
        where: { id: stay.hotelRoomId },
        data: { status: 'OCCUPIED' },
      });
      if (stay.mealPlan === 'BREAKFAST') {
        await this.syncBreakfastEntitlementsTx(
          tx,
          context.tenantId!,
          context.branchId!,
          stay.id,
          now,
          plannedCheckOutAt,
          stay.adults,
        );
      }
      if (dto?.initialPayment && dto.initialPayment.amount > 0) {
        await this.insertPaymentTx(
          tx,
          context,
          stay.id,
          dto.initialPayment,
          'CHECK_IN',
        );
      }
      return tx.roomStay.findUniqueOrThrow({
        where: { id: stay.id },
        include: STAY_SUMMARY_INCLUDE,
      });
    });

    return { data: this.toStayDto(updated) };
  }

  async updateStay(userId: string, stayId: string, dto: UpdateRoomStayDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);

    const stay = await this.prisma.roomStay.findFirst({
      where: {
        id: stayId,
        branchId: context.branchId!,
        status: { in: ['RESERVED', 'IN_HOUSE'] },
      },
      include: { hotelRoom: true },
    });
    if (!stay) {
      throw new NotFoundException('Active stay or reservation not found.');
    }

    const settings = await this.ensureSettings(context.tenantId!);
    const targetRoomId = dto.hotelRoomId ?? stay.hotelRoomId;
    const roomChanged = targetRoomId !== stay.hotelRoomId;
    let targetRoom = stay.hotelRoom;
    if (roomChanged) {
      const nextRoom = await this.prisma.hotelRoom.findFirst({
        where: {
          id: targetRoomId,
          branchId: context.branchId!,
          archivedAt: null,
        },
      });
      if (!nextRoom) throw new NotFoundException('Target room not found.');
      if (nextRoom.status === 'OOO') {
        throw new UnprocessableEntityException('Target room is out of order.');
      }
      if (stay.status === 'IN_HOUSE' && nextRoom.status === 'OCCUPIED') {
        throw new ConflictException('Target room is currently occupied.');
      }
      targetRoom = nextRoom;
    }

    const nextStart =
      stay.status === 'RESERVED' && dto.plannedCheckInAt
        ? parseCheckIn(dto.plannedCheckInAt)
        : (stay.plannedCheckInAt ?? stay.checkInAt);
    const nextEnd = dto.plannedCheckOutAt
      ? parseCheckout(dto.plannedCheckOutAt)
      : stay.plannedCheckOutAt;
    if (nextEnd <= nextStart) {
      throw new UnprocessableEntityException(
        'Checkout must be after check-in.',
      );
    }

    await this.assertNoDateConflict(
      this.prisma,
      targetRoom.id,
      stay.status === 'IN_HOUSE' ? stay.checkInAt : nextStart,
      nextEnd,
      stay.id,
    );

    const nextAdults = dto.adults ?? stay.adults;
    const nextMealPlan =
      dto.mealPlan !== undefined
        ? dto.mealPlan === 'BREAKFAST' && settings.breakfastEntitlementEnabled
          ? 'BREAKFAST'
          : 'NONE'
        : stay.mealPlan;
    const nextStayMode = dto.stayMode ?? stay.stayMode ?? 'OVERNIGHT';
    const isDayUse = nextStayMode === 'DAY_USE';
    const effectiveStart =
      stay.status === 'IN_HOUSE' ? stay.checkInAt : nextStart;
    const nights = isDayUse ? 0 : computeNights(effectiveStart, nextEnd);
    const hours = isDayUse ? computeHours(effectiveStart, nextEnd) : 0;
    const hourlyBilling =
      dto.hourlyBilling !== undefined
        ? dto.hourlyBilling
        : isDayUse
          ? stay.hourlyBilling
          : false;

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.roomStay.update({
        where: { id: stay.id },
        data: {
          hotelRoomId: targetRoom.id,
          ...(dto.guestName !== undefined
            ? { guestName: dto.guestName.trim() }
            : {}),
          ...(dto.guestPhone !== undefined
            ? { guestPhone: dto.guestPhone?.trim() || null }
            : {}),
          adults: nextAdults,
          ...(dto.kids !== undefined ? { kids: dto.kids } : {}),
          stayMode: nextStayMode,
          mealPlan: nextMealPlan,
          ...(stay.status === 'RESERVED'
            ? { plannedCheckInAt: nextStart, checkInAt: nextStart }
            : {}),
          plannedCheckOutAt: nextEnd,
          nights,
          hours,
          hourlyBilling,
          ...(dto.ratePerNight !== undefined
            ? { ratePerNightSnapshot: round2(dto.ratePerNight) }
            : {}),
          ...(dto.breakfastRatePerNight !== undefined
            ? { breakfastRateSnapshot: round2(dto.breakfastRatePerNight) }
            : {}),
          ...(dto.discountAmount !== undefined
            ? { discountAmount: round2(dto.discountAmount) }
            : {}),
          ...(dto.guestIdImageUrl !== undefined
            ? { guestIdImageUrl: dto.guestIdImageUrl?.trim() || null }
            : {}),
          ...(dto.notes !== undefined
            ? { notes: dto.notes?.trim() || null }
            : {}),
        },
      });

      if (roomChanged && stay.status === 'IN_HOUSE') {
        await tx.hotelRoom.update({
          where: { id: stay.hotelRoomId },
          data: { status: 'CLEANING' },
        });
        await tx.hotelRoom.update({
          where: { id: targetRoom.id },
          data: { status: 'OCCUPIED' },
        });
        await tx.roomSession.updateMany({
          where: { roomStayId: stay.id, status: { not: 'CLOSED' } },
          data: { hotelRoomId: targetRoom.id },
        });
      }

      if (stay.status === 'IN_HOUSE' && nextMealPlan === 'BREAKFAST') {
        await this.syncBreakfastEntitlementsTx(
          tx,
          context.tenantId!,
          context.branchId!,
          stay.id,
          stay.checkInAt,
          nextEnd,
          nextAdults,
        );
      }

      return tx.roomStay.findUniqueOrThrow({
        where: { id: stay.id },
        include: STAY_SUMMARY_INCLUDE,
      });
    });

    return { data: this.toStayDto(updated) };
  }

  async cancelStay(userId: string, stayId: string, dto?: CancelStayDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);

    const stay = await this.prisma.roomStay.findFirst({
      where: { id: stayId, branchId: context.branchId!, status: 'RESERVED' },
    });
    if (!stay) {
      throw new NotFoundException(
        'Only upcoming reservations can be cancelled or marked no-show.',
      );
    }

    const nextStatus = dto?.status === 'NO_SHOW' ? 'NO_SHOW' : 'CANCELLED';
    const updated = await this.prisma.roomStay.update({
      where: { id: stay.id },
      data: {
        status: nextStatus,
        cancelledAt: new Date(),
        cancelReason: dto?.reason?.trim() || null,
      },
      include: STAY_SUMMARY_INCLUDE,
    });
    return { data: this.toStayDto(updated) };
  }

  async checkOut(userId: string, stayId: string, dto?: CheckOutStayDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);
    const stay = await this.prisma.roomStay.findFirst({
      where: { id: stayId, branchId: context.branchId!, status: 'IN_HOUSE' },
      include: STAY_SUMMARY_INCLUDE,
    });
    if (!stay) throw new NotFoundException('In-house stay not found.');

    const openSession = await this.prisma.roomSession.findFirst({
      where: {
        roomStayId: stay.id,
        status: { not: 'CLOSED' },
      },
    });
    if (openSession) {
      throw new UnprocessableEntityException(
        'Close or post the open room service session before checkout.',
      );
    }

    const preTotals = computeFolioTotals(stay);
    const finalPayAmount =
      dto?.finalPayment && dto.finalPayment.amount > 0
        ? round2(dto.finalPayment.amount)
        : 0;
    const projectedBalance = round2(preTotals.balanceRemaining - finalPayAmount);

    if (projectedBalance > 0.009) {
      const canOverride =
        context.roleCode === 'OWNER_ADMIN' || context.roleCode === 'MANAGER';
      if (!(dto?.allowUnpaidOverride && canOverride)) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'ROOM_BALANCE_DUE',
          message: `Guest still owes ETB ${projectedBalance.toFixed(2)}. Collect payment before checkout${canOverride ? ' or enable manager unpaid override.' : '.'}`,
          balanceRemaining: projectedBalance,
        });
      }
    }

    const nextRoomStatus = dto?.markCleanImmediately ? 'AVAILABLE' : 'CLEANING';

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto?.finalPayment && dto.finalPayment.amount > 0) {
        await this.insertPaymentTx(
          tx,
          context,
          stay.id,
          dto.finalPayment,
          'CHECK_OUT',
        );
      }

      const overrideNote =
        projectedBalance > 0.009 && dto?.allowUnpaidOverride
          ? [
              stay.notes,
              `[Unpaid checkout override ETB ${projectedBalance.toFixed(2)}: ${dto.overrideReason?.trim() || 'Manager approved'}]`,
            ]
              .filter(Boolean)
              .join(' ')
              .slice(0, 400)
          : stay.notes;

      const row = await tx.roomStay.update({
        where: { id: stay.id },
        data: {
          status: 'CHECKED_OUT',
          checkedOutAt: new Date(),
          checkedOutByMembershipId: context.staffMembershipId ?? null,
          notes: overrideNote,
        },
        include: STAY_SUMMARY_INCLUDE,
      });

      await tx.hotelRoom.update({
        where: { id: stay.hotelRoomId },
        data: { status: nextRoomStatus },
      });

      return row;
    });

    return { data: this.toStayDto(updated) };
  }

  async getStayFolio(userId: string, stayId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);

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
        stay: this.toStayDto({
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

  async addFolioCharge(
    userId: string,
    stayId: string,
    dto: AddFolioChargeDto,
  ) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);

    const stay = await this.prisma.roomStay.findFirst({
      where: {
        id: stayId,
        branchId: context.branchId!,
        status: { in: ['RESERVED', 'IN_HOUSE'] },
      },
    });
    if (!stay) {
      throw new NotFoundException(
        'Charges can only be added to active reservations or in-house stays.',
      );
    }

    const quantity = round2(dto.quantity ?? 1);
    const unitAmount = round2(dto.unitAmount);
    const chargeType = dto.chargeType ?? 'EXTRA';
    const rawTotal = round2(quantity * unitAmount);
    const totalAmount =
      chargeType === 'DISCOUNT' ? -Math.abs(rawTotal) : Math.abs(rawTotal);

    await this.prisma.roomFolioCharge.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        roomStayId: stay.id,
        chargeType,
        description: dto.description.trim(),
        quantity,
        unitAmount,
        totalAmount,
        businessDate: businessDateUtc(),
        createdByMembershipId: context.staffMembershipId ?? null,
      },
    });

    return this.getStayFolio(userId, stay.id);
  }

  async voidFolioCharge(
    userId: string,
    stayId: string,
    chargeId: string,
    dto: VoidFolioItemDto,
  ) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );

    const charge = await this.prisma.roomFolioCharge.findFirst({
      where: {
        id: chargeId,
        roomStayId: stayId,
        branchId: context.branchId!,
        voidedAt: null,
      },
    });
    if (!charge) throw new NotFoundException('Active folio charge not found.');
    if (
      charge.chargeType === 'ROOM_SERVICE' &&
      !['OWNER_ADMIN', 'MANAGER'].includes(context.roleCode ?? '')
    ) {
      throw new ForbiddenException(
        'Only Owner or Branch Manager can void a posted room service food charge.',
      );
    }

    await this.prisma.roomFolioCharge.update({
      where: { id: charge.id },
      data: {
        voidedAt: new Date(),
        voidReason: dto.reason.trim(),
      },
    });

    return this.getStayFolio(userId, stayId);
  }

  async recordStayPayment(
    userId: string,
    stayId: string,
    dto: RecordStayPaymentDto,
  ) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);

    const stay = await this.prisma.roomStay.findFirst({
      where: { id: stayId, branchId: context.branchId! },
    });
    if (!stay) throw new NotFoundException('Stay not found.');
    if (
      (stay.status === 'CANCELLED' || stay.status === 'NO_SHOW') &&
      dto.paymentStage !== 'REFUND'
    ) {
      throw new UnprocessableEntityException(
        'Only refunds can be recorded on cancelled or no-show stays.',
      );
    }

    const defaultStage =
      stay.status === 'RESERVED'
        ? 'DEPOSIT'
        : stay.status === 'CHECKED_OUT'
          ? 'CHECK_OUT'
          : 'PARTIAL';

    await this.insertPaymentTx(
      this.prisma,
      context,
      stay.id,
      dto,
      dto.paymentStage ?? defaultStage,
    );

    return this.getStayFolio(userId, stay.id);
  }

  async voidStayPayment(
    userId: string,
    stayId: string,
    paymentId: string,
    dto: VoidFolioItemDto,
  ) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Room management permission required to void a payment.',
    );

    const payment = await this.prisma.roomStayPayment.findFirst({
      where: {
        id: paymentId,
        roomStayId: stayId,
        branchId: context.branchId!,
        voidedAt: null,
      },
    });
    if (!payment) throw new NotFoundException('Active payment not found.');

    await this.prisma.roomStayPayment.update({
      where: { id: payment.id },
      data: {
        voidedAt: new Date(),
        voidReason: dto.reason.trim(),
      },
    });

    return this.getStayFolio(userId, stayId);
  }

  async getSummary(userId: string, fromRaw?: string, toRaw?: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.requireRoomServiceEnabled(context);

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

  async createCashHandover(userId: string, dto: CreateRoomCashHandoverDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    const created = await this.prisma.roomCashHandover.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        businessDate: businessDateUtc(),
        amount: round2(dto.amount),
        note: dto.note?.trim() || null,
        status: 'PENDING',
        handedOverByMembershipId: context.staffMembershipId ?? null,
      },
      include: {
        handedOverBy: { select: { employeeDisplayName: true } },
        receivedBy: { select: { employeeDisplayName: true } },
      },
    });
    return {
      data: {
        id: created.id,
        businessDate: localYmd(created.businessDate),
        amount: num(created.amount),
        note: created.note,
        status: created.status,
        handedOverByName: created.handedOverBy?.employeeDisplayName ?? null,
        receivedByName: created.receivedBy?.employeeDisplayName ?? null,
        handedOverAt: created.handedOverAt,
        confirmedAt: created.confirmedAt,
      },
    };
  }

  async confirmCashHandover(userId: string, handoverId: string) {
    const context = await this.requireBranch(userId);
    if (!['OWNER_ADMIN', 'MANAGER'].includes(context.roleCode ?? '')) {
      throw new ForbiddenException(
        'Only Owner or Branch Manager can confirm reception cash handovers.',
      );
    }
    const existing = await this.prisma.roomCashHandover.findFirst({
      where: { id: handoverId, branchId: context.branchId! },
    });
    if (!existing) throw new NotFoundException('Cash handover not found.');
    if (existing.status === 'CONFIRMED') {
      throw new ConflictException('Cash handover already confirmed.');
    }
    const updated = await this.prisma.roomCashHandover.update({
      where: { id: existing.id },
      data: {
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        receivedByMembershipId: context.staffMembershipId ?? null,
      },
      include: {
        handedOverBy: { select: { employeeDisplayName: true } },
        receivedBy: { select: { employeeDisplayName: true } },
      },
    });
    return {
      data: {
        id: updated.id,
        businessDate: localYmd(updated.businessDate),
        amount: num(updated.amount),
        note: updated.note,
        status: updated.status,
        handedOverByName: updated.handedOverBy?.employeeDisplayName ?? null,
        receivedByName: updated.receivedBy?.employeeDisplayName ?? null,
        handedOverAt: updated.handedOverAt,
        confirmedAt: updated.confirmedAt,
      },
    };
  }

  async listCoverages(userId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(context, 'read', 'Room', 'Rooms access required.');
    await this.requireRoomServiceEnabled(context);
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

  async upsertCoverage(userId: string, dto: UpsertRoomFloorCoverageDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can set coverage.',
    );
    await this.requireRoomServiceEnabled(context);
    const floor = dto.floor.trim();
    const existing = await this.prisma.roomFloorCoverage.findFirst({
      where: {
        branchId: context.branchId!,
        floor,
        waiterMembershipId: dto.waiterMembershipId,
        shiftDefinitionId: dto.shiftDefinitionId ?? null,
      },
    });
    const row = existing
      ? await this.prisma.roomFloorCoverage.update({
          where: { id: existing.id },
          data: {
            waiterMembershipId: dto.waiterMembershipId,
            shiftDefinitionId: dto.shiftDefinitionId ?? null,
          },
          include: {
            waiter: { select: { id: true, employeeDisplayName: true } },
          },
        })
      : await this.prisma.roomFloorCoverage.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            floor,
            waiterMembershipId: dto.waiterMembershipId,
            shiftDefinitionId: dto.shiftDefinitionId ?? null,
          },
          include: {
            waiter: { select: { id: true, employeeDisplayName: true } },
          },
        });
    return {
      data: {
        id: row.id,
        floor: row.floor,
        waiterMembershipId: row.waiterMembershipId,
        waiterName: row.waiter.employeeDisplayName,
        shiftDefinitionId: row.shiftDefinitionId,
      },
    };
  }

  async deleteCoverage(userId: string, coverageId: string) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can remove coverage.',
    );
    const existing = await this.prisma.roomFloorCoverage.findFirst({
      where: { id: coverageId, branchId: context.branchId! },
    });
    if (!existing) throw new NotFoundException('Coverage not found.');
    await this.prisma.roomFloorCoverage.delete({ where: { id: existing.id } });
    return { success: true };
  }

  async listMyRooms(userId: string) {
    const context = await this.requireWaiter(userId);
    await this.requireRoomServiceEnabled(context);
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

  async forceCloseSession(
    userId: string,
    roomSessionId: string,
    dto: ForceCloseRoomSessionDto,
  ) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can force-close room sessions.',
    );
    const session = await this.prisma.roomSession.findFirst({
      where: { id: roomSessionId, branchId: context.branchId! },
      include: {
        hotelRoom: true,
        orderItems: {
          where: {
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
          select: { id: true, state: true },
        },
        bill: true,
      },
    });
    if (!session) throw new NotFoundException('Room session not found.');
    if (session.status === 'CLOSED' || session.closedAt) {
      throw new UnprocessableEntityException('Room session already closed.');
    }
    if (session.version !== dto.expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: session.version,
      });
    }
    const liveItems = session.orderItems.filter((item) =>
      [
        'QUEUED',
        'ACKNOWLEDGED',
        'IN_PREPARATION',
        'READY',
        'SERVED',
      ].includes(item.state),
    );
    if (liveItems.length > 0 && session.status !== 'PAID') {
      throw new ConflictException({
        status: 409,
        code: 'ROOM_FORCE_CLOSE_BLOCKED',
        errors: {
          session:
            'Cancel kitchen tickets or settle/post the bill before force-closing.',
        },
      });
    }
    if (
      ['ACTIVE_ORDER', 'BILL_REQUESTED', 'BILL_READY'].includes(session.status)
    ) {
      throw new ConflictException({
        status: 409,
        code: 'ROOM_FORCE_CLOSE_UNPAID',
        errors: {
          session: 'Settle or void unpaid items before force-closing.',
        },
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const closed = await tx.roomSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
          closedByMembershipId: context.staffMembershipId,
          closeReason: dto.reason.trim(),
          version: { increment: 1 },
        },
        include: { hotelRoom: true, roomStay: true },
      });
      if (session.status === 'PAID' || session.bill?.status === 'PAID') {
        await tx.bill.updateMany({
          where: { roomSessionId: session.id, status: 'PAID' },
          data: {
            status: 'CLOSED',
            closedAt: new Date(),
            closedByMembershipId: context.staffMembershipId,
            version: { increment: 1 },
          },
        });
      }
      return closed;
    });

    return {
      data: {
        roomSessionId: updated.id,
        status: updated.status,
        version: updated.version,
        roomNumber: updated.hotelRoom.roomNumber,
        closeReason: updated.closeReason,
      },
    };
  }

  async openSession(userId: string, dto: OpenRoomSessionDto) {
    const base = await this.requireWaiter(userId);
    await this.requireRoomServiceEnabled(base);
    const { context } = await resolveWaiterFloorAccess(this.prisma, base);
    const stay = await this.prisma.roomStay.findFirst({
      where: {
        id: dto.roomStayId,
        branchId: context.branchId!,
        status: 'IN_HOUSE',
      },
      include: { hotelRoom: true },
    });
    if (!stay) throw new NotFoundException('Stay not found.');
    await this.assertWaiterCanServeRoom(context, stay.hotelRoom);

    const existing = await this.prisma.roomSession.findFirst({
      where: {
        roomStayId: stay.id,
        status: { not: 'CLOSED' },
      },
    });
    if (existing) {
      throw new ConflictException({
        status: 409,
        code: 'ROOM_SESSION_OPEN',
        roomSessionId: existing.id,
      });
    }

    const created = await this.prisma.roomSession.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        hotelRoomId: stay.hotelRoomId,
        roomStayId: stay.id,
        businessDate: businessDateUtc(),
        primaryWaiterMembershipId: context.staffMembershipId!,
        primaryWaiterShiftSessionId: context.shiftSessionId!,
        guestCount: dto.guestCount ?? stay.adults + stay.kids,
        status: 'OPEN',
      },
    });

    return {
      data: {
        roomSessionId: created.id,
        hotelRoomId: created.hotelRoomId,
        roomNumber: stay.hotelRoom.roomNumber,
        roomStayId: created.roomStayId,
        guestName: stay.guestName,
        status: created.status,
        version: created.version,
        openedAt: created.openedAt,
      },
    };
  }

  async listEntitlements(userId: string, stayId: string) {
    const context = await this.requireBranch(userId);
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

  async redeemBreakfast(userId: string, dto: RedeemBreakfastDto) {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Cannot redeem breakfast.',
    );
    await this.requireRoomServiceEnabled(context);
    const settings = await this.ensureSettings(context.tenantId!);
    if (!settings.breakfastEntitlementEnabled) {
      throw new UnprocessableEntityException(
        'Breakfast entitlements are disabled.',
      );
    }
    if (
      !isWithinLocalWindow(
        settings.breakfastValidFromLocal,
        settings.breakfastValidToLocal,
      )
    ) {
      throw new UnprocessableEntityException(
        'Outside breakfast redeem window.',
      );
    }
    const qty = dto.quantity ?? 1;
    const today = businessDateUtc();
    const entitlement = await this.prisma.stayMealEntitlement.findFirst({
      where: {
        roomStayId: dto.roomStayId,
        mealType: 'BREAKFAST',
        businessDate: today,
        roomStay: { branchId: context.branchId!, status: 'IN_HOUSE' },
      },
    });
    if (!entitlement) {
      throw new NotFoundException('No breakfast entitlement for today.');
    }
    if (entitlement.qtyUsed + qty > entitlement.qtyAllowed) {
      throw new UnprocessableEntityException('Not enough breakfast remaining.');
    }
    const updated = await this.prisma.stayMealEntitlement.update({
      where: { id: entitlement.id },
      data: { qtyUsed: { increment: qty } },
    });
    return {
      data: {
        id: updated.id,
        mealType: updated.mealType,
        businessDate: localYmd(updated.businessDate),
        qtyAllowed: updated.qtyAllowed,
        qtyUsed: updated.qtyUsed,
        qtyRemaining: Math.max(0, updated.qtyAllowed - updated.qtyUsed),
      },
    };
  }

  private async insertPaymentTx(
    db: Prisma.TransactionClient | PrismaService,
    context: AuthContextDto,
    roomStayId: string,
    dto: InlineStayPaymentDto,
    stage: string,
  ) {
    const amount = round2(Math.abs(dto.amount));
    if (amount <= 0) {
      throw new UnprocessableEntityException(
        'Payment amount must be greater than zero.',
      );
    }
    let bankProvider: string | null = null;
    if (dto.method === 'TRANSFER') {
      const bank = await this.paymentBanks.assertBankEnabledForBranch(
        context.tenantId!,
        context.branchId!,
        dto.bankProvider,
      );
      bankProvider = bank.key;
    }
    return db.roomStayPayment.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        roomStayId,
        businessDate: businessDateUtc(),
        paymentStage: dto.paymentStage ?? stage,
        method: dto.method,
        bankProvider,
        referenceNumber: dto.referenceNumber?.trim() || null,
        receiptImageUrl: dto.receiptImageUrl?.trim() || null,
        amount,
        note: dto.note?.trim() || null,
        collectedByMembershipId: context.staffMembershipId ?? null,
      },
    });
  }

  private async assertNoDateConflict(
    db: Prisma.TransactionClient | PrismaService,
    hotelRoomId: string,
    startAt: Date,
    endAt: Date,
    excludeStayId?: string,
  ) {
    const active = await db.roomStay.findMany({
      where: {
        hotelRoomId,
        status: { in: ['RESERVED', 'IN_HOUSE'] },
        ...(excludeStayId ? { id: { not: excludeStayId } } : {}),
      },
      select: {
        id: true,
        status: true,
        guestName: true,
        checkInAt: true,
        plannedCheckInAt: true,
        plannedCheckOutAt: true,
      },
    });
    const clash = active.find((s) => {
      const sStart = s.plannedCheckInAt ?? s.checkInAt;
      const sEnd = s.plannedCheckOutAt;
      return startAt < sEnd && endAt > sStart;
    });
    if (clash) {
      const sFrom = localYmd(clash.plannedCheckInAt ?? clash.checkInAt);
      const sTo = localYmd(clash.plannedCheckOutAt);
      throw new ConflictException(
        `Room already ${clash.status === 'IN_HOUSE' ? 'occupied' : 'reserved'} by ${clash.guestName} (${sFrom} → ${sTo}).`,
      );
    }
  }

  private async syncBreakfastEntitlementsTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string,
    roomStayId: string,
    checkInAt: Date,
    plannedCheckOutAt: Date,
    adults: number,
  ) {
    const nights = eachBusinessNight(checkInAt, plannedCheckOutAt);
    if (nights.length === 0) return;
    const existing = await tx.stayMealEntitlement.findMany({
      where: { roomStayId, mealType: 'BREAKFAST' },
    });
    const existingMap = new Map(
      existing.map((e) => [localYmd(e.businessDate), e]),
    );
    const toCreate = nights.filter((d) => !existingMap.has(localYmd(d)));
    if (toCreate.length > 0) {
      await tx.stayMealEntitlement.createMany({
        data: toCreate.map((businessDate) => ({
          tenantId,
          branchId,
          roomStayId,
          mealType: 'BREAKFAST',
          businessDate,
          qtyAllowed: adults,
          qtyUsed: 0,
        })),
        skipDuplicates: true,
      });
    }
    for (const ent of existing) {
      if (ent.qtyAllowed !== adults && adults >= ent.qtyUsed) {
        await tx.stayMealEntitlement.update({
          where: { id: ent.id },
          data: { qtyAllowed: adults },
        });
      }
    }
  }

  private async assertWaiterCanServeRoom(
    context: AuthContextDto,
    room: {
      id: string;
      floor: string | null;
      defaultWaiterMembershipId: string | null;
    },
  ) {
    if (room.defaultWaiterMembershipId === context.staffMembershipId) return;
    if (room.floor) {
      const coverage = await this.prisma.roomFloorCoverage.findFirst({
        where: {
          branchId: context.branchId!,
          floor: room.floor,
          waiterMembershipId: context.staffMembershipId!,
        },
      });
      if (coverage) return;
    }
    throw new ForbiddenException('This room is not assigned to you.');
  }

  private async requireRoomServiceEnabled(context: AuthContextDto) {
    const settings = await this.ensureSettings(context.tenantId!);
    if (
      !settings.roomServiceEnabled &&
      !this.casl.can(context, 'manage', 'Room')
    ) {
      throw new ForbiddenException(
        'Room service is disabled for this restaurant.',
      );
    }
    return settings;
  }

  private async assertRoomServiceOrAdmin(context: AuthContextDto) {
    const settings = await this.ensureSettings(context.tenantId!);
    if (
      !settings.roomServiceEnabled &&
      !this.casl.can(context, 'manage', 'Room')
    ) {
      throw new ForbiddenException(
        'Room service is disabled for this restaurant.',
      );
    }
  }

  private async ensureSettings(tenantId: string) {
    return this.prisma.tenantSettings.upsert({
      where: { tenantId },
      create: { tenantId },
      update: {},
    });
  }

  private async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  private async requireWaiter(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    if (
      !['WAITER', 'MANAGER', 'OWNER_ADMIN'].includes(context.roleCode ?? '')
    ) {
      throw new ForbiddenException('Waiter access required.');
    }
    return context;
  }

  private toRoomDto(row: {
    id: string;
    roomNumber: string;
    roomType: string;
    floor: string | null;
    wing: string | null;
    pricePerNight: Prisma.Decimal | number;
    dayUseRate: Prisma.Decimal | number;
    hourlyRate: Prisma.Decimal | number;
    breakfastRatePerNight: Prisma.Decimal | number;
    maxGuests: number;
    notes: string | null;
    status: string;
    sortOrder: number;
    defaultWaiterMembershipId: string | null;
    defaultWaiter: { id: string; employeeDisplayName: string } | null;
    stays: Array<{
      id: string;
      status: string;
      guestName: string;
      mealPlan: string;
      checkInAt: Date;
      plannedCheckInAt: Date | null;
      plannedCheckOutAt: Date;
      reservationCode: string | null;
    }>;
  }) {
    const inHouse = row.stays.find((s) => s.status === 'IN_HOUSE') ?? null;
    const upcoming = row.stays
      .filter((s) => s.status === 'RESERVED')
      .sort(
        (a, b) =>
          (a.plannedCheckInAt ?? a.checkInAt).getTime() -
          (b.plannedCheckInAt ?? b.checkInAt).getTime(),
      );
    const nextRes = upcoming[0] ?? null;

    return {
      id: row.id,
      roomNumber: row.roomNumber,
      roomType: row.roomType,
      floor: row.floor,
      wing: row.wing,
      pricePerNight: num(row.pricePerNight),
      dayUseRate: num(row.dayUseRate),
      hourlyRate: num(row.hourlyRate),
      breakfastRatePerNight: num(row.breakfastRatePerNight),
      maxGuests: row.maxGuests,
      notes: row.notes,
      status: row.status,
      sortOrder: row.sortOrder,
      defaultWaiterMembershipId: row.defaultWaiterMembershipId,
      defaultWaiterName: row.defaultWaiter?.employeeDisplayName ?? null,
      stayId: inHouse?.id ?? null,
      guestName: inHouse?.guestName ?? null,
      mealPlan: inHouse?.mealPlan ?? null,
      upcomingReservationsCount: upcoming.length,
      nextReservation: nextRes
        ? {
            id: nextRes.id,
            reservationCode: nextRes.reservationCode,
            guestName: nextRes.guestName,
            plannedCheckInAt: nextRes.plannedCheckInAt ?? nextRes.checkInAt,
            plannedCheckOutAt: nextRes.plannedCheckOutAt,
          }
        : null,
    };
  }

  private toStayDto(row: {
    id: string;
    hotelRoomId: string;
    guestName: string;
    guestPhone: string | null;
    adults: number;
    kids: number;
    stayMode: string;
    mealPlan: string;
    status: string;
    reservationCode: string | null;
    guestIdImageUrl: string | null;
    plannedCheckInAt: Date | null;
    checkInAt: Date;
    plannedCheckOutAt: Date;
    checkedOutAt: Date | null;
    ratePerNightSnapshot: Prisma.Decimal | number;
    breakfastRateSnapshot: Prisma.Decimal | number;
    nights: number;
    hours: number;
    hourlyBilling: boolean;
    discountAmount: Prisma.Decimal | number;
    notes: string | null;
    cancelledAt: Date | null;
    cancelReason: string | null;
    hotelRoom: {
      roomNumber: string;
      roomType: string;
      floor: string | null;
      wing: string | null;
      status: string;
    };
    entitlements?: Array<{
      id: string;
      mealType: string;
      businessDate: Date;
      qtyAllowed: number;
      qtyUsed: number;
    }>;
    folioCharges?: Array<{
      chargeType: string;
      totalAmount: Prisma.Decimal | number;
    }>;
    payments?: Array<{
      paymentStage: string;
      amount: Prisma.Decimal | number;
    }>;
    sessions?: Array<{
      id: string;
      status: string;
      version: number;
    }>;
  }) {
    const totals = computeFolioTotals(row);
    const openSession = row.sessions?.[0] ?? null;
    return {
      id: row.id,
      reservationCode: row.reservationCode,
      hotelRoomId: row.hotelRoomId,
      roomNumber: row.hotelRoom.roomNumber,
      roomType: row.hotelRoom.roomType,
      floor: row.hotelRoom.floor,
      wing: row.hotelRoom.wing,
      roomStatus: row.hotelRoom.status,
      guestName: row.guestName,
      guestPhone: row.guestPhone,
      adults: row.adults,
      kids: row.kids,
      stayMode: row.stayMode || 'OVERNIGHT',
      mealPlan: row.mealPlan,
      status: row.status,
      plannedCheckInAt: row.plannedCheckInAt ?? row.checkInAt,
      checkInAt: row.checkInAt,
      plannedCheckOutAt: row.plannedCheckOutAt,
      checkedOutAt: row.checkedOutAt,
      cancelledAt: row.cancelledAt,
      cancelReason: row.cancelReason,
      guestIdImageUrl: row.guestIdImageUrl ?? null,
      notes: row.notes,
      nights: row.nights,
      hours: row.hours,
      hourlyBilling: row.hourlyBilling,
      ratePerNight: num(row.ratePerNightSnapshot),
      breakfastRatePerNight: num(row.breakfastRateSnapshot),
      discountAmount: num(row.discountAmount),
      ...totals,
      openSessionId: openSession?.id ?? null,
      openSessionStatus: openSession?.status ?? null,
      openSessionVersion: openSession?.version ?? null,
      entitlements: (row.entitlements ?? []).map((e) => ({
        id: e.id,
        mealType: e.mealType,
        businessDate: localYmd(e.businessDate),
        qtyAllowed: e.qtyAllowed,
        qtyUsed: e.qtyUsed,
        qtyRemaining: Math.max(0, e.qtyAllowed - e.qtyUsed),
      })),
    };
  }
}

function num(value: Prisma.Decimal | number | string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function generateReservationCode(): string {
  const ymd = calendarYmd(new Date(), DEFAULT_BRANCH_TIMEZONE).replace(/-/g, '');
  const suffix = randomBytes(2).toString('hex').toUpperCase();
  return `RES-${ymd.slice(2)}-${suffix}`;
}

export function computeFolioTotals(row: {
  stayMode?: string;
  nights: number;
  hours?: number;
  hourlyBilling?: boolean;
  mealPlan: string;
  ratePerNightSnapshot: Prisma.Decimal | number;
  breakfastRateSnapshot: Prisma.Decimal | number;
  discountAmount: Prisma.Decimal | number;
  folioCharges?: Array<{
    chargeType: string;
    totalAmount: Prisma.Decimal | number;
  }>;
  payments?: Array<{
    paymentStage: string;
    amount: Prisma.Decimal | number;
  }>;
}) {
  const isDayUse = row.stayMode === 'DAY_USE';
  const nights = Math.max(1, row.nights || 1);
  const hours = Math.max(1, row.hours || 1);
  const rate = num(row.ratePerNightSnapshot);
  const roomChargesTotal = isDayUse
    ? row.hourlyBilling
      ? round2(hours * rate)
      : round2(rate)
    : round2(nights * rate);
  const breakfastChargesTotal =
    row.mealPlan === 'BREAKFAST'
      ? round2((isDayUse ? 1 : nights) * num(row.breakfastRateSnapshot))
      : 0;

  let foodChargesTotal = 0;
  let extraChargesTotal = 0;
  let creditAdjustmentsTotal = 0;
  for (const c of row.folioCharges ?? []) {
    const amt = num(c.totalAmount);
    if (c.chargeType === 'ROOM_SERVICE') foodChargesTotal += amt;
    else if (c.chargeType === 'DISCOUNT')
      creditAdjustmentsTotal += Math.abs(amt);
    else extraChargesTotal += amt;
  }
  foodChargesTotal = round2(foodChargesTotal);
  extraChargesTotal = round2(extraChargesTotal);
  const discountTotal = round2(
    num(row.discountAmount) + creditAdjustmentsTotal,
  );
  const subtotal = round2(
    roomChargesTotal +
      breakfastChargesTotal +
      foodChargesTotal +
      extraChargesTotal,
  );
  const totalDue = Math.max(0, round2(subtotal - discountTotal));

  let amountPaid = 0;
  for (const p of row.payments ?? []) {
    const raw = num(p.amount);
    amountPaid += p.paymentStage === 'REFUND' ? -Math.abs(raw) : raw;
  }
  amountPaid = round2(amountPaid);
  const balanceRemaining = round2(totalDue - amountPaid);

  const paymentStatus: 'PAID' | 'PARTIAL' | 'UNPAID' =
    totalDue <= 0.009 || balanceRemaining <= 0.009
      ? 'PAID'
      : amountPaid > 0.009
        ? 'PARTIAL'
        : 'UNPAID';

  return {
    roomChargesTotal,
    breakfastChargesTotal,
    foodChargesTotal,
    extraChargesTotal,
    discountTotal,
    subtotal,
    totalDue,
    amountPaid,
    balanceRemaining,
    paymentStatus,
  };
}

function startOfLocalDay(
  date = new Date(),
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  return businessDateUtc(date, timeZone);
}

function localYmd(date: Date, timeZone = DEFAULT_BRANCH_TIMEZONE): string {
  if (date instanceof Date && !isNaN(date.getTime())) {
    return date.toISOString().slice(0, 10);
  }
  return calendarYmd(new Date(), timeZone);
}

function parseCheckIn(raw: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split('-').map(Number);
    return new Date(y, m - 1, d, 14, 0, 0, 0);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new UnprocessableEntityException('Invalid check-in date.');
  }
  return parsed;
}

function parseCheckout(raw: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split('-').map(Number);
    return new Date(y, m - 1, d, 12, 0, 0, 0);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new UnprocessableEntityException('Invalid checkout date.');
  }
  return parsed;
}

function computeNights(startAt: Date, endAt: Date): number {
  const s = startOfLocalDay(startAt).getTime();
  const e = startOfLocalDay(endAt).getTime();
  const diffDays = Math.round((e - s) / (24 * 60 * 60 * 1000));
  return Math.max(1, diffDays);
}

function computeHours(startAt: Date, endAt: Date): number {
  const diffMs = Math.max(0, endAt.getTime() - startAt.getTime());
  return Math.max(1, Math.ceil(diffMs / (60 * 60 * 1000)));
}

/** Nights from check-in calendar day through the day before planned checkout. */
function eachBusinessNight(checkInAt: Date, plannedCheckOutAt: Date): Date[] {
  const nights: Date[] = [];
  const cursor = startOfLocalDay(checkInAt);
  const lastNight = startOfLocalDay(plannedCheckOutAt);
  lastNight.setDate(lastNight.getDate() - 1);
  while (cursor <= lastNight) {
    nights.push(new Date(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return nights;
}

function isWithinLocalWindow(
  fromHm: string,
  toHm: string,
  now = new Date(),
): boolean {
  const [fh, fm] = fromHm.split(':').map(Number);
  const [th, tm] = toHm.split(':').map(Number);
  const minutes = now.getHours() * 60 + now.getMinutes();
  const from = fh * 60 + fm;
  const to = th * 60 + tm;
  if (from <= to) return minutes >= from && minutes <= to;
  return minutes >= from || minutes <= to;
}
