import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

type Issue = {
  date: string;
  branch: string;
  code: string;
  bill: string | null;
  billId: string | null;
  orderId: string | null;
  itemId: string | null;
  employee: string | null;
  paymentId: string | null;
  expected: string;
  actual: string;
  difference: string;
};
type Report = {
  billed: string;
  settled: string;
  outstanding: string;
  folio: string;
  collected: string;
  cancelled: string;
  issueCount: number;
  issues: Issue[];
  billCount: number;
};

// Amounts are PostgreSQL numerics, converted to strings only at the API boundary.
// A bill is checked against its lines and settlements independently. Never sum
// the differences across those two checks, which may describe the same error.
export async function reconcile(
  tx: Prisma.TransactionClient,
  branches: string[],
  from: Date,
  to: Date,
  page = 1,
  audit = true,
) {
  if (!branches.length)
    throw new BadRequestException('Choose a restaurant with a branch.');
  const [report] = await tx.$queryRaw<Report[]>(Prisma.sql`
    WITH scope AS (
      SELECT id, name, timezone FROM branches WHERE id IN (${Prisma.join(branches.map((id) => Prisma.sql`${id}::uuid`))})
    ), sales AS (
      SELECT b.*, s.name AS branch FROM bills b JOIN scope s ON b.branch_id=s.id
      WHERE b.business_date BETWEEN ${from.toISOString().slice(0, 10)}::date AND ${to.toISOString().slice(0, 10)}::date
      AND b.status NOT IN ('CANCELLED','VOID','VOIDED','FAILED')
    ), items AS (
      SELECT i.*, s.name AS branch, m.employee_display_name AS employee,
        (i.unit_price_snapshot+coalesce((SELECT sum(price_delta_snapshot)
          FROM order_item_modifiers WHERE order_item_id=i.id),0))*i.quantity AS value,
        (i.cancelled_at IS NOT NULL OR i.state IN ('CANCELLED','VOIDED','CANNOT_PREPARE')) AS excluded
      FROM order_items i JOIN scope s ON s.id=i.branch_id JOIN orders o ON o.id=i.order_id
      JOIN tenant_staff_memberships m ON m.id=o.created_by_waiter_membership_id
      WHERE i.business_date BETWEEN ${from.toISOString().slice(0, 10)}::date AND ${to.toISOString().slice(0, 10)}::date
    ), lines AS (
      SELECT l.bill_id, sum(l.line_total) FILTER(WHERE l.charge_status='CHARGED') AS charged,
        sum(l.line_total) FILTER(WHERE l.charge_status='CANCELLED_NO_CHARGE') AS removed
      FROM bill_lines l JOIN sales b ON b.id=l.bill_id GROUP BY l.bill_id
    ), payments_in_scope AS (
      SELECT p.*,s.name AS branch,
        (p.status='SETTLED' OR (p.status='VERIFIED' AND p.method='TRANSFER')) AS settled
      FROM payments p JOIN scope s ON p.branch_id=s.id
      WHERE p.business_date BETWEEN ${from.toISOString().slice(0, 10)}::date AND ${to.toISOString().slice(0, 10)}::date OR EXISTS(SELECT 1 FROM sales WHERE id=p.bill_id)
    ), received AS (
      SELECT bill_id,sum(amount) AS paid, min(id::text) AS payment_id
      FROM payments_in_scope WHERE settled GROUP BY bill_id
    ), totals AS (
      SELECT b.*,coalesce(l.charged,0) AS charged,coalesce(l.removed,0) AS removed,
        coalesce(r.paid,0) AS paid,r.payment_id,coalesce(f.total_amount,0) AS posted
      FROM sales b LEFT JOIN lines l ON l.bill_id=b.id LEFT JOIN received r ON r.bill_id=b.id
      LEFT JOIN room_folio_charges f ON f.bill_id=b.id AND f.voided_at IS NULL
    ), close_payments AS (
      SELECT branch_id,business_date,coalesce(sum(amount) FILTER(WHERE method='CASH'),0) AS cash,
        coalesce(sum(amount) FILTER(WHERE method='TRANSFER'),0) AS transfer
      FROM payments_in_scope WHERE settled GROUP BY branch_id,business_date
    ), problems AS (
      SELECT b.business_date AS date,b.branch,v.code,b.bill_number AS bill,b.id AS "billId",
        null::uuid AS "orderId",null::uuid AS "itemId",null::text AS employee,b.payment_id AS "paymentId",
        v.expected,v.actual
      FROM totals b CROSS JOIN LATERAL (VALUES
        ('BILL_LINES',b.charged,b.total_amount),
        ('CANCELLED_LINES',b.removed,b.cancelled_amount),
        ('BILL_SUBTOTAL',b.subtotal_amount-b.cancelled_amount,b.total_amount),
        ('PAYMENT_BALANCE',b.amount_paid,b.paid),
        ('SETTLEMENT',b.total_amount,CASE WHEN b.status IN ('PAID','CLOSED') OR b.paid+b.posted>b.total_amount
          THEN b.paid+b.posted ELSE b.total_amount END)
      ) v(code,expected,actual) WHERE v.expected<>v.actual
      UNION ALL
      SELECT i.business_date,i.branch,CASE WHEN i.excluded THEN 'CANCELLED_CHARGE'
        WHEN i.state IN ('CANCELLATION_REQUESTED','CHANGE_REQUESTED') THEN 'PENDING_APPROVAL'
        WHEN l.id IS NULL THEN 'UNBILLED_ITEM' ELSE 'ITEM_PRICE' END,
        b.bill_number,b.id,i.order_id,i.id,i.employee,NULL,
        CASE WHEN i.excluded THEN 0 ELSE i.value END,coalesce(l.line_total,0)
      FROM items i LEFT JOIN bill_lines l ON l.order_item_id=i.id AND l.charge_status='CHARGED'
      LEFT JOIN sales b ON b.id=l.bill_id
      WHERE (i.excluded AND l.id IS NOT NULL) OR i.state IN ('CANCELLATION_REQUESTED','CHANGE_REQUESTED')
        OR (NOT i.excluded AND (l.line_total<>i.value OR b.id IS NULL)
          AND (i.state IN ('SERVED','COMPLETED') OR l.id IS NOT NULL OR EXISTS (
            SELECT 1 FROM sales bs WHERE bs.table_session_id=i.table_session_id
              OR bs.room_session_id=i.room_session_id OR bs.outside_order_id=i.outside_order_id)))
      UNION ALL
      SELECT p.business_date,p.branch,'PAYMENT_DATE_OR_BILL',b.bill_number,b.id,NULL,NULL,NULL,p.id::text,0,p.amount
      FROM payments_in_scope p LEFT JOIN sales b ON b.id=p.bill_id
      WHERE p.settled AND (b.id IS NULL OR b.business_date<>p.business_date OR p.branch_id<>b.branch_id)
      UNION ALL
      SELECT i.business_date,i.branch,'DUPLICATE_CHARGE',NULL,NULL,i.order_id,i.id,i.employee,NULL,
        i.value,sum(l.line_total)
      FROM items i JOIN bill_lines l ON l.order_item_id=i.id AND l.charge_status='CHARGED'
      GROUP BY i.id,i.business_date,i.branch,i.order_id,i.employee,i.value HAVING count(*)>1
      UNION ALL
      SELECT p.business_date,p.branch,'DUPLICATE_RECEIPT',b.bill_number,p.bill_id,NULL,NULL,NULL,p.id::text,0,p.amount
      FROM payments_in_scope p JOIN transfer_receipts proof ON proof.payment_id=p.id
      JOIN sales b ON b.id=p.bill_id
      WHERE p.settled AND EXISTS(SELECT 1 FROM transfer_receipts other
        JOIN payments duplicate ON duplicate.id=other.payment_id
        WHERE other.file_id=proof.file_id AND duplicate.id<>p.id AND duplicate.tenant_id=p.tenant_id
          AND duplicate.status IN ('SETTLED','VERIFIED'))
      UNION ALL
      SELECT i.business_date,i.branch,'INVENTORY_REVERSAL',NULL,NULL,i.order_id,i.id,i.employee,NULL,0,0
      FROM items i WHERE i.excluded AND EXISTS (SELECT 1 FROM inventory_ledger_entries e
        WHERE e.order_item_id=i.id AND e.entry_type IN ('SALE_DEPLETE','REVERSAL')
        GROUP BY e.ingredient_id,e.location_id HAVING sum(e.quantity_delta)<>0)
      UNION ALL
      SELECT c.business_date,s.name,v.code,NULL,NULL,NULL,NULL,NULL,NULL,v.expected,v.actual
      FROM operational_daily_closes c JOIN scope s ON s.id=c.branch_id
      LEFT JOIN close_payments cp ON cp.branch_id=c.branch_id AND cp.business_date=c.business_date
      CROSS JOIN LATERAL (VALUES
        ('SAVED_CASH',coalesce(cp.cash,0),c.cash_sales),
        ('SAVED_TRANSFER',coalesce(cp.transfer,0),c.verified_transfer_sales)
      ) v(code,expected,actual)
      WHERE ${audit} AND c.status='LOCKED' AND c.business_date BETWEEN ${from.toISOString().slice(0, 10)}::date AND ${to.toISOString().slice(0, 10)}::date
        AND v.expected<>v.actual
      UNION ALL
      SELECT c.business_date,s.name,'SAVED_CLOSE',NULL,NULL,NULL,NULL,NULL,NULL,
        coalesce((SELECT sum(b.total_amount) FROM sales b WHERE b.branch_id=c.branch_id AND b.business_date=c.business_date),0),
        c.net_billed_sales
      FROM operational_daily_closes c JOIN scope s ON s.id=c.branch_id
      WHERE ${audit} AND c.status='LOCKED' AND c.business_date BETWEEN ${from.toISOString().slice(0, 10)}::date AND ${to.toISOString().slice(0, 10)}::date
        AND c.net_billed_sales<>coalesce((SELECT sum(b.total_amount) FROM sales b WHERE b.branch_id=c.branch_id AND b.business_date=c.business_date),0)
    )
    SELECT count(*)::int AS "billCount",coalesce(sum(total_amount),0)::text AS billed,
      coalesce(sum(paid),0)::text AS settled,coalesce(sum(posted),0)::text AS folio,
      coalesce(sum(greatest(0,total_amount-paid-posted)),0)::text AS outstanding,
      (SELECT coalesce(sum(value),0)::text FROM items WHERE state='CANCELLED' OR cancelled_at IS NOT NULL) AS cancelled,
      (SELECT coalesce(sum(p.amount),0)::text FROM payments p JOIN scope s ON s.id=p.branch_id
        WHERE ${audit} AND (p.status='SETTLED' OR (p.status='VERIFIED' AND p.method='TRANSFER'))
        AND (coalesce(p.collected_at,p.settled_at,p.verified_at,p.initiated_at) AT TIME ZONE s.timezone)::date
          BETWEEN ${from.toISOString().slice(0, 10)}::date AND ${to.toISOString().slice(0, 10)}::date) AS collected,
      (SELECT count(*)::int FROM problems) AS "issueCount",
      (SELECT coalesce(jsonb_agg(x),'[]'::jsonb) FROM (
        SELECT date,branch,code,bill,"billId","orderId","itemId",employee,"paymentId",
          expected::text,actual::text,(actual-expected)::text AS difference FROM problems
        ORDER BY date DESC,branch,bill,code,"itemId","paymentId" LIMIT 25 OFFSET ${(page - 1) * 25}
      ) x) AS issues FROM totals
  `);
  return {
    ...report,
    page,
    totalPages: Math.max(1, Math.ceil(report.issueCount / 25)),
  };
}

export async function auditRange(
  db: PrismaService,
  userId: string,
  tenantId: string,
  branchId: string | undefined,
  from: string,
  to: string,
  pageRaw?: string,
) {
  const dates = [from, to].map((value) => {
    const d = new Date(value + 'T00:00:00Z');
    if (!Number.isFinite(+d) || d.toISOString().slice(0, 10) !== value)
      throw new BadRequestException('Invalid audit date.');
    return d;
  });
  const page = Number(pageRaw ?? 1);
  if (
    +dates[0] > +dates[1] ||
    +dates[1] - +dates[0] > 91 * 86400000 ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000
  )
    throw new BadRequestException('Select up to 92 days and a valid page.');
  if (!tenantId) throw new ForbiddenException();
  const branches = await db.branch.findMany({
    where: { tenantId, id: branchId },
    select: { id: true },
  });
  const data = await reconcile(
    db,
    branches.map((b) => b.id),
    dates[0],
    dates[1],
    page,
  );
  await db.auditEvent.create({
    data: {
      tenantId,
      branchId,
      actorUserId: userId,
      entityType: 'FINANCIAL_AUDIT',
      action: 'FINANCIAL_AUDIT_VIEWED',
      metadataJson: { from, to, page },
    },
  });
  const scope = { tenantId, branchId: { in: branches.map((b) => b.id) } };
  const billIds = data.issues.flatMap((i) => (i.billId ? [i.billId] : []));
  const itemIds = data.issues.flatMap((i) => (i.itemId ? [i.itemId] : []));
  const [payments, items] = await Promise.all([
    db.payment.findMany({
      where: { ...scope, billId: { in: billIds } },
      select: {
        id: true,
        billId: true,
        method: true,
        amount: true,
        status: true,
        collectedAt: true,
        collector: { select: { employeeDisplayName: true } },
      },
      orderBy: [{ initiatedAt: 'asc' }, { id: 'asc' }],
    }),
    db.orderItem.findMany({
      where: { ...scope, id: { in: itemIds } },
      select: {
        id: true,
        itemNameSnapshot: true,
        quantity: true,
        cancellationReason: true,
        cancelledAt: true,
        cancelledBy: { select: { employeeDisplayName: true } },
        cancellationRequests: {
          where: { status: 'APPROVED' },
          orderBy: { decidedAt: 'desc' },
          take: 1,
          select: {
            decidedAt: true,
            decidedBy: { select: { employeeDisplayName: true } },
          },
        },
      },
    }),
  ]);
  return {
    data: {
      ...data,
      issues: data.issues.map((issue) => ({
        ...issue,
        payments: payments.filter((payment) => payment.billId === issue.billId),
        item: items.find((item) => item.id === issue.itemId) ?? null,
      })),
    },
  };
}
