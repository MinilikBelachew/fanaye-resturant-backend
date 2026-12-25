import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { RoomsAccessService } from '../access/rooms-access.service';
import {
  CancelStayDto,
  CheckInReservationDto,
  CheckInRoomStayDto,
  CreateReservationDto,
  UpdateRoomStayDto,
} from '../dto/rooms.dto';
import { RoomsFolioService } from '../folio/rooms-folio.service';
import { STAY_SUMMARY_INCLUDE } from '../shared/rooms-constants';
import {
  computeHours,
  computeNights,
  eachBusinessNight,
  generateReservationCode,
  localYmd,
  num,
  parseCheckIn,
  parseCheckout,
  round2,
  toStayDto,
} from '../shared/rooms-format';

@Injectable()
export class RoomsStaysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: RoomsAccessService,
    private readonly casl: CaslService,
    private readonly folio: RoomsFolioService,
  ) {}

  async createReservation(userId: string, dto: CreateReservationDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);
    if (!context.staffMembershipId) {
      throw new ForbiddenException('No staff membership.');
    }

    const settings = await this.access.ensureSettings(context.tenantId!);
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
        await this.folio.insertPaymentTx(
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

    return { data: toStayDto(stay) };
  }

  async checkIn(userId: string, dto: CheckInRoomStayDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);
    if (!context.staffMembershipId) {
      throw new ForbiddenException('No staff membership.');
    }
    const settings = await this.access.ensureSettings(context.tenantId!);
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
        await this.folio.insertPaymentTx(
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

    return { data: toStayDto(stay) };
  }

  async checkInReservation(
    userId: string,
    stayId: string,
    dto?: CheckInReservationDto,
  ) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);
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
        await this.folio.insertPaymentTx(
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

    return { data: toStayDto(updated) };
  }

  async updateStay(userId: string, stayId: string, dto: UpdateRoomStayDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);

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

    const settings = await this.access.ensureSettings(context.tenantId!);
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

    return { data: toStayDto(updated) };
  }

  async cancelStay(userId: string, stayId: string, dto?: CancelStayDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);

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
    return { data: toStayDto(updated) };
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
}
