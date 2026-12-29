import { Prisma } from '@prisma/client';

interface Period {
 tenantId:string;
 branchIds:string[];
 includeTenantWidePayroll:boolean;
 includeWarehouseLedger:boolean;
}

interface LedgerGroup {
 branchId:string|null;
 day:string;
 entryType:string;
 locationId:string|null;
 vendorId:string|null;
 locationName:string|null;
 locationType:string|null;
 vendorName:string|null;
 amount:Prisma.Decimal;
 signedAmount:Prisma.Decimal;
 count:number;
}

interface ManualGroup {
 branchId:string;
 day:string;
 direction:string;
 amount:Prisma.Decimal;
 categoryId:string|null;
 code:string|null;
 name:string|null;
}

/** Group once per period. Branch rollups and the overall report share this snapshot. */
export async function loadSummaryData(
 db:Prisma.TransactionClient,scope:Period,from:Date,to:Date,ledgerFrom:Date,ledgerTo:Date,
 ledgerTypes:string[],payrollStatuses:string[],
){
 const {tenantId,branchIds,includeTenantWidePayroll,includeWarehouseLedger}=scope;
 const branches={in:branchIds};
 const range={tenantId,branchId:branches,businessDate:{gte:from,lte:to}};
 const dates=Prisma.sql`BETWEEN ${from.toISOString().slice(0,10)}::date AND ${to.toISOString().slice(0,10)}::date`;
 const bills=await db.bill.groupBy({
   by:['branchId','businessDate'],where:{...range,status:{notIn:['CANCELLED','FAILED','VOID','VOIDED']}},
   _count:true,_sum:{totalAmount:true}
 });
 const payments=await db.payment.groupBy({
   by:['method'],where:{...range,OR:[{method:'CASH',status:'SETTLED'},{method:'TRANSFER',status:{in:['SETTLED','VERIFIED']}}]},
   _sum:{amount:true}
 });
 const payrollRuns=await db.payrollRun.groupBy({
   by:['branchId','periodEnd'],where:{tenantId,status:{in:payrollStatuses},periodEnd:{gte:from,lte:to},
     ...(includeTenantWidePayroll?{OR:[{branchId:branches},{branchId:null}]}:{branchId:branches})},
   _count:true,_sum:{totalGross:true,totalTips:true,totalEmployerPension:true}
 });
 const manualEntries=await db.$queryRaw<ManualGroup[]>(Prisma.sql`
   SELECT e.branch_id AS "branchId",to_char(e.business_date,'YYYY-MM-DD') AS day,e.direction,
          sum(e.amount) AS amount,c.id AS "categoryId",c.name,c.code
   FROM manual_finance_entries e
   LEFT JOIN finance_categories c ON c.id=e.category_id AND c.tenant_id=e.tenant_id
   WHERE e.tenant_id=${tenantId}::uuid AND e.branch_id=ANY(${branchIds}::uuid[])
     AND e.business_date ${dates} AND e.status='POSTED'
   GROUP BY e.branch_id,e.business_date,e.direction,c.id`);
 // Costs use the original snapshot when present. Signed adjustments and absolute
 // consumption have different accounting rules, so keep both sums unrounded.
 const ledgerEntries=await db.$queryRaw<LedgerGroup[]>(Prisma.sql`
   WITH grouped AS (
     SELECT e.branch_id,to_char(e.created_at AT TIME ZONE 'Africa/Addis_Ababa','YYYY-MM-DD') AS day,
       e.entry_type, e.location_id,e.vendor_id,count(*)::int AS count,
       sum(abs(e.quantity_delta)*coalesce(e.unit_cost_snapshot,i.unit_cost,0)) AS amount,
       sum(e.quantity_delta*coalesce(e.unit_cost_snapshot,i.unit_cost,0)) AS signed
     FROM inventory_ledger_entries e
     JOIN inventory_ingredients i ON i.id=e.ingredient_id AND i.tenant_id=e.tenant_id
     WHERE e.tenant_id=${tenantId}::uuid
       AND (e.branch_id=ANY(${branchIds}::uuid[]) OR (${includeWarehouseLedger} AND e.branch_id IS NULL))
       AND e.created_at BETWEEN ${ledgerFrom} AND ${ledgerTo} AND e.entry_type IN (${Prisma.join(ledgerTypes)})
     GROUP BY 1,2,3,4,5
   )
   SELECT g.branch_id AS "branchId",g.day,g.entry_type AS "entryType",g.count,g.amount,g.signed AS "signedAmount",
     g.location_id AS "locationId",l.name AS "locationName",l.type AS "locationType",
     g.vendor_id AS "vendorId",v.name AS "vendorName"
   FROM grouped g
   LEFT JOIN inventory_locations l ON l.id=g.location_id AND l.tenant_id=${tenantId}::uuid
   LEFT JOIN vendors v ON v.id=g.vendor_id AND v.tenant_id=${tenantId}::uuid`);
 const stockBalances=await db.$queryRaw<Array<{locationId:string|null;locationName:string|null;locationType:string|null;amount:Prisma.Decimal}>>(Prisma.sql`
   SELECT s.location_id AS "locationId", l.name AS "locationName", l.type AS "locationType",
          sum(s.on_hand_qty*i.unit_cost) AS amount
   FROM inventory_stock_balances s
   JOIN inventory_ingredients i ON i.id=s.ingredient_id AND i.tenant_id=s.tenant_id
   LEFT JOIN inventory_locations l ON l.id=s.location_id AND l.tenant_id=s.tenant_id
   WHERE s.tenant_id=${tenantId}::uuid AND (${includeWarehouseLedger} OR s.branch_id=ANY(${branchIds}::uuid[]))
   GROUP BY s.location_id,l.id`);
 const [cancelled]=await db.$queryRaw<Array<{amount:Prisma.Decimal}>>(Prisma.sql`
   SELECT coalesce(sum(i.quantity*(i.unit_price_snapshot+coalesce((
     SELECT sum(m.price_delta_snapshot) FROM order_item_modifiers m WHERE m.order_item_id=i.id
   ),0))),0) AS amount
   FROM order_items i WHERE i.tenant_id=${tenantId}::uuid AND i.branch_id=ANY(${branchIds}::uuid[])
     AND i.business_date ${dates} AND (i.state='CANCELLED' OR i.cancelled_at IS NOT NULL)`);
 const branchNames=await db.branch.findMany({where:{tenantId,id:branches},select:{id:true,name:true},orderBy:{name:'asc'}});
 return {bills,payments,payrollRuns,manualEntries,ledgerEntries,stockBalances,cancelled,branchNames};
}
