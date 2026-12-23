import { Prisma } from '@prisma/client';

export interface PaymentRange {
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
  q?: string;
  after?: string;
  method?: string;
  sort?: string;
  dir?: string;
}

export function paymentScope(
  branch: string,
  range: PaymentRange = {},
  collector?: string,
) {
  const from = range.from?.trim().slice(0, 10);
  const to = (range.to || from)?.trim().slice(0, 10);
  const valid = /^\d{4}-\d{2}-\d{2}$/;
  return Prisma.sql`p.branch_id=${branch}::uuid AND p.status='SETTLED'
   ${collector ? Prisma.sql`AND p.collector_membership_id=${collector}::uuid` : Prisma.empty}
   ${from && to && valid.test(from) && valid.test(to) ? Prisma.sql`AND p.business_date BETWEEN ${from}::date AND ${to}::date` : Prisma.empty}
   ${range.method === 'CASH' ? Prisma.sql`AND p.method='CASH'` : range.method === 'DIGITAL' ? Prisma.sql`AND p.method<>'CASH'` : Prisma.empty}`;
}

// Multiple verification events are possible after a correction. Use the latest per payment.
const verification = Prisma.sql`LEFT JOIN LATERAL (
 SELECT metadata_json FROM audit_events a WHERE a.tenant_id=p.tenant_id AND a.branch_id=p.branch_id AND a.entity_type='PAYMENT'
   AND a.action='TRANSFER_PAYMENT_VERIFIED' AND a.entity_id=p.id AND p.method<>'CASH'
 ORDER BY a.occurred_at DESC,a.id DESC LIMIT 1
) v ON true`;

export function paymentBuckets(branch: string, from: string, to: string) {
  return Prisma.sql`SELECT p.business_date::text AS "businessDate",p.method,p.transfer_channel AS "transferChannel",
 coalesce(nullif(trim(v.metadata_json->>'bank'),''),p.bank_provider) AS "bankProvider",
 date_trunc('hour',coalesce(p.settled_at,p.collected_at,p.verified_at)) AS "settledAt",
 sum(p.amount)::text amount,count(*)::int AS count
 FROM payments p ${verification}
 WHERE ${paymentScope(branch, { from, to })}
 GROUP BY 1,2,3,4,5`;
}

export function paymentPage(
  branch: string,
  range: PaymentRange,
  limit: number,
  page: number,
  collector?: string,
) {
  const q = range.q?.trim();
  const sort = new Map([
    ['amount', Prisma.sql`amount`],
    ['extraGap', Prisma.sql`gap`],
    ['method', Prisma.sql`(method,channel)`],
    ['bill', Prisma.sql`bill_number`],
    ['table', Prisma.sql`label`],
    ['waiter', Prisma.sql`employee_display_name`],
    ['date', Prisma.sql`settled_at`],
  ]).get(range.sort || '');
  const order = sort
    ? Prisma.sql`${sort} ${range.dir === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`}`
    : Prisma.sql`settled_at DESC`;
  const seek = range.after && !sort && page > 1;
  const details = q || ['table', 'bill', 'waiter'].includes(range.sort || '');
  return Prisma.sql`WITH payments_in_scope AS (
   SELECT p.id,p.amount,p.method,p.settled_at,coalesce(p.bank_provider,p.transfer_channel,'') channel,
    CASE WHEN trim(v.metadata_json->>'tipAmount') ~ '^[0-9]+([.][0-9]+)?$'
      THEN (v.metadata_json->>'tipAmount')::numeric ELSE 0 END gap
    ${
      details
        ? Prisma.sql`,b.bill_number,w.employee_display_name,
       coalesce(t.display_number,regexp_replace(t.display_name,'^Table +','','i'),'Room '||h.room_number,
       nullif(trim(o.customer_name),''),o.destination_name,'') label`
        : Prisma.empty
    }
   FROM payments p ${verification}
   ${
     details
       ? Prisma.sql`JOIN bills b ON b.id=p.bill_id
    JOIN tenant_staff_memberships w ON w.id=p.collector_membership_id
    LEFT JOIN table_sessions s ON s.id=b.table_session_id LEFT JOIN dining_tables t ON t.id=s.table_id
    LEFT JOIN room_sessions rs ON rs.id=b.room_session_id LEFT JOIN hotel_rooms h ON h.id=rs.hotel_room_id
    LEFT JOIN outside_orders o ON o.id=b.outside_order_id`
       : Prisma.empty
   }
   WHERE ${paymentScope(branch, range, collector)}
 ), matched AS (
   SELECT * FROM payments_in_scope
   ${
     q
       ? Prisma.sql`WHERE strpos(lower(bill_number),lower(${q}))>0 OR strpos(lower(employee_display_name),lower(${q}))>0
       OR strpos(lower(label),lower(${q}))>0`
       : Prisma.empty
   }
 ), anchor AS (
   SELECT coalesce(settled_at,'infinity'::timestamptz) stamp,id FROM matched WHERE id::text=${seek ? range.after : null}
 ), totals AS (
   SELECT count(*)::int total,coalesce(sum(amount),0)::text collected,
     coalesce(sum(amount) FILTER (WHERE method='CASH'),0)::text cash,
     coalesce(sum(amount) FILTER (WHERE method<>'CASH'),0)::text transfer,coalesce(sum(gap),0)::text gap
   FROM matched
 )
 SELECT totals.*,ARRAY(SELECT id FROM matched
   ${seek ? Prisma.sql`WHERE NOT EXISTS(SELECT FROM anchor) OR (coalesce(settled_at,'infinity'::timestamptz),id)<(SELECT stamp,id FROM anchor)` : Prisma.empty}
   ORDER BY ${order},id DESC
   LIMIT ${limit} OFFSET least(CASE WHEN EXISTS(SELECT FROM anchor) THEN 0 ELSE ${page - 1} END,greatest(0,(totals.total-1)/${limit}))*${limit}) ids FROM totals`;
}
