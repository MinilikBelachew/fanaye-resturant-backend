import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

@Injectable()
export class ShiftsCashService {
  constructor(private readonly prisma: PrismaService) {}

  /** Opening float is always 0 — no set-float flow. */
  async ensureCashierDrawer(
    shiftSessionId: string,
    context: {
      tenantId: string;
      branchId: string;
      staffMembershipId: string;
    },
    businessDate: Date,
  ) {
    const existing = await this.prisma.cashierFinancialSession.findFirst({
      where: { shiftSessionId },
    });
    if (existing) return;

    const existingOtherDrawer =
      await this.prisma.cashierFinancialSession.findFirst({
        where: {
          branchId: context.branchId,
          status: 'OPEN',
          cashierMembershipId: { not: context.staffMembershipId },
        },
        include: {
          cashier: {
            include: {
              user: { select: { displayName: true } },
            },
          },
        },
      });

    if (existingOtherDrawer) {
      const prevName =
        existingOtherDrawer.cashier?.user?.displayName || 'Another cashier';
      throw new ConflictException({
        status: 409,
        code: 'CASHIER_DRAWER_ALREADY_OPEN',
        message: `Cashier ${prevName} has an open drawer and has not clocked out. Please ask a manager to close the previous shift.`,
        cashierName: prevName,
      });
    }
    try {
      await this.prisma.cashierFinancialSession.create({
        data: {
          tenantId: context.tenantId,
          branchId: context.branchId,
          businessDate,
          cashierMembershipId: context.staffMembershipId,
          shiftSessionId,
          status: 'OPEN',
          openingFloatAmount: 0,
          currencyCode: 'ETB',
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return;
      }
      throw error;
    }
  }

  /**
   * Ending a cashier shift closes the financial drawer session.
   * Empty drawers auto-close. Drawers with cash need a matching
   * reconciliation (or an approved one that still matches expected).
   */
  async closeCashierDrawerIfNeeded(shiftSessionId: string) {
    const financial = await this.prisma.cashierFinancialSession.findFirst({
      where: { shiftSessionId },
    });
    if (!financial) return;

    const recon = await this.prisma.cashierReconciliation.findUnique({
      where: { cashierFinancialSessionId: financial.id },
    });

    if (financial.status === 'RECONCILED' || financial.status === 'CLOSED') {
      if (!financial.closedAt) {
        await this.prisma.cashierFinancialSession.update({
          where: { id: financial.id },
          data: { closedAt: new Date() },
        });
      }
      return;
    }

    if (recon?.status === 'APPROVED') {
      const liveExpected = await this.liveExpectedCash(financial);
      if (!liveExpected.equals(recon.expectedCashAmount)) {
        throw new ConflictException({
          status: 409,
          errors: { shift: 'drawerStale' },
        });
      }
      await this.prisma.cashierFinancialSession.update({
        where: { id: financial.id },
        data: {
          status: 'RECONCILED',
          closedAt: new Date(),
        },
      });
      return;
    }

    if (financial.status === 'RECONCILIATION_PENDING') {
      throw new ConflictException({
        status: 409,
        errors: { shift: 'drawerPending' },
      });
    }

    if (financial.status === 'OPEN') {
      if (
        recon &&
        recon.status === 'SUBMITTED' &&
        new Prisma.Decimal(recon.varianceAmount).equals(0)
      ) {
        const liveExpected = await this.liveExpectedCash(financial);
        if (!liveExpected.equals(recon.expectedCashAmount)) {
          throw new ConflictException({
            status: 409,
            errors: { shift: 'drawerStale' },
          });
        }
        await this.prisma.cashierFinancialSession.update({
          where: { id: financial.id },
          data: {
            status: 'RECONCILED',
            closedAt: new Date(),
          },
        });
        return;
      }

      const receivedDrops = await this.prisma.cashDrop.count({
        where: {
          cashierFinancialSessionId: financial.id,
          status: { in: ['RECEIVED', 'RESOLVED'] },
        },
      });
      const float = new Prisma.Decimal(financial.openingFloatAmount);
      const hasCash = float.gt(0) || receivedDrops > 0;

      if (hasCash) {
        throw new ConflictException({
          status: 409,
          errors: { shift: 'drawerOpen' },
        });
      }

      await this.prisma.cashierFinancialSession.update({
        where: { id: financial.id },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
        },
      });
    }
  }

  async liveExpectedCash(financial: {
    id: string;
    openingFloatAmount: Prisma.Decimal;
  }) {
    const entries = await this.prisma.cashLedgerEntry.findMany({
      where: {
        cashierFinancialSessionId: financial.id,
        holderType: 'CASHIER_SESSION',
      },
    });
    let drops = new Prisma.Decimal(0);
    let otherIn = new Prisma.Decimal(0);
    let otherOut = new Prisma.Decimal(0);
    for (const entry of entries) {
      if (entry.entryType === 'CASH_DROP_IN') {
        drops = drops.plus(entry.amountDelta);
      } else if (entry.entryType === 'OPENING_FLOAT') {
        // session float is source of truth
      } else if (entry.amountDelta.gt(0)) {
        otherIn = otherIn.plus(entry.amountDelta);
      } else if (entry.amountDelta.lt(0)) {
        otherOut = otherOut.plus(entry.amountDelta.abs());
      }
    }
    return new Prisma.Decimal(financial.openingFloatAmount)
      .plus(drops)
      .plus(otherIn)
      .minus(otherOut);
  }

  async calculateWaiterUndroppedCash(
    branchId: string,
    waiterMembershipId: string,
    shiftSessionId: string,
  ): Promise<Prisma.Decimal> {
    const [payments, drops, handoverEntries] = await Promise.all([
      this.prisma.payment.findMany({
        where: {
          branchId,
          collectorMembershipId: waiterMembershipId,
          collectorShiftSessionId: shiftSessionId,
          method: 'CASH',
          status: 'SETTLED',
        },
      }),
      this.prisma.cashDrop.findMany({
        where: {
          waiterShiftSessionId: shiftSessionId,
        },
      }),
      this.prisma.cashLedgerEntry.findMany({
        where: {
          waiterShiftSessionId: shiftSessionId,
          holderType: 'WAITER_SHIFT',
          entryType: { in: ['WAITER_HANDOVER_IN', 'WAITER_HANDOVER_OUT'] },
        },
      }),
    ]);

    const cashCollected = payments.reduce(
      (sum, payment) => sum.plus(payment.amount),
      new Prisma.Decimal(0),
    );
    const cashDropped = drops
      .filter((drop) => drop.status === 'RECEIVED')
      .reduce(
        (sum, drop) =>
          sum.plus(drop.resolutionAmount ?? drop.countedAmount ?? 0),
        new Prisma.Decimal(0),
      );
    const pendingCashDropAmount = drops
      .filter((drop) => drop.status === 'INITIATED')
      .reduce(
        (sum, drop) => sum.plus(drop.declaredAmount),
        new Prisma.Decimal(0),
      );
    const disputedCashDropAmount = drops
      .filter((drop) => drop.status === 'DISPUTED')
      .reduce(
        (sum, drop) => sum.plus(drop.declaredAmount),
        new Prisma.Decimal(0),
      );
    const handoverNet = handoverEntries.reduce(
      (sum, e) => sum.plus(e.amountDelta),
      new Prisma.Decimal(0),
    );
    const undroppedCash = cashCollected
      .plus(handoverNet)
      .minus(cashDropped)
      .minus(pendingCashDropAmount)
      .minus(disputedCashDropAmount);

    return Prisma.Decimal.max(undroppedCash, new Prisma.Decimal(0));
  }
}
