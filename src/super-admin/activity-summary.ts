import { Prisma } from '@prisma/client';

interface DailyActivity {
  date: string;
  tenantId: string;
  tenantName: string;
  branchId: string;
  branchName: string;
  totalGmv: number;
  billsCount: number;
  paidBillsCount: number;
  cashSales: number;
  digitalSales: number;
  ordersCount: number;
  tableSessionsCount: number;
  openSessions: number;
  shiftsCount: number;
  openShifts: number;
  cashDropsTotal: number;
  expensesTotal: number;
  dailyCloseStatus: string;
  cashVariance: number;
}

/** Each source is grouped before combining it with the others. This prevents
 * one-to-many joins and movement page limits from changing financial totals. */
export async function activitySummary(
  db: Prisma.TransactionClient,
  scope: { tenantId?: string; branchId?: string },
  start: Date,
  end: Date,
) {
  const filter = Prisma.sql`business_date BETWEEN ${start.toISOString().slice(0, 10)}::date AND ${end.toISOString().slice(0, 10)}::date
   ${scope.tenantId ? Prisma.sql`AND tenant_id=${scope.tenantId}::uuid` : Prisma.empty}
   ${scope.branchId ? Prisma.sql`AND branch_id=${scope.branchId}::uuid` : Prisma.empty}`;
  const rows = await db.$queryRaw<DailyActivity[]>(Prisma.sql`
 WITH totals AS (
   SELECT tenant_id,branch_id,business_date,'bill' AS kind,count(*) AS n,
          count(*) FILTER (WHERE paid_at IS NOT NULL OR status IN ('PAID','SETTLED','CLOSED')) AS flagged,
          sum(total_amount) AS amount
   FROM bills WHERE ${filter} AND status<>'CANCELLED' GROUP BY 1,2,3
   UNION ALL
   SELECT tenant_id,branch_id,business_date,CASE WHEN method='CASH' THEN 'cash' ELSE 'digital' END,0,0,sum(amount)
   FROM payments WHERE ${filter} AND status<>'CANCELLED' GROUP BY 1,2,3,4
   UNION ALL
   SELECT tenant_id,branch_id,business_date,'session',count(*),count(*) FILTER (WHERE closed_at IS NULL AND status<>'CLOSED'),0
   FROM table_sessions WHERE ${filter} GROUP BY 1,2,3
   UNION ALL
   SELECT tenant_id,branch_id,business_date,'order',count(*),0,0
   FROM orders WHERE ${filter} GROUP BY 1,2,3
   UNION ALL
   SELECT tenant_id,branch_id,business_date,'shift',count(*),count(*) FILTER (WHERE state='OPEN'),0
   FROM shift_sessions WHERE ${filter} GROUP BY 1,2,3
   UNION ALL
   SELECT tenant_id,branch_id,business_date,'drop',0,0,sum(coalesce(counted_amount,declared_amount))
   FROM cash_drops WHERE ${filter} GROUP BY 1,2,3
   UNION ALL
   SELECT tenant_id,branch_id,business_date,'expense',0,0,sum(amount) FILTER (WHERE direction='EXPENSE')
   FROM manual_finance_entries WHERE ${filter} AND status<>'VOID' GROUP BY 1,2,3
   UNION ALL
   SELECT tenant_id,branch_id,business_date,'close',0,0,0 FROM operational_daily_closes WHERE ${filter}
 )
 SELECT to_char(a.business_date,'YYYY-MM-DD') AS date, a.tenant_id AS "tenantId", a.branch_id AS "branchId",
   coalesce(nullif(t.display_name,''),t.legal_name,'Tenant') AS "tenantName", b.name AS "branchName",
   coalesce(sum(amount) FILTER (WHERE kind='bill'),0)::float8 AS "totalGmv",
   coalesce(sum(n) FILTER (WHERE kind='bill'),0)::int AS "billsCount",
   coalesce(sum(flagged) FILTER (WHERE kind='bill'),0)::int AS "paidBillsCount",
   coalesce(sum(amount) FILTER (WHERE kind='cash'),0)::float8 AS "cashSales",
   coalesce(sum(amount) FILTER (WHERE kind='digital'),0)::float8 AS "digitalSales",
   coalesce(sum(n) FILTER (WHERE kind='order'),0)::int AS "ordersCount",
   coalesce(sum(n) FILTER (WHERE kind='session'),0)::int AS "tableSessionsCount",
   coalesce(sum(flagged) FILTER (WHERE kind='session'),0)::int AS "openSessions",
   coalesce(sum(n) FILTER (WHERE kind='shift'),0)::int AS "shiftsCount",
   coalesce(sum(flagged) FILTER (WHERE kind='shift'),0)::int AS "openShifts",
   coalesce(sum(amount) FILTER (WHERE kind='drop'),0)::float8 AS "cashDropsTotal",
   coalesce(sum(amount) FILTER (WHERE kind='expense'),0)::float8 AS "expensesTotal",
   coalesce(c.status,'OPEN') AS "dailyCloseStatus", coalesce(c.cashier_variance,0)::float8 AS "cashVariance"
 FROM totals a JOIN branches b ON b.id=a.branch_id AND b.tenant_id=a.tenant_id
 JOIN tenants t ON t.id=a.tenant_id
 LEFT JOIN operational_daily_closes c ON c.branch_id=a.branch_id AND c.business_date=a.business_date AND c.tenant_id=a.tenant_id
 GROUP BY a.tenant_id,a.branch_id,a.business_date,t.id,b.id,c.id
 ORDER BY a.business_date DESC,b.name,a.branch_id`);

  const sum = (
    field: keyof Omit<
      DailyActivity,
      | 'date'
      | 'tenantId'
      | 'tenantName'
      | 'branchId'
      | 'branchName'
      | 'dailyCloseStatus'
    >,
  ) =>
    rows
      .reduce((total, row) => total.plus(row[field]), new Prisma.Decimal(0))
      .toNumber();
  const totalGmv = sum('totalGmv');
  const totalBills = sum('billsCount');
  const paidBills = sum('paidBillsCount');
  const gmvByBranch = new Map<string, Prisma.Decimal>();
  for (const row of rows)
    gmvByBranch.set(
      row.branchId,
      (gmvByBranch.get(row.branchId) ?? new Prisma.Decimal(0)).plus(
        row.totalGmv,
      ),
    );
  return {
    dailyBreakdown: rows.map((row) => {
      const day: Partial<DailyActivity> = { ...row };
      delete day.openSessions;
      delete day.openShifts;
      return day as Omit<DailyActivity, 'openSessions' | 'openShifts'>;
    }),
    gmvByBranch,
    totals: {
      totalGmv,
      avgDailyGmv: Math.round(
        totalGmv / (new Set(rows.map((r) => r.date)).size || 1),
      ),
      cashVolume: sum('cashSales'),
      digitalVolume: sum('digitalSales'),
      totalBills,
      paidBills,
      unpaidBills: totalBills - paidBills,
      totalOrders: sum('ordersCount'),
      totalTableSessions: sum('tableSessionsCount'),
      openTableSessionsCount: sum('openSessions'),
      activeStaffShiftsCount: sum('openShifts'),
      totalStaffShiftsCount: sum('shiftsCount'),
      cashDropsVolume: sum('cashDropsTotal'),
      expensesVolume: sum('expensesTotal'),
    },
  };
}
