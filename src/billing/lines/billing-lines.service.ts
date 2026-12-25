import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { lineTotal, localYmd } from '../shared/billing-format';

@Injectable()
export class BillingLinesService {
  constructor(private readonly prisma: PrismaService) {}

  async assertNoPendingOrderApprovals(
    context: AuthContextDto,
    seatingOrders: Array<{
      items: Array<{
        quantity: number;
        itemNameSnapshot: string;
        state: string;
        cancelledAt: Date | null;
      }>;
    }>,
  ) {
    const pendingApprovalItems = seatingOrders.flatMap((order) =>
      order.items.filter(
        (item) =>
          !item.cancelledAt &&
          (item.state === 'CANCELLATION_REQUESTED' ||
            item.state === 'CHANGE_REQUESTED'),
      ),
    );
    if (pendingApprovalItems.length === 0) return;

    const isManagerOrOwner =
      context.roleCode === 'OWNER_ADMIN' || context.roleCode === 'MANAGER';
    let cashierSettingEnabled = false;
    if (!isManagerOrOwner && context.roleCode === 'CASHIER') {
      const entRow = await this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId: context.tenantId!,
          entitlementKey: 'CASHIER_DECIDE_BILL_CANCELLATIONS_BY_BRANCH',
        },
        orderBy: { createdAt: 'desc' },
      });
      const entMap =
        (entRow?.valueJson as Record<string, boolean> | null) ?? {};
      cashierSettingEnabled = Boolean(entMap[context.branchId!]);
    }
    const canDecide =
      isManagerOrOwner ||
      (context.roleCode === 'CASHIER' && cashierSettingEnabled);

    const itemNames = pendingApprovalItems
      .map((i) => `${i.quantity}× ${i.itemNameSnapshot}`)
      .join(', ');

    throw new ConflictException({
      status: 409,
      code: 'PENDING_ORDER_APPROVALS',
      message: canDecide
        ? `Pending cancellation/change request(s) for ${itemNames}. Approve or reject them in Approvals first.`
        : `Cannot generate bill while cancellation/change approval is pending for: ${itemNames}. Manager must Approve or Reject first.`,
      canDecide,
      itemNames,
      errors: {
        items: 'PENDING_ORDER_APPROVALS',
      },
    });
  }

  async nextBillNumber(branchId: string, businessDate: Date) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
    });
    const prefix = (branch?.displayCode || branch?.name || 'BILL')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 8)
      .toUpperCase();
    const day = localYmd(businessDate);
    const sequence = await this.prisma.bill.count({
      where: {
        branchId,
        businessDate,
      },
    });
    return `${prefix}-${day}-${String(sequence + 1).padStart(4, '0')}`;
  }

  buildBillLineData(
    tenantId: string,
    items: Array<{
      id: string;
      itemNameSnapshot: string;
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal;
      currencyCode: string;
      modifiers: Array<{ priceDeltaSnapshot: Prisma.Decimal }>;
    }>,
  ) {
    let subtotal = new Prisma.Decimal(0);
    const lineData = items.map((item, sortOrder) => {
      const total = lineTotal(item);
      subtotal = subtotal.plus(total);
      const modifierTotal = item.modifiers.reduce(
        (sum, entry) => sum.plus(entry.priceDeltaSnapshot),
        new Prisma.Decimal(0),
      );
      return {
        tenantId,
        orderItemId: item.id,
        itemNameSnapshot: item.itemNameSnapshot,
        quantity: item.quantity,
        unitPriceSnapshot: item.unitPriceSnapshot,
        modifierTotalSnapshot: modifierTotal,
        lineTotal: total,
        currencyCode: item.currencyCode,
        chargeStatus: 'CHARGED',
        sortOrder,
      };
    });
    return { subtotal, lineData };
  }

  /**
   * Ensure a payable Bill exists for a station direct counter OutsideOrder
   * (BAR_COUNTER) when direct station billing/collection is enabled.
   */
}
