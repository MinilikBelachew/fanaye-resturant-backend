import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../../casl/casl.service';
import { businessDateUtc } from '../../common/business-date';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { PaymentBanksService } from '../../payment-banks/payment-banks.service';
import { RoomsAccessService } from '../access/rooms-access.service';
import {
  AddFolioChargeDto,
  CheckOutStayDto,
  InlineStayPaymentDto,
  RecordStayPaymentDto,
  VoidFolioItemDto,
} from '../dto/rooms.dto';
import { RoomsReadsService } from '../reads/rooms-reads.service';
import { STAY_SUMMARY_INCLUDE } from '../shared/rooms-constants';
import {
  computeFolioTotals,
  round2,
  toStayDto,
} from '../shared/rooms-format';

@Injectable()
export class RoomsFolioService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: RoomsAccessService,
    private readonly casl: CaslService,
    private readonly paymentBanks: PaymentBanksService,
    private readonly reads: RoomsReadsService,
  ) {}

  async checkOut(userId: string, stayId: string, dto?: CheckOutStayDto) {
    const context = await this.access.requireBranch(userId);
    this.casl.assertCan(
      context,
      'operate',
      'RoomStay',
      'Front desk access required.',
    );
    await this.access.requireRoomServiceEnabled(context);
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

    return { data: toStayDto(updated) };
  }

  async addFolioCharge(
    userId: string,
    stayId: string,
    dto: AddFolioChargeDto,
  ) {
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

    return this.reads.getStayFolio(userId, stay.id);
  }

  async voidFolioCharge(
    userId: string,
    stayId: string,
    chargeId: string,
    dto: VoidFolioItemDto,
  ) {
    const context = await this.access.requireBranch(userId);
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

    return this.reads.getStayFolio(userId, stayId);
  }

  async recordStayPayment(
    userId: string,
    stayId: string,
    dto: RecordStayPaymentDto,
  ) {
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

    return this.reads.getStayFolio(userId, stay.id);
  }

  async voidStayPayment(
    userId: string,
    stayId: string,
    paymentId: string,
    dto: VoidFolioItemDto,
  ) {
    const context = await this.access.requireBranch(userId);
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

    return this.reads.getStayFolio(userId, stayId);
  }

  async insertPaymentTx(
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
}
