import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import * as zlib from 'zlib';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class TenantExporterService {
  private readonly logger = new Logger(TenantExporterService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Export 100% of a tenant's operational data into a compressed .sql.gz archive
   */
  async exportTenantData(tenantId: string): Promise<{
    filename: string;
    sqlGzBuffer: Buffer;
    totalTables: number;
    totalRows: number;
    tenantName: string;
    billsToday: number;
    revenueToday: number;
  }> {
    if (!UUID_REGEX.test((tenantId || '').trim())) {
      throw new BadRequestException('Invalid tenant ID format.');
    }

    // 1. Fetch Tenant entity
    const tenantRows: any[] = await this.prisma.$queryRawUnsafe(
      `SELECT * FROM public.tenants WHERE id = '${tenantId}'::uuid;`,
    );

    if (!tenantRows || tenantRows.length === 0) {
      throw new NotFoundException(`Tenant with ID ${tenantId} not found.`);
    }

    const tenant = tenantRows[0];
    const tenantName = (tenant.display_name || 'restaurant')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_');
    const dateStr = new Date().toISOString().split('T')[0];
    const timestampStr = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `backup_${tenantName}_${dateStr}_${timestampStr}.sql.gz`;

    const sqlChunks: string[] = [];
    let totalTables = 0;
    let totalRows = 0;

    sqlChunks.push(`-- =============================================================================`);
    sqlChunks.push(`-- RESTORCH AUTOMATED TENANT BACKUP ARCHIVE`);
    sqlChunks.push(`-- Tenant ID: ${tenantId}`);
    sqlChunks.push(`-- Tenant Name: ${tenant.display_name}`);
    sqlChunks.push(`-- Exported At: ${new Date().toISOString()}`);
    sqlChunks.push(`-- Engine: PostgreSQL`);
    sqlChunks.push(`-- Format: Gzipped SQL Insert Stream`);
    sqlChunks.push(`-- =============================================================================\n`);
    sqlChunks.push(`BEGIN;\n`);

    // Helper to format values for SQL
    const formatSqlValue = (val: any): string => {
      if (val === null || val === undefined) return 'NULL';
      if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
      if (typeof val === 'number') return String(val);
      if (typeof val === 'bigint') return String(val);
      if (val instanceof Date) return `'${val.toISOString()}'::timestamptz`;

      // Check if it's a Prisma.Decimal or any Decimal-like object
      if (
        typeof val === 'object' &&
        (typeof val.toNumber === 'function' ||
          typeof val.toFixed === 'function' ||
          (val.d !== undefined && val.e !== undefined && val.s !== undefined))
      ) {
        return String(val);
      }

      // Handle PostgreSQL native arrays (text[], int[], etc.)
      if (Array.isArray(val)) {
        if (val.length === 0) return "'{}'";
        // If elements are primitive strings, numbers, or booleans -> format as ARRAY[...]
        const isPrimitive = val.every((item) => ['string', 'number', 'boolean'].includes(typeof item));
        if (isPrimitive) {
          const formattedItems = val.map((item) => {
            if (typeof item === 'number' || typeof item === 'boolean') return String(item);
            return `'${String(item).replace(/'/g, "''")}'`;
          });
          return `ARRAY[${formattedItems.join(', ')}]`;
        }
      }

      if (typeof val === 'object') {
        const jsonStr = JSON.stringify(val).replace(/'/g, "''");
        return `'${jsonStr}'::jsonb`;
      }
      const strVal = String(val).replace(/'/g, "''");
      return `'${strVal}'`;
    };

    const appendTableInserts = (tableName: string, records: any[]) => {
      if (!records || records.length === 0) return;
      totalTables++;
      totalRows += records.length;

      sqlChunks.push(`-- Table: public."${tableName}" (${records.length} records)`);
      const columns = Object.keys(records[0]);
      const colList = columns.map((c) => `"${c}"`).join(', ');

      // Determine primary key / unique conflict target
      let conflictTarget = '"id"';
      if (!columns.includes('id')) {
        if (tableName === 'tenant_settings') {
          conflictTarget = '"tenant_id"';
        } else if (tableName === 'branch_settings') {
          conflictTarget = '"branch_id"';
        } else if (tableName === 'menu_item_period_assignments') {
          conflictTarget = '"menu_item_id", "menu_period_id"';
        } else if (tableName === 'role_permissions') {
          conflictTarget = '"role_id", "permission_id"';
        } else {
          // If no known ID column, fall back to plain INSERT without ON CONFLICT
          conflictTarget = '';
        }
      }

      for (const rec of records) {
        const valList = columns.map((c) => formatSqlValue(rec[c])).join(', ');
        if (conflictTarget) {
          const conflictCols = conflictTarget.replace(/"/g, '').split(',').map((s) => s.trim());
          const updateAssignments = columns
            .filter((c) => !conflictCols.includes(c))
            .map((c) => `"${c}" = EXCLUDED."${c}"`)
            .join(', ');

          if (updateAssignments.length > 0) {
            sqlChunks.push(
              `INSERT INTO public."${tableName}" (${colList}) VALUES (${valList}) ON CONFLICT (${conflictTarget}) DO UPDATE SET ${updateAssignments};`,
            );
          } else {
            sqlChunks.push(
              `INSERT INTO public."${tableName}" (${colList}) VALUES (${valList}) ON CONFLICT (${conflictTarget}) DO NOTHING;`,
            );
          }
        } else {
          sqlChunks.push(`INSERT INTO public."${tableName}" (${colList}) VALUES (${valList});`);
        }
      }
      sqlChunks.push('');
    };

    // 0. Export System Roles, Permissions & Subscription Plans (required by memberships & subscriptions)
    for (const sysTable of [
      'roles',
      'permissions',
      'role_permissions',
      'subscription_plans',
    ]) {
      try {
        const rows: any[] = await this.prisma.$queryRawUnsafe(
          `SELECT * FROM public."${sysTable}";`,
        );
        appendTableInserts(sysTable, rows);
      } catch (err: any) {
        this.logger.warn(`Could not export ${sysTable}: ${err.message}`);
      }
    }

    // 1. Export Tenant Master Row
    appendTableInserts('tenants', tenantRows);

    // 2. Export Files (dish images, staff photos, receipts) linked to this tenant
    try {
      const files: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT DISTINCT f.* FROM public.file f
        WHERE f.id IN (
          SELECT image_file_id FROM public.menu_items WHERE tenant_id = '${tenantId}'::uuid AND image_file_id IS NOT NULL
          UNION
          SELECT photo_id FROM public.app_users u JOIN public.tenant_staff_memberships tsm ON tsm.user_id = u.id WHERE tsm.tenant_id = '${tenantId}'::uuid AND photo_id IS NOT NULL
        );
      `);
      appendTableInserts('file', files);
    } catch (err: any) {
      this.logger.warn(`Could not export files: ${err.message}`);
    }

    // 3. Export Branches first (so app_users.preferred_branch_id FK is satisfied)
    try {
      const branches: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT * FROM public.branches WHERE tenant_id = '${tenantId}'::uuid;
      `);
      appendTableInserts('branches', branches);
    } catch (err: any) {
      this.logger.warn(`Could not export branches: ${err.message}`);
    }

    // 3. Export App Users & Credentials associated with this restaurant
    try {
      const users: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT DISTINCT u.* FROM public.app_users u
        JOIN public.tenant_staff_memberships tsm ON tsm.user_id = u.id
        WHERE tsm.tenant_id = '${tenantId}'::uuid;
      `);
      appendTableInserts('app_users', users);

      const credentials: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT DISTINCT c.* FROM public.user_credentials c
        JOIN public.tenant_staff_memberships tsm ON tsm.user_id = c.user_id
        WHERE tsm.tenant_id = '${tenantId}'::uuid;
      `);
      appendTableInserts('user_credentials', credentials);
    } catch (err: any) {
      this.logger.warn(`Could not export users/credentials: ${err.message}`);
    }

    // 4. Discover all tables in PostgreSQL having tenant_id (excluding branches which were exported above)
    const tenantTables: { table_name: string }[] = await this.prisma.$queryRawUnsafe(`
      SELECT table_name 
      FROM information_schema.columns 
      WHERE table_schema = 'public' 
        AND column_name = 'tenant_id'
        AND table_name NOT IN ('tenants', 'branches', 'sync_outbox')
      ORDER BY 
        CASE 
          WHEN table_name = 'tenant_settings' THEN 1
          WHEN table_name = 'tenant_entitlements' THEN 2
          WHEN table_name = 'tenant_staff_memberships' THEN 3
          WHEN table_name = 'branch_staff_assignments' THEN 4
          WHEN table_name = 'menus' THEN 5
          WHEN table_name = 'menu_categories' THEN 6
          WHEN table_name = 'preparation_stations' THEN 7
          WHEN table_name = 'menu_items' THEN 8
          WHEN table_name = 'dining_tables' THEN 9
          WHEN table_name = 'inventory_ingredients' THEN 10
          WHEN table_name = 'inventory_stock_balances' THEN 11
          WHEN table_name = 'inventory_recipes' THEN 12
          WHEN table_name = 'orders' THEN 13
          WHEN table_name = 'order_items' THEN 14
          WHEN table_name = 'bills' THEN 15
          WHEN table_name = 'bill_lines' THEN 16
          WHEN table_name = 'payments' THEN 17
          ELSE 50
        END,
        table_name ASC;
    `);

    // 5. Query each table's rows for this tenant
    for (const { table_name } of tenantTables) {
      try {
        const rows: any[] = await this.prisma.$queryRawUnsafe(
          `SELECT * FROM public."${table_name}" WHERE tenant_id = '${tenantId}'::uuid;`,
        );
        if (rows && rows.length > 0) {
          appendTableInserts(table_name, rows);
        }
      } catch (err: any) {
        this.logger.warn(`Skipping table ${table_name}: ${err.message}`);
      }
    }

    // 6. Export child tables without direct tenant_id column (lookup through parent)
    const childExports: Array<{ table: string; sql: string }> = [
      {
        table: 'menu_item_period_assignments',
        sql: `SELECT mipa.* FROM public.menu_item_period_assignments mipa JOIN public.menu_items mi ON mi.id = mipa.menu_item_id WHERE mi.tenant_id = '${tenantId}'::uuid;`,
      },
      {
        table: 'inventory_transfer_lines',
        sql: `SELECT l.* FROM public.inventory_transfer_lines l JOIN public.inventory_transfers t ON t.id = l.transfer_id WHERE t.tenant_id = '${tenantId}'::uuid;`,
      },
      {
        table: 'inventory_supply_request_lines',
        sql: `SELECT l.* FROM public.inventory_supply_request_lines l JOIN public.inventory_supply_requests r ON r.id = l.request_id WHERE r.tenant_id = '${tenantId}'::uuid;`,
      },
      {
        table: 'inventory_purchase_handover_lines',
        sql: `SELECT l.* FROM public.inventory_purchase_handover_lines l JOIN public.inventory_purchase_handovers h ON h.id = l.handover_id WHERE h.tenant_id = '${tenantId}'::uuid;`,
      },
      {
        table: 'inventory_production_inputs',
        sql: `SELECT i.* FROM public.inventory_production_inputs i JOIN public.inventory_production_batches b ON b.id = i.batch_id WHERE b.tenant_id = '${tenantId}'::uuid;`,
      },
    ];
    for (const child of childExports) {
      try {
        const rows: any[] = await this.prisma.$queryRawUnsafe(child.sql);
        if (rows && rows.length > 0) {
          appendTableInserts(child.table, rows);
        }
      } catch (err: any) {
        this.logger.warn(`Skipping child table ${child.table}: ${err.message}`);
      }
    }

    sqlChunks.push(`COMMIT;\n`);
    sqlChunks.push(`-- RESTORCH BACKUP COMPLETE: ${totalTables} tables, ${totalRows} rows.\n`);

    const rawSql = sqlChunks.join('\n');
    const sqlGzBuffer = zlib.gzipSync(Buffer.from(rawSql, 'utf-8'));

    // Today's summary stats
    let billsToday = 0;
    let revenueToday = 0;
    try {
      const stats: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT COUNT(*)::int as count, COALESCE(SUM(total_amount), 0)::numeric as revenue
        FROM public.bills 
        WHERE tenant_id = '${tenantId}'::uuid AND created_at >= CURRENT_DATE;
      `);
      if (stats && stats.length > 0) {
        billsToday = Number(stats[0].count) || 0;
        revenueToday = Number(stats[0].revenue) || 0;
      }
    } catch {
      // ignore
    }

    this.logger.log(
      `Exported tenant "${tenant.display_name}" (${tenantId}): ${totalTables} tables, ${totalRows} rows. Compressed size: ${(sqlGzBuffer.length / 1024).toFixed(1)} KB`,
    );

    return {
      filename,
      sqlGzBuffer,
      totalTables,
      totalRows,
      tenantName: tenant.display_name,
      billsToday,
      revenueToday,
    };
  }
}
