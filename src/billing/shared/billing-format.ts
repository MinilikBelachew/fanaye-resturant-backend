import { Prisma } from '@prisma/client';
import { BillDto, PaymentDto } from '../dto/billing-response.dto';

export function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

export function lineTotal(item: {
  quantity: number;
  unitPriceSnapshot: Prisma.Decimal;
  modifiers: Array<{ priceDeltaSnapshot: Prisma.Decimal }>;
}): Prisma.Decimal {
  const modifiers = item.modifiers.reduce(
    (sum, entry) => sum.plus(entry.priceDeltaSnapshot),
    new Prisma.Decimal(0),
  );
  return new Prisma.Decimal(item.unitPriceSnapshot)
    .plus(modifiers)
    .mul(item.quantity);
}

export function localYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

export function toBillDto(
  bill: {
    id: string;
    tableSessionId: string | null;
    roomSessionId?: string | null;
    outsideOrderId?: string | null;
    billNumber: string;
    status: string;
    currencyCode: string;
    subtotalAmount: Prisma.Decimal;
    totalAmount: Prisma.Decimal;
    amountPaid: Prisma.Decimal;
    generatedAt: Date;
    paidAt: Date | null;
    version: number;
    creditStatus?: string;
    creditCustomerId?: string | null;
    creditCustomer?: {
      id: string;
      name: string;
      phone: string;
      tinNumber: string | null;
    } | null;
    tenant?: {
      displayName: string;
      entitlements?: Array<{ entitlementKey: string; valueJson: unknown }>;
    } | null;
    branch?: { name: string } | null;
    generatedBy?: {
      employeeDisplayName?: string;
      user?: { displayName?: string };
    } | null;
    lines: Array<{
      id: string;
      orderItemId: string | null;
      itemNameSnapshot: string;
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal;
      lineTotal: Prisma.Decimal;
      chargeStatus: string;
      orderItem?: { version?: number | null } | null;
    }>;
  },
  isVip = false,
): BillDto {
  const profileRow = bill.tenant?.entitlements?.find(
    (e) => e.entitlementKey === 'TENANT_PROFILE',
  );
  const profile = (profileRow?.valueJson as any) || {};

  return {
    billId: bill.id,
    tableSessionId: bill.tableSessionId,
    roomSessionId: bill.roomSessionId ?? null,
    outsideOrderId: bill.outsideOrderId ?? null,
    billNumber: bill.billNumber,
    isVip,
    status: bill.status,
    currencyCode: bill.currencyCode,
    restaurantName: bill.tenant?.displayName,
    branchName: bill.branch?.name,
    address: profile.address ?? null,
    phone: profile.contactPhone ?? null,
    cashierName: bill.generatedBy?.employeeDisplayName || bill.generatedBy?.user?.displayName || null,
    subtotal: money(bill.subtotalAmount),
    total: money(bill.totalAmount),
    amountPaid: money(bill.amountPaid),
    creditStatus: bill.creditStatus ?? 'NONE',
    creditCustomerId: bill.creditCustomerId ?? bill.creditCustomer?.id ?? null,
    creditCustomerName: bill.creditCustomer?.name ?? null,
    creditCustomerPhone: bill.creditCustomer?.phone ?? null,
    creditCustomerTin: bill.creditCustomer?.tinNumber ?? null,
    generatedAt: bill.generatedAt,
    paidAt: bill.paidAt,
    version: bill.version,
    lines: bill.lines.map((line) => ({
      billLineId: line.id,
      orderItemId: line.orderItemId,
      orderItemVersion: line.orderItem?.version ?? null,
      itemName: line.itemNameSnapshot,
      quantity: line.quantity,
      unitPrice: money(line.unitPriceSnapshot),
      lineTotal: money(line.lineTotal),
      chargeStatus: line.chargeStatus,
    })),
  };
}

export function toPaymentDto(payment: {
  id: string;
  method: string;
  status: string;
  amount: Prisma.Decimal;
  currencyCode: string;
  transferChannel: string | null;
  collectorMembershipId: string;
  collectedAt: Date | null;
  verifiedAt: Date | null;
  settledAt: Date | null;
}): PaymentDto {
  return {
    paymentId: payment.id,
    method: payment.method,
    status: payment.status,
    amount: money(payment.amount),
    currencyCode: payment.currencyCode,
    transferChannel: payment.transferChannel,
    collectorMembershipId: payment.collectorMembershipId,
    collectedAt: payment.collectedAt,
    verifiedAt: payment.verifiedAt,
    settledAt: payment.settledAt,
  };
}
