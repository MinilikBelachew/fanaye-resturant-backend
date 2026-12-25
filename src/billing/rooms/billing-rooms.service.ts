import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { BillingAccessService } from '../access/billing-access.service';
import { BillingLinesService } from '../lines/billing-lines.service';
import {
  checkGeneration,
  checkPayment,
} from '../financial-guard';
import {
  CHARGEABLE_ITEM,
} from '../shared/billing-constants';
import {
  localYmd,
  money,
} from '../shared/billing-format';

@Injectable()
export class BillingRoomsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BillingAccessService,
    private readonly lines: BillingLinesService,
  ) {}

  async closeRoomSession(userId: string, roomSessionId: string) {
    const context = await this.access.requireBranch(userId);
    const session = await this.prisma.roomSession.findFirst({
      where: { id: roomSessionId, branchId: context.branchId! },
      include: {
        hotelRoom: true,
        bill: true,
        orderItems: {
          where: { cancelledAt: null, state: { not: 'CANCELLED' } },
          select: { id: true, state: true },
        },
      },
    });
    if (!session) throw new NotFoundException('Room session not found.');

    const allowedRole = [
      'OWNER_ADMIN',
      'MANAGER',
      'CASHIER',
      'RECEPTIONIST',
    ].includes(context.roleCode ?? '');
    const isOwnerWaiter =
      session.primaryWaiterMembershipId === context.staffMembershipId;
    if (!allowedRole && !isOwnerWaiter) {
      throw new ForbiddenException(
        'Only the assigned waiter, cashier, reception, or manager can close this room session.',
      );
    }

    if (session.status === 'CLOSED' || session.closedAt) {
      return {
        data: {
          roomSessionId: session.id,
          status: session.status,
          version: session.version,
          roomNumber: session.hotelRoom.roomNumber,
        },
      };
    }

    const isPaid =
      session.status === 'PAID' ||
      session.bill?.status === 'PAID' ||
      session.bill?.status === 'CLOSED';
    const isEmptyOpen =
      session.status === 'OPEN' && session.orderItems.length === 0;

    if (!isPaid && !isEmptyOpen) {
      throw new UnprocessableEntityException(
        'Collect payment or post the bill to the room folio before closing this room session.',
      );
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const closed = await tx.roomSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId ?? null,
          closeReason: isEmptyOpen ? 'EMPTY_SESSION_CLOSED' : 'PAID_AND_CLOSED',
          version: { increment: 1 },
        },
      });
      if (session.bill && session.bill.status === 'PAID') {
        await tx.bill.update({
          where: { id: session.bill.id },
          data: {
            status: 'CLOSED',
            closedAt: now,
            closedByMembershipId: context.staffMembershipId ?? null,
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
        roomNumber: session.hotelRoom.roomNumber,
      },
    };
  }

  async postBillToRoomFolio(userId: string, billId: string) {
    const context = await this.access.requireBranch(userId);
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, branchId: context.branchId! },
      include: {
        lines: { orderBy: { sortOrder: 'asc' } },
        roomFolioCharge: true,
        payments: {
          where: {
            method: 'TRANSFER',
            status: { in: ['VERIFICATION_PENDING', 'PENDING', 'SUBMITTED'] },
          },
          select: { id: true },
        },
        roomSession: {
          include: {
            hotelRoom: true,
            roomStay: true,
          },
        },
      },
    });
    if (!bill) throw new NotFoundException('Bill not found.');
    if (!bill.roomSessionId || !bill.roomSession) {
      throw new UnprocessableEntityException(
        'Only room service bills can be charged to a hotel room folio.',
      );
    }

    const allowedRole = [
      'OWNER_ADMIN',
      'MANAGER',
      'CASHIER',
      'RECEPTIONIST',
    ].includes(context.roleCode ?? '');
    const isOwnerWaiter =
      bill.roomSession.primaryWaiterMembershipId === context.staffMembershipId;
    if (!allowedRole && !isOwnerWaiter) {
      throw new ForbiddenException(
        'Not permitted to post this room bill to the guest folio.',
      );
    }

    if (bill.roomFolioCharge && !bill.roomFolioCharge.voidedAt) {
      throw new ConflictException(
        'This bill is already posted to the room folio.',
      );
    }
    if (bill.roomSession.roomStay.status !== 'IN_HOUSE') {
      throw new UnprocessableEntityException(
        'Guest stay is not currently in house.',
      );
    }
    if (bill.payments.length > 0) {
      throw new ConflictException(
        'Resolve pending bank transfer verification before posting to room folio.',
      );
    }

    const remaining = bill.totalAmount.minus(bill.amountPaid);
    if (remaining.lte(0)) {
      throw new UnprocessableEntityException(
        'This bill is already fully paid. Close the room session instead.',
      );
    }

    const summaryItems = bill.lines
      .slice(0, 3)
      .map((l) => `${l.quantity}× ${l.itemNameSnapshot}`)
      .join(', ');
    const more = bill.lines.length > 3 ? ` +${bill.lines.length - 3} more` : '';
    const description = `Room service · Bill ${bill.billNumber}${summaryItems ? ` (${summaryItems}${more})` : ''}`.slice(
      0,
      240,
    );
    const now = new Date();
    const autoServeStates = [
      'CONFIRMED',
      'QUEUED',
      'ACKNOWLEDGED',
      'IN_PREPARATION',
      'READY',
      'DELAYED',
    ];

    const result = await this.prisma.$transaction(async (tx) => {
      await checkPayment(tx, bill.id, bill.version);
      const charge = bill.roomFolioCharge
        ? await tx.roomFolioCharge.update({
            where: { id: bill.roomFolioCharge.id },
            data: {
              roomStayId: bill.roomSession!.roomStayId,
              description,
              quantity: 1,
              unitAmount: remaining,
              totalAmount: remaining,
              voidedAt: null,
              voidReason: null,
              createdByMembershipId: context.staffMembershipId ?? null,
            },
          })
        : await tx.roomFolioCharge.create({
            data: {
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              roomStayId: bill.roomSession!.roomStayId,
              chargeType: 'ROOM_SERVICE',
              description,
              quantity: 1,
              unitAmount: remaining,
              totalAmount: remaining,
              billId: bill.id,
              businessDate: bill.businessDate,
              createdByMembershipId: context.staffMembershipId ?? null,
            },
          });

      await tx.orderItem.updateMany({
        where: {
          roomSessionId: bill.roomSessionId!,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });

      await tx.billRequest.updateMany({
        where: { roomSessionId: bill.roomSessionId!, status: 'PENDING' },
        data: { status: 'FULFILLED', fulfilledAt: now },
      });

      await tx.bill.update({
        where: { id: bill.id },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId ?? null,
          version: { increment: 1 },
        },
      });

      const closedSession = await tx.roomSession.update({
        where: { id: bill.roomSessionId! },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId ?? null,
          closeReason: 'POSTED_TO_ROOM_FOLIO',
          version: { increment: 1 },
        },
      });

      return { charge, closedSession };
    });

    return {
      data: {
        chargeId: result.charge.id,
        billId: bill.id,
        billNumber: bill.billNumber,
        roomStayId: bill.roomSession.roomStayId,
        roomNumber: bill.roomSession.hotelRoom.roomNumber,
        amountPosted: money(remaining),
        roomSessionStatus: result.closedSession.status,
      },
    };
  }

  async postRoomSessionToFolio(userId: string, roomSessionId: string) {
    const context = await this.access.requireBranch(userId);
    const session = await this.prisma.roomSession.findFirst({
      where: { id: roomSessionId, branchId: context.branchId! },
      include: {
        hotelRoom: true,
        roomStay: true,
        bill: true,
        orders: {
          include: {
            items: { include: { modifiers: true } },
          },
        },
      },
    });
    if (!session) throw new NotFoundException('Room session not found.');

    if (session.bill) {
      return this.postBillToRoomFolio(userId, session.bill.id);
    }

    const allowedRole = [
      'OWNER_ADMIN',
      'MANAGER',
      'CASHIER',
      'RECEPTIONIST',
    ].includes(context.roleCode ?? '');
    const isOwnerWaiter =
      session.primaryWaiterMembershipId === context.staffMembershipId;
    if (!allowedRole && !isOwnerWaiter) {
      throw new ForbiddenException(
        'Not permitted to charge this room session to the guest folio.',
      );
    }
    if (session.status === 'CLOSED' || session.closedAt) {
      throw new UnprocessableEntityException('Room session is already closed.');
    }
    if (session.roomStay.status !== 'IN_HOUSE') {
      throw new UnprocessableEntityException(
        'Guest stay is not currently in house.',
      );
    }

    const allItems = session.orders.flatMap((o) => o.items);
    if (
      allItems.some((i) =>
        ['CANCELLATION_REQUESTED', 'CHANGE_REQUESTED'].includes(i.state),
      )
    ) {
      throw new ConflictException(
        'Resolve pending cancellation or change requests before posting to room folio.',
      );
    }

    const chargeable = allItems.filter((item) =>
      CHARGEABLE_ITEM(item.state, item.cancelledAt),
    );
    if (chargeable.length === 0) {
      throw new UnprocessableEntityException(
        'No chargeable items on this room session.',
      );
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: context.branchId! },
    });
    const prefix = (branch?.displayCode || branch?.name || 'BILL')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 8)
      .toUpperCase();
    const day = localYmd(session.businessDate);
    const now = new Date();
    const autoServeStates = [
      'CONFIRMED',
      'QUEUED',
      'ACKNOWLEDGED',
      'IN_PREPARATION',
      'READY',
      'DELAYED',
    ];

    const created = await this.prisma.$transaction(async (tx) => {
      const sequence = await tx.bill.count({
        where: {
          branchId: context.branchId!,
          businessDate: session.businessDate,
        },
      });
      const billNumber = `${prefix}-${day}-${String(sequence + 1).padStart(4, '0')}`;
      await checkGeneration(tx, chargeable);
      const { subtotal, lineData } = this.lines.buildBillLineData(
        context.tenantId!,
        chargeable,
      );

      const bill = await tx.bill.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: session.businessDate,
          roomSessionId: session.id,
          billNumber,
          status: 'CLOSED',
          currencyCode: 'ETB',
          subtotalAmount: subtotal,
          cancelledAmount: 0,
          totalAmount: subtotal,
          amountPaid: 0,
          generatedByMembershipId: context.staffMembershipId!,
          generatedAt: now,
          closedAt: now,
          closedByMembershipId: context.staffMembershipId!,
          lines: { create: lineData },
        },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });

      const summaryItems = bill.lines
        .slice(0, 3)
        .map((l) => `${l.quantity}× ${l.itemNameSnapshot}`)
        .join(', ');
      const more =
        bill.lines.length > 3 ? ` +${bill.lines.length - 3} more` : '';
      const description = `Room service · Bill ${bill.billNumber}${summaryItems ? ` (${summaryItems}${more})` : ''}`.slice(
        0,
        240,
      );

      const charge = await tx.roomFolioCharge.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          roomStayId: session.roomStayId,
          chargeType: 'ROOM_SERVICE',
          description,
          quantity: 1,
          unitAmount: subtotal,
          totalAmount: subtotal,
          billId: bill.id,
          businessDate: session.businessDate,
          createdByMembershipId: context.staffMembershipId ?? null,
        },
      });

      await tx.orderItem.updateMany({
        where: {
          roomSessionId: session.id,
          cancelledAt: null,
          state: { in: autoServeStates },
        },
        data: {
          state: 'SERVED',
          servedAt: now,
          version: { increment: 1 },
        },
      });

      await tx.billRequest.updateMany({
        where: { roomSessionId: session.id, status: 'PENDING' },
        data: { status: 'FULFILLED', fulfilledAt: now },
      });

      const closedSession = await tx.roomSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByMembershipId: context.staffMembershipId ?? null,
          closeReason: 'POSTED_TO_ROOM_FOLIO',
          version: { increment: 1 },
        },
      });

      return { bill, charge, closedSession };
    });

    return {
      data: {
        chargeId: created.charge.id,
        billId: created.bill.id,
        billNumber: created.bill.billNumber,
        roomStayId: session.roomStayId,
        roomNumber: session.hotelRoom.roomNumber,
        amountPosted: money(created.bill.totalAmount),
        roomSessionStatus: created.closedSession.status,
      },
    };
  }
}
