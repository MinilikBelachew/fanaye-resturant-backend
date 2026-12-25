import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export function requirePortions(quantity: number | undefined): number {
  if (
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 2147483647
  ) {
    throw new BadRequestException('Quantity must be a positive whole number.');
  }
  return quantity;
}

// ---------------------------------------------------------------------------
// Flow 3: Butchery Cash Drawer & Handover to Manager / Owner
// ---------------------------------------------------------------------------

export function formatHandoverRow(h: {
  id: string;
  businessDate: Date;
  amount: Prisma.Decimal | number | string;
  note: string | null;
  status: string;
  handedOverAt: Date;
  confirmedAt: Date | null;
  handedOverBy: { employeeDisplayName: string } | null;
  receivedBy: { employeeDisplayName: string } | null;
}) {
  return {
    id: h.id,
    businessDate: h.businessDate.toISOString().slice(0, 10),
    amount: Math.round(Number(h.amount || 0) * 100) / 100,
    note: h.note,
    status: h.status,
    handedOverByName: h.handedOverBy?.employeeDisplayName ?? null,
    receivedByName: h.receivedBy?.employeeDisplayName ?? null,
    handedOverAt: h.handedOverAt.toISOString(),
    confirmedAt: h.confirmedAt ? h.confirmedAt.toISOString() : null,
  };
}
