import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { businessDateUtc } from '../../common/business-date';
import { resolveWaiterFloorAccess } from '../../common/waiter-floor-access';
import { PrismaService } from '../../database/prisma.service';
import { RoomsAccessService } from '../access/rooms-access.service';
import {
  CreateRoomCashHandoverDto,
  ForceCloseRoomSessionDto,
  OpenRoomSessionDto,
  RedeemBreakfastDto,
  UpsertRoomFloorCoverageDto,
} from '../dto/rooms.dto';
import {
  isWithinLocalWindow,
  localYmd,
  num,
  round2,
} from '../shared/rooms-format';

@Injectable()
export class RoomsOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: RoomsAccessService,
    private readonly casl: CaslService,
  ) {}

  async createCashHandover(userId: string, dto: CreateRoomCashHandoverDto) {
    const context = await this.access.requireBranch(userId);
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
    const context = await this.access.requireBranch(userId);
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

  async upsertCoverage(userId: string, dto: UpsertRoomFloorCoverageDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Room',
      'Only managers or reception can set coverage.',
    );
    await this.access.requireRoomServiceEnabled(context);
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
    const context = await this.access.requireBranch(userId);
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

  async forceCloseSession(
    userId: string,
    roomSessionId: string,
    dto: ForceCloseRoomSessionDto,
  ) {
    const context = await this.access.requireBranch(userId);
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
    if (
      liveItems.length > 0 &&
      session.status !== 'PAID' &&
      session.status !== 'CREDIT'
    ) {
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
    const base = await this.access.requireWaiter(userId);
    await this.access.requireRoomServiceEnabled(base);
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
    await this.access.assertWaiterCanServeRoom(context, stay.hotelRoom);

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

  async redeemBreakfast(userId: string, dto: RedeemBreakfastDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Cannot redeem breakfast.',
    );
    await this.access.requireRoomServiceEnabled(context);
    const settings = await this.access.ensureSettings(context.tenantId!);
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
}
