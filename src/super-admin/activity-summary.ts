import { Prisma } from '@prisma/client';

export interface DailyActivityRow {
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
  shiftsCount: number;
  cashDropsTotal: number;
  expensesTotal: number;
  dailyCloseStatus: string;
  cashVariance: number;
}

export interface DailyBreakdownQueryOptions {
  page?: number;
  limit?: number;
  search?: string;
  sortBy?: string;
  sortDir?: string;
}

interface BranchAggregateRow {
  branchId: string;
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
  activeDays: number;
  dailyRowsCount: number;
}

const DAILY_SORT_COLUMNS: Record<string, string> = {
  date: 'd."date"',
  branch: 'd."branchName"',
  gmv: 'd."totalGmv"',
  cashDigital: 'd."cashSales"',
  billsOrders: 'd."ordersCount"',
  dropsExpenses: 'd."cashDropsTotal"',
  dailyClose: 'd."dailyCloseStatus"',
};

function buildDailyCte(
  scope: { tenantId?: string; branchId?: string },
  start: Date,
  end: Date,
): Prisma.Sql {
  const startStr = start.toISOString().slice(0, 10);
  const endStr = end.toISOString().slice(0, 10);
  const filter = Prisma.sql`business_date BETWEEN ${startStr}::date AND ${endStr}::date
   ${scope.tenantId ? Prisma.sql`AND tenant_id=${scope.tenantId}::uuid` : Prisma.empty}
   ${scope.branchId ? Prisma.sql`AND branch_id=${scope.branchId}::uuid` : Prisma.empty}`;

  return Prisma.sql`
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
 ),
 daily AS (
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
 )`;
}

/** Each source is grouped before combining it with the others. This prevents
 * one-to-many joins and movement page limits from changing financial totals. */
export async function activitySummary(
  db: Prisma.TransactionClient,
  scope: { tenantId?: string; branchId?: string },
  start: Date,
  end: Date,
  dailyQuery?: DailyBreakdownQueryOptions,
) {
  const cte = buildDailyCte(scope, start, end);
  const search = dailyQuery?.search?.trim();
  const searchFilter = search
    ? Prisma.sql`WHERE (
        d."date" ILIKE ${`%${search}%`}
        OR d."tenantName" ILIKE ${`%${search}%`}
        OR d."branchName" ILIKE ${`%${search}%`}
        OR d."dailyCloseStatus" ILIKE ${`%${search}%`}
      )`
    : Prisma.empty;

  const limit = Math.max(1, Math.min(100, Number(dailyQuery?.limit) || 10));
  const requestedPage = Math.max(1, Number(dailyQuery?.page) || 1);
  const sortCol =
    (dailyQuery?.sortBy && DAILY_SORT_COLUMNS[dailyQuery.sortBy]) || 'd."date"';
  const sortDir = dailyQuery?.sortDir === 'asc' ? 'ASC' : 'DESC';

  const [branchAggRows, countRows] = await Promise.all([
    db.$queryRaw<BranchAggregateRow[]>(Prisma.sql`
      ${cte}
      SELECT d."branchId" AS "branchId",
        coalesce(sum(d."totalGmv"),0)::float8 AS "totalGmv",
        coalesce(sum(d."billsCount"),0)::int AS "billsCount",
        coalesce(sum(d."paidBillsCount"),0)::int AS "paidBillsCount",
        coalesce(sum(d."cashSales"),0)::float8 AS "cashSales",
        coalesce(sum(d."digitalSales"),0)::float8 AS "digitalSales",
        coalesce(sum(d."ordersCount"),0)::int AS "ordersCount",
        coalesce(sum(d."tableSessionsCount"),0)::int AS "tableSessionsCount",
        coalesce(sum(d."openSessions"),0)::int AS "openSessions",
        coalesce(sum(d."shiftsCount"),0)::int AS "shiftsCount",
        coalesce(sum(d."openShifts"),0)::int AS "openShifts",
        coalesce(sum(d."cashDropsTotal"),0)::float8 AS "cashDropsTotal",
        coalesce(sum(d."expensesTotal"),0)::float8 AS "expensesTotal",
        (SELECT count(DISTINCT "date")::int FROM daily) AS "activeDays",
        (SELECT count(*)::int FROM daily) AS "dailyRowsCount"
      FROM daily d
      GROUP BY d."branchId"
    `),
    db.$queryRaw<Array<{ total: number }>>(Prisma.sql`
      ${cte}
      SELECT count(*)::int AS total
      FROM daily d
      ${searchFilter}
    `),
  ]);

  const totalMatching = countRows[0]?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalMatching / limit));
  const safePage = Math.min(requestedPage, totalPages);
  const offset = (safePage - 1) * limit;

  const dailyBreakdown =
    totalMatching === 0
      ? []
      : await db.$queryRaw<DailyActivityRow[]>(Prisma.sql`
          ${cte}
          SELECT d."date", d."tenantId", d."branchId", d."tenantName", d."branchName",
            d."totalGmv", d."billsCount", d."paidBillsCount", d."cashSales", d."digitalSales",
            d."ordersCount", d."tableSessionsCount", d."shiftsCount", d."cashDropsTotal",
            d."expensesTotal", d."dailyCloseStatus", d."cashVariance"
          FROM daily d
          ${searchFilter}
          ORDER BY ${Prisma.raw(`${sortCol} ${sortDir}`)}, d."date" DESC, d."branchName" ASC, d."branchId" ASC
          LIMIT ${limit} OFFSET ${offset}
        `);

  const sumField = (
    field: keyof Omit<
      BranchAggregateRow,
      'branchId' | 'activeDays' | 'dailyRowsCount'
    >,
  ) =>
    branchAggRows
      .reduce((total, row) => total.plus(row[field]), new Prisma.Decimal(0))
      .toNumber();

  const totalGmv = sumField('totalGmv');
  const totalBills = sumField('billsCount');
  const paidBills = sumField('paidBillsCount');
  const activeDays = branchAggRows[0]?.activeDays || 1;
  const dailyRowsCount = branchAggRows[0]?.dailyRowsCount ?? 0;

  const gmvByBranch = new Map<string, Prisma.Decimal>();
  for (const row of branchAggRows) {
    gmvByBranch.set(row.branchId, new Prisma.Decimal(row.totalGmv));
  }

  return {
    dailyBreakdown,
    dailyPagination: {
      page: safePage,
      limit,
      total: totalMatching,
      totalPages,
    },
    gmvByBranch,
    totals: {
      totalGmv,
      avgDailyGmv: Math.round(totalGmv / activeDays),
      cashVolume: sumField('cashSales'),
      digitalVolume: sumField('digitalSales'),
      totalBills,
      paidBills,
      unpaidBills: totalBills - paidBills,
      totalOrders: sumField('ordersCount'),
      totalTableSessions: sumField('tableSessionsCount'),
      openTableSessionsCount: sumField('openSessions'),
      activeStaffShiftsCount: sumField('openShifts'),
      totalStaffShiftsCount: sumField('shiftsCount'),
      cashDropsVolume: sumField('cashDropsTotal'),
      expensesVolume: sumField('expensesTotal'),
      dailyRowsCount,
    },
  };
}
