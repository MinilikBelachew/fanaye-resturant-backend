import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { RoomsAccessService } from '../access/rooms-access.service';
import {
  CreateHotelRoomDto,
  UpdateHotelRoomDto,
  UpdateRoomServiceSettingsDto,
} from '../dto/rooms.dto';
import { round2, toRoomDto } from '../shared/rooms-format';

@Injectable()
export class RoomsCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: RoomsAccessService,
    private readonly casl: CaslService,
  ) {}

  async getSettings(userId: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(context, 'read', 'Room', 'Rooms access required.');
    await this.access.assertRoomServiceOrAdmin(context);
    const settings = await this.access.ensureSettings(context.tenantId!);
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
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Room management permission required.',
    );
    await this.access.ensureSettings(context.tenantId!);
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
    const context = await this.access.requireBranch(userId);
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
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(context, 'read', 'Room', 'Rooms access required.');
    await this.access.requireRoomServiceEnabled(context);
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
      data: rows.map((row) => toRoomDto(row)),
    };
  }

  async createRoom(userId: string, dto: CreateHotelRoomDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can create rooms.',
    );
    await this.access.requireRoomServiceEnabled(context);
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
      return { data: toRoomDto(created) };
    } catch {
      throw new ConflictException({
        status: 409,
        errors: { roomNumber: 'duplicate' },
      });
    }
  }

  async updateRoom(userId: string, roomId: string, dto: UpdateHotelRoomDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can update rooms.',
    );
    await this.access.requireRoomServiceEnabled(context);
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
      return { data: toRoomDto(updated) };
    } catch {
      throw new ConflictException({
        status: 409,
        errors: { roomNumber: 'duplicate' },
      });
    }
  }

  async markRoomClean(userId: string, roomId: string) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);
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
    return { data: toRoomDto(updated) };
  }

  async archiveRoom(userId: string, roomId: string) {
    const context = await this.access.requireBranch(userId);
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
}
