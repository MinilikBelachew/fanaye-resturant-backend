import { Prisma } from '@prisma/client';

/**
 * Formats a table display string cleanly, appending the customer/tab label when set.
 * Single-session tables without a label keep their existing compact number/name.
 */
export function formatTableSessionDisplayName(
  table: { displayNumber?: string | null; displayName: string },
  customerName?: string | null,
  prefixTableWord = false,
): string {
  const base =
    table.displayNumber ?? table.displayName.replace(/^Table\s+/i, '');
  const root = prefixTableWord ? `Table ${base}` : base;
  const label = customerName?.trim();
  return label ? `${root} · ${label}` : root;
}

/**
 * Generates "Customer 1", "Customer 2", ... without colliding with open or same-sitting labels.
 */
export function resolveNextAutoCustomerName(
  existingNames: Array<string | null | undefined>,
): string {
  const used = new Set<string>();
  let maxNumber = 0;
  for (const raw of existingNames) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    used.add(trimmed.toLowerCase());
    const match = /^customer\s+(\d+)$/i.exec(trimmed);
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxNumber) {
        maxNumber = n;
      }
    }
  }
  let next = Math.max(1, maxNumber + 1);
  while (used.has(`customer ${next}`)) {
    next += 1;
  }
  return `Customer ${next}`;
}

/**
 * Keeps DiningTable.status accurate whenever any session closes, moves, or merges:
 * stays OCCUPIED if any other unclosed session remains on that table.
 */
export async function syncDiningTableOccupancyTx(
  tx: Prisma.TransactionClient,
  tableId: string,
): Promise<boolean> {
  const remaining = await tx.tableSession.count({
    where: {
      tableId,
      closedAt: null,
      status: { not: 'CLOSED' },
    },
  });
  const occupied = remaining > 0;
  await tx.diningTable.update({
    where: { id: tableId },
    data: {
      status: occupied ? 'OCCUPIED' : 'AVAILABLE',
      version: { increment: 1 },
    },
  });
  return occupied;
}
