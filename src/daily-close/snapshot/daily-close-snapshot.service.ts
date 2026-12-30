import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { reconcile } from '../../billing/reconciliation';
import {
  DailyCloseBlockerDto,
  DailyCloseStationLineDto,
  DailyCloseWaiterLineDto,
} from '../dto/daily-close-response.dto';
import {
  OPEN_KITCHEN_STATES,
  Snapshot,
} from '../shared/daily-close-constants';
import { money, ymd } from '../shared/daily-close-format';

@Injectable()
export class DailyCloseSnapshotService {
  constructor(private readonly prisma: PrismaService) {}

  async buildSnapshot(
    branchId: string,
    businessDate: Date,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<Snapshot> {
    const [
      bills,
      payments,
      openSessions,
      leftoverOpenSessions,
      openRoomSessions,
      leftoverOpenRoomSessions,
      openKitchenTickets,
      openDrops,
      receivedDrops,
      cashierSessions,
      reconciliations,
      waiterShifts,
      orderItems,
      stations,
      negativeBalances,
      pendingStationTransfers,
    ] = await Promise.all([
      db.bill.findMany({
        where: {
          branchId,
          businessDate,
          status: { notIn: ['CANCELLED', 'FAILED', 'VOID', 'VOIDED'] },
        },
      }),
      db.payment.findMany({
        where: {
          branchId,
          businessDate,
        },
        include: {
          bill: {
            include: {
              tableSession: { include: { table: true } },
              roomSession: { include: { hotelRoom: true } },
            },
          },
        },
      }),
      db.tableSession.findMany({
        where: {
          branchId,
          businessDate,
          // PAID+closedAt leftovers must not block daily close / force-close.
          status: { not: 'CLOSED' },
          closedAt: null,
          sessionKind: { notIn: ['CALL_PICKUP', 'COUNTER'] },
        },
        include: { table: true },
      }),
      db.tableSession.findMany({
        where: {
          branchId,
          status: { not: 'CLOSED' },
          closedAt: null,
          sessionKind: { notIn: ['CALL_PICKUP', 'COUNTER'] },
          businessDate: { lt: businessDate },
        },
        include: { table: true },
      }),
      db.roomSession.findMany({
        where: {
          branchId,
          businessDate,
          status: { not: 'CLOSED' },
          closedAt: null,
        },
        include: { hotelRoom: true },
      }),
      db.roomSession.findMany({
        where: {
          branchId,
          status: { not: 'CLOSED' },
          closedAt: null,
          businessDate: { lt: businessDate },
        },
        include: { hotelRoom: true },
      }),
      db.orderItem.findMany({
        where: {
          branchId,
          businessDate: { lte: businessDate },
          cancelledAt: null,
          state: { in: [...OPEN_KITCHEN_STATES] },
        },
        include: {
          tableSession: { include: { table: true } },
          roomSession: { include: { hotelRoom: true } },
        },
        take: 200,
      }),
      db.cashDrop.findMany({
        where: {
          branchId,
          businessDate: { lte: businessDate },
          status: { in: ['INITIATED', 'DISPUTED'] },
        },
        include: { waiter: true },
      }),
      db.cashDrop.findMany({
        where: {
          branchId,
          status: { in: ['RECEIVED', 'RESOLVED'] },
          businessDate,
        },
      }),
      db.cashierFinancialSession.findMany({
        where: { branchId, businessDate },
        include: { cashier: true, reconciliation: true },
      }),
      db.cashierReconciliation.findMany({
        where: { branchId, businessDate },
      }),
      db.shiftSession.findMany({
        where: {
          branchId,
          AND: [
            { businessDate },
            { cashierSession: { is: null } },
            { NOT: { role: { code: 'CASHIER' } } },
            {
              OR: [
                { role: { code: 'WAITER' } },
                { payments: { some: {} } },
                { waiterCashDrops: { some: {} } },
                { orders: { some: {} } },
              ],
            },
          ],
        },
        include: { membership: true },
      }),
      db.orderItem.findMany({
        where: {
          branchId,
          businessDate,
        },
        include: { modifiers: true },
      }),
      db.preparationStation.findMany({
        where: { branchId },
      }),
      typeof db.inventoryStockBalance?.findMany === 'function'
        ? db.inventoryStockBalance.findMany({
            where: {
              onHandQty: { lt: 0 },
              ingredient: { status: 'ACTIVE' },
              OR: [
                { branchId, locationId: null },
                { location: { branchId, status: 'ACTIVE' } },
              ],
            },
            include: {
              ingredient: { select: { name: true, unit: true } },
              location: { select: { name: true } },
            },
            orderBy: { onHandQty: 'asc' },
            take: 50,
          })
        : Promise.resolve([]),
      typeof db.inventoryTransfer?.findMany === 'function'
        ? db.inventoryTransfer.findMany({
            where: {
              status: { in: ['SENT', 'IN_TRANSIT', 'ARRIVED'] },
              toLocation: {
                branchId,
                type: 'STATION_STORE',
                status: 'ACTIVE',
              },
            },
            include: {
              toLocation: { select: { name: true } },
              _count: { select: { lines: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: 25,
          })
        : Promise.resolve([]),
    ]);

    const shifts = waiterShifts;
    const dayItems = orderItems;
    const dayPayments = payments;
    const netBilledSales = bills.reduce(
      (sum, bill) => sum.plus(bill.totalAmount),
      new Prisma.Decimal(0),
    );
    let cancelledValue = new Prisma.Decimal(0);
    let kitchenTicketValue = new Prisma.Decimal(0);
    for (const item of dayItems) {
      const value = item.modifiers
        .reduce((v, m) => v.plus(m.priceDeltaSnapshot), item.unitPriceSnapshot)
        .mul(item.quantity);
      if (item.state === 'CANCELLED' || item.cancelledAt)
        cancelledValue = cancelledValue.plus(value);
      else if (!['VOIDED', 'CANNOT_PREPARE'].includes(item.state))
        kitchenTicketValue = kitchenTicketValue.plus(value);
    }
    const grossOrderValue = kitchenTicketValue.plus(cancelledValue);

    let cashSales = new Prisma.Decimal(0);
    let verifiedTransferSales = new Prisma.Decimal(0);
    let pendingTransferAmount = new Prisma.Decimal(0);
    let suspiciousTransferAmount = new Prisma.Decimal(0);

    for (const payment of dayPayments) {
      if (payment.method === 'CASH' && payment.status === 'SETTLED') {
        cashSales = cashSales.plus(payment.amount);
      }
      if (payment.method === 'TRANSFER') {
        if (['SETTLED', 'VERIFIED'].includes(payment.status)) {
          verifiedTransferSales = verifiedTransferSales.plus(payment.amount);
        } else if (
          ['VERIFICATION_PENDING', 'PENDING', 'SUBMITTED'].includes(
            payment.status,
          )
        ) {
          pendingTransferAmount = pendingTransferAmount.plus(payment.amount);
        } else if (
          ['REJECTED', 'SUSPICIOUS', 'FLAGGED'].includes(payment.status)
        ) {
          suspiciousTransferAmount = suspiciousTransferAmount.plus(
            payment.amount,
          );
        }
      }
    }

    let cashierExpectedCash = new Prisma.Decimal(0);
    let cashierCountedCash = new Prisma.Decimal(0);
    const expectedBySessionId = new Map<string, Prisma.Decimal>();
    for (const session of cashierSessions) {
      const expected = await this.sessionExpected(session, db);
      expectedBySessionId.set(session.id, expected);
      cashierExpectedCash = cashierExpectedCash.plus(expected);
      if (session.reconciliation) {
        cashierCountedCash = cashierCountedCash.plus(
          session.reconciliation.countedCashAmount,
        );
      }
    }
    const openingFloat = cashierSessions.reduce(
      (sum, session) => sum.plus(session.openingFloatAmount),
      new Prisma.Decimal(0),
    );
    const receivedDropTotal = receivedDrops.reduce(
      (sum, drop) =>
        sum.plus(
          drop.resolutionAmount ?? drop.countedAmount ?? drop.declaredAmount,
        ),
      new Prisma.Decimal(0),
    );
    const drawerFloor = openingFloat.plus(receivedDropTotal);
    if (cashierExpectedCash.lt(drawerFloor)) {
      cashierExpectedCash = drawerFloor;
    }
    const cashierVariance = cashierCountedCash.minus(cashierExpectedCash);

    const waiters: DailyCloseWaiterLineDto[] = [];
    let undroppedWaiterCash = new Prisma.Decimal(0);

    for (const shift of shifts) {
      const line = await this.waiterLineForShift(
        branchId,
        shift.id,
        shift.staffMembershipId,
        shift.membership.employeeDisplayName,
        businessDate,
        db,
      );
      // Only list waiters with real activity for this day (not empty shifts).
      const hasActivity =
        line.ordersCreatedCount > 0 ||
        line.tablesServedCount > 0 ||
        new Prisma.Decimal(line.cashCollected).gt(0) ||
        new Prisma.Decimal(line.cashDropped).gt(0) ||
        new Prisma.Decimal(line.undroppedCash).gt(0) ||
        new Prisma.Decimal(line.verifiedTransferAmount).gt(0);
      if (!hasActivity) continue;
      waiters.push(line);
      undroppedWaiterCash = undroppedWaiterCash.plus(line.undroppedCash);
    }
    waiters.sort(
      (a, b) =>
        Number(b.undroppedCash) - Number(a.undroppedCash) ||
        Number(b.cashCollected) - Number(a.cashCollected),
    );

    const stationsOut: DailyCloseStationLineDto[] = stations.map((station) => {
      const items = dayItems.filter(
        (item) => item.currentPreparationStationId === station.id,
      );
      return {
        stationId: station.id,
        stationName: station.name,
        itemsHandledCount: items.filter((item) =>
          ['READY', 'SERVED', 'COMPLETED'].includes(item.state),
        ).length,
        delayedItemCount: items.filter((item) => item.state === 'DELAYED')
          .length,
        cannotPrepareCount: items.filter(
          (item) => item.state === 'CANNOT_PREPARE',
        ).length,
      };
    });

    const blockers: DailyCloseBlockerDto[] = [];
    const report = await reconcile(
      db,
      [branchId],
      businessDate,
      businessDate,
      1,
      false,
    );
    for (const issue of report.issues)
      blockers.push({
        code: 'FINANCIAL_' + issue.code,
        entityId: issue.billId ?? issue.itemId ?? issue.paymentId,
        message: [
          issue.bill ?? issue.itemId ?? issue.paymentId,
          issue.code.replaceAll('_', ' '),
          'expected ' +
            issue.expected +
            ' ETB, recorded ' +
            issue.actual +
            ' ETB',
        ].join(' · '),
      });
    if (report.issueCount > report.issues.length)
      blockers.push({
        code: 'FINANCIAL_MORE',
        message: report.issueCount + ' discrepancies. See financial audit.',
      });

    for (const session of openSessions) {
      if (session.status === 'CLOSED') continue;
      if (session.sessionKind === 'CALL_PICKUP') continue;
      if (session.sessionKind === 'COUNTER') continue;
      blockers.push({
        code: 'OPEN_TABLE_SESSION',
        message: `${session.table.displayName} is still ${session.status}.`,
        entityId: session.id,
        expectedVersion: session.version,
      });
    }

    for (const session of leftoverOpenSessions) {
      if (session.status === 'CLOSED') continue;
      if (session.sessionKind === 'CALL_PICKUP') continue;
      if (session.sessionKind === 'COUNTER') continue;
      blockers.push({
        code: 'OPEN_TABLE_SESSION',
        message: `${session.table.displayName} is still open from ${ymd(session.businessDate)}. Close it before lock.`,
        entityId: session.id,
        expectedVersion: session.version,
      });
    }

    for (const session of openRoomSessions) {
      if (session.status === 'CLOSED') continue;
      blockers.push({
        code: 'OPEN_ROOM_SESSION',
        message: `Room ${session.hotelRoom.roomNumber} is still ${session.status}.`,
        entityId: session.id,
        expectedVersion: session.version,
      });
    }

    for (const session of leftoverOpenRoomSessions) {
      if (session.status === 'CLOSED') continue;
      blockers.push({
        code: 'OPEN_ROOM_SESSION',
        message: `Room ${session.hotelRoom.roomNumber} is still open from ${ymd(session.businessDate)}. Close it before lock.`,
        entityId: session.id,
        expectedVersion: session.version,
      });
    }

    for (const item of openKitchenTickets) {
      const seat =
        item.tableSession?.table.displayName ??
        (item.roomSession
          ? `Room ${item.roomSession.hotelRoom.roomNumber}`
          : 'Unknown seat');
      blockers.push({
        code: 'OPEN_KITCHEN_TICKET',
        message: `${item.quantity}× ${item.itemNameSnapshot} on ${seat} is still ${item.state}.`,
        entityId: item.id,
        expectedVersion: item.version,
      });
    }

    for (const payment of dayPayments) {
      if (
        payment.method === 'TRANSFER' &&
        ['VERIFICATION_PENDING', 'PENDING', 'SUBMITTED'].includes(
          payment.status,
        )
      ) {
        const tableName =
          payment.bill.tableSession?.table.displayName ??
          (payment.bill.roomSession
            ? `Room ${payment.bill.roomSession.hotelRoom.roomNumber}`
            : 'a table');
        blockers.push({
          code: 'PENDING_TRANSFER',
          message: `${tableName} has a pending transfer of ${money(payment.amount)}.`,
          entityId: payment.id,
        });
      }
    }

    for (const drop of openDrops) {
      blockers.push({
        code:
          drop.status === 'DISPUTED' ? 'DISPUTED_CASH_DROP' : 'OPEN_CASH_DROP',
        message: `${drop.waiter.employeeDisplayName} has a ${drop.status.toLowerCase()} cash drop.`,
        entityId: drop.id,
      });
    }

    const flaggedReconIds = new Set<string>();
    for (const session of cashierSessions) {
      if (!session.reconciliation) {
        const expected =
          expectedBySessionId.get(session.id) ?? new Prisma.Decimal(0);
        if (session.status === 'CLOSED' && expected.lte(0)) {
          continue;
        }
        blockers.push({
          code: 'CASHIER_RECONCILIATION_MISSING',
          message: `${session.cashier.employeeDisplayName} has not submitted reconciliation.`,
          entityId: session.id,
        });
      } else if (session.reconciliation.status === 'FLAGGED') {
        flaggedReconIds.add(session.reconciliation.id);
        blockers.push({
          code: 'CASHIER_RECONCILIATION_FLAGGED',
          message: `${session.cashier.employeeDisplayName} reconciliation is flagged.`,
          entityId: session.reconciliation.id,
        });
      }
    }

    // Catch orphan FLAGGED rows once (avoid duplicate generic "A cashier…" blocker).
    for (const recon of reconciliations) {
      if (recon.status !== 'FLAGGED' || flaggedReconIds.has(recon.id)) continue;
      blockers.push({
        code: 'CASHIER_RECONCILIATION_FLAGGED',
        message: 'Cashier reconciliation is flagged.',
        entityId: recon.id,
      });
    }

    for (const waiter of waiters) {
      if (new Prisma.Decimal(waiter.undroppedCash).gt(0)) {
        blockers.push({
          code: 'UNDROPPED_WAITER_CASH',
          message: `${waiter.waiterName} still holds ${waiter.undroppedCash} ETB.`,
          entityId: waiter.shiftSessionId,
        });
      }
    }

    for (const bal of negativeBalances) {
      const qtyStr = String(Number(Number(bal.onHandQty).toFixed(4)));
      blockers.push({
        code: 'NEGATIVE_INVENTORY_BALANCE',
        message: `"${bal.ingredient.name}" at ${bal.location?.name ?? 'Store'} is negative (${qtyStr} ${bal.ingredient.unit}).`,
        entityId: bal.id,
      });
    }

    for (const transfer of pendingStationTransfers) {
      const lineCount = transfer._count?.lines ?? 0;
      blockers.push({
        code: 'PENDING_STATION_TRANSFER',
        message: `Unaccepted transfer to ${transfer.toLocation?.name ?? 'Station'} (${lineCount} item(s), ${transfer.status}).`,
        entityId: transfer.id,
      });
    }

    const raw = {
      grossOrderValue,
      cancelledValue,
      netBilledSales,
      cashSales,
      verifiedTransferSales,
      pendingTransferAmount,
      suspiciousTransferAmount,
      cashierExpectedCash,
      cashierCountedCash,
      cashierVariance,
      undroppedWaiterCash,
      kitchenTicketValue,
    };

    return {
      summary: {
        grossOrderValue: money(grossOrderValue),
        cancelledValue: money(cancelledValue),
        netBilledSales: money(netBilledSales),
        cashSales: money(cashSales),
        verifiedTransferSales: money(verifiedTransferSales),
        pendingTransferAmount: money(pendingTransferAmount),
        suspiciousTransferAmount: money(suspiciousTransferAmount),
        cashierExpectedCash: money(cashierExpectedCash),
        cashierCountedCash: money(cashierCountedCash),
        cashierVariance: money(cashierVariance),
        undroppedWaiterCash: money(undroppedWaiterCash),
        kitchenTicketValue: money(kitchenTicketValue),
      },
      waiters,
      stations: stationsOut,
      blockers,
      tableCount: await db.tableSession.count({
        where: {
          branchId,
          businessDate,
          sessionKind: { notIn: ['CALL_PICKUP', 'COUNTER'] },
        },
      }),
      orderCount: await db.order.count({
        where: {
          branchId,
          businessDate,
        },
      }),
      itemCount: dayItems.length,
      managerOverrideCount: 0,
      raw,
    };
  }

  private async sessionExpected(
    session: {
      id: string;
      shiftSessionId: string;
      openingFloatAmount: Prisma.Decimal;
    },
    db: Prisma.TransactionClient,
  ) {
    const [entries, directCashPayments] = await Promise.all([
      db.cashLedgerEntry.findMany({
        where: {
          cashierFinancialSessionId: session.id,
          holderType: 'CASHIER_SESSION',
        },
      }),
      db.payment.findMany({
        where: {
          collectorShiftSessionId: session.shiftSessionId,
          method: 'CASH',
          status: 'SETTLED',
        },
        select: { amount: true },
      }),
    ]);
    let drops = new Prisma.Decimal(0);
    let other = new Prisma.Decimal(0);
    for (const entry of entries) {
      if (entry.entryType === 'CASH_DROP_IN') {
        drops = drops.plus(entry.amountDelta);
      } else if (entry.entryType !== 'OPENING_FLOAT') {
        other = other.plus(entry.amountDelta);
      }
    }
    const directCash = directCashPayments.reduce(
      (sum, p) => sum.plus(p.amount),
      new Prisma.Decimal(0),
    );
    if (drops.equals(0)) {
      const received = await db.cashDrop.findMany({
        where: {
          cashierFinancialSessionId: session.id,
          status: { in: ['RECEIVED', 'RESOLVED'] },
        },
      });
      drops = received.reduce(
        (sum, drop) =>
          sum.plus(
            drop.resolutionAmount ?? drop.countedAmount ?? drop.declaredAmount,
          ),
        new Prisma.Decimal(0),
      );
    }
    return new Prisma.Decimal(session.openingFloatAmount)
      .plus(drops)
      .plus(directCash)
      .plus(other);
  }

  private async waiterLineForShift(
    branchId: string,
    shiftSessionId: string,
    waiterMembershipId: string,
    waiterName: string,
    businessDate: Date,
    db: Prisma.TransactionClient,
  ): Promise<DailyCloseWaiterLineDto> {
    const [orders, payments, drops, tables] = await Promise.all([
      db.order.findMany({
        where: {
          waiterShiftSessionId: shiftSessionId,
          businessDate,
        },
        include: { items: { include: { modifiers: true } } },
      }),
      db.payment.findMany({
        where: {
          branchId,
          collectorShiftSessionId: shiftSessionId,
          businessDate,
        },
      }),
      db.cashDrop.findMany({
        where: {
          waiterShiftSessionId: shiftSessionId,
          businessDate,
        },
      }),
      db.tableSession.findMany({
        where: { primaryWaiterShiftSessionId: shiftSessionId, businessDate },
      }),
    ]);

    let netAttributedSales = new Prisma.Decimal(0);
    for (const order of orders) {
      for (const item of order.items) {
        if (
          item.cancelledAt ||
          ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(item.state)
        )
          continue;
        netAttributedSales = netAttributedSales.plus(
          item.modifiers
            .reduce(
              (v, m) => v.plus(m.priceDeltaSnapshot),
              item.unitPriceSnapshot,
            )
            .mul(item.quantity),
        );
      }
    }

    const cashCollected = payments
      .filter((p) => p.method === 'CASH' && p.status === 'SETTLED')
      .reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
    const verifiedTransferAmount = payments
      .filter(
        (p) =>
          p.method === 'TRANSFER' && ['SETTLED', 'VERIFIED'].includes(p.status),
      )
      .reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
    const cashDropped = drops
      .filter((d) => d.status === 'RECEIVED' || d.status === 'RESOLVED')
      .reduce(
        (sum, d) =>
          sum.plus(d.resolutionAmount ?? d.countedAmount ?? d.declaredAmount),
        new Prisma.Decimal(0),
      );
    const pending = drops
      .filter((d) => d.status === 'INITIATED' || d.status === 'DISPUTED')
      .reduce((sum, d) => sum.plus(d.declaredAmount), new Prisma.Decimal(0));
    const undroppedCash = Prisma.Decimal.max(
      cashCollected.minus(cashDropped).minus(pending),
      0,
    );

    return {
      waiterMembershipId,
      waiterName,
      shiftSessionId,
      ordersCreatedCount: orders.length,
      tablesServedCount: tables.length,
      netAttributedSales: money(netAttributedSales),
      cashCollected: money(cashCollected),
      cashDropped: money(cashDropped),
      undroppedCash: money(undroppedCash),
      verifiedTransferAmount: money(verifiedTransferAmount),
    };
  }

  totalsData(snapshot: Snapshot) {
    return {
      grossOrderValue: snapshot.raw.grossOrderValue,
      cancelledValue: snapshot.raw.cancelledValue,
      netBilledSales: snapshot.raw.netBilledSales,
      cashSales: snapshot.raw.cashSales,
      verifiedTransferSales: snapshot.raw.verifiedTransferSales,
      pendingTransferAmount: snapshot.raw.pendingTransferAmount,
      suspiciousTransferAmount: snapshot.raw.suspiciousTransferAmount,
      cashierExpectedCash: snapshot.raw.cashierExpectedCash,
      cashierCountedCash: snapshot.raw.cashierCountedCash,
      cashierVariance: snapshot.raw.cashierVariance,
      undroppedWaiterCash: snapshot.raw.undroppedWaiterCash,
    };
  }

  async replaceLines(
    tx: Prisma.TransactionClient,
    context: AuthContextDto,
    dailyCloseId: string,
    snapshot: Snapshot,
  ) {
    await tx.dailyCloseWaiterLine.deleteMany({ where: { dailyCloseId } });
    await tx.dailyCloseStationLine.deleteMany({ where: { dailyCloseId } });

    for (const waiter of snapshot.waiters) {
      await tx.dailyCloseWaiterLine.create({
        data: {
          tenantId: context.tenantId!,
          dailyCloseId,
          waiterMembershipId: waiter.waiterMembershipId,
          shiftSessionId: waiter.shiftSessionId,
          ordersCreatedCount: waiter.ordersCreatedCount,
          tablesServedCount: waiter.tablesServedCount,
          grossAttributedSales: waiter.netAttributedSales,
          cancelledAttributedValue: 0,
          netAttributedSales: waiter.netAttributedSales,
          cashCollected: waiter.cashCollected,
          cashDropped: waiter.cashDropped,
          undroppedCash: waiter.undroppedCash,
          verifiedTransferAmount: waiter.verifiedTransferAmount,
          rejectedOrSuspiciousTransferCount: 0,
          paymentExceptionCount: 0,
        },
      });
    }

    for (const station of snapshot.stations) {
      await tx.dailyCloseStationLine.create({
        data: {
          tenantId: context.tenantId!,
          dailyCloseId,
          stationId: station.stationId,
          stationNameSnapshot: station.stationName,
          itemsHandledCount: station.itemsHandledCount,
          delayedItemCount: station.delayedItemCount,
          cannotPrepareCount: station.cannotPrepareCount,
        },
      });
    }
  }
}
