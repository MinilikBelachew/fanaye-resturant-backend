import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export type ButcherTicketSource = 'WAITER_TABLE' | 'CUSTOMER_WALKUP';

export async function isButcherTicketsEnabledForBranch(
  db: Tx | Prisma.TransactionClient,
  branchId: string,
): Promise<boolean> {
  const settings = await db.branchSettings.findUnique({
    where: { branchId },
    select: { butcherTicketsEnabled: true },
  });
  return Boolean(settings?.butcherTicketsEnabled);
}

export async function nextButcherTicketNumber(
  tx: Tx,
  args: {
    tenantId: string;
    branchId: string;
    businessDate: Date;
  },
): Promise<number> {
  const latest = await tx.butcherTicket.findFirst({
    where: {
      tenantId: args.tenantId,
      branchId: args.branchId,
      businessDate: args.businessDate,
    },
    orderBy: { ticketNumber: 'desc' },
    select: { ticketNumber: true },
  });
  return (latest?.ticketNumber ?? 0) + 1;
}

export async function createButcherTicketForOrderItem(
  tx: Tx,
  args: {
    tenantId: string;
    branchId: string;
    businessDate: Date;
    orderItemId: string;
    source: ButcherTicketSource;
    issuedByMembershipId?: string | null;
    issuedAt?: Date;
  },
) {
  const existing = await tx.butcherTicket.findUnique({
    where: { orderItemId: args.orderItemId },
    select: {
      id: true,
      ticketNumber: true,
      issuedAt: true,
      printedAt: true,
      source: true,
    },
  });
  if (existing) return existing;

  const ticketNumber = await nextButcherTicketNumber(tx, {
    tenantId: args.tenantId,
    branchId: args.branchId,
    businessDate: args.businessDate,
  });

  return tx.butcherTicket.create({
    data: {
      tenantId: args.tenantId,
      branchId: args.branchId,
      businessDate: args.businessDate,
      ticketNumber,
      orderItemId: args.orderItemId,
      source: args.source,
      issuedAt: args.issuedAt ?? new Date(),
      issuedByMembershipId: args.issuedByMembershipId ?? null,
    },
    select: {
      id: true,
      ticketNumber: true,
      issuedAt: true,
      printedAt: true,
      source: true,
    },
  });
}
