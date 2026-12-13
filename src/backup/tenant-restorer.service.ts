import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import * as zlib from 'zlib';
import {
  SYSTEM_PERMISSIONS,
  SYSTEM_ROLES,
  SYSTEM_ROLE_PERMISSIONS,
} from './system-roles.constants';

@Injectable()
export class TenantRestorerService {
  private readonly logger = new Logger(TenantRestorerService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Restore a tenant's database records from a .sql.gz or .sql archive
   */
  async restoreFromArchive(
    archiveBuffer: Buffer,
    expectedTenantId?: string,
  ): Promise<{
    tenantId: string;
    tenantName: string;
    statementsCount: number;
    success: boolean;
  }> {
    if (!archiveBuffer || archiveBuffer.length === 0) {
      throw new BadRequestException('Empty backup archive uploaded.');
    }

    let sqlString = '';
    // Check gzip magic bytes (0x1f 0x8b)
    if (archiveBuffer[0] === 0x1f && archiveBuffer[1] === 0x8b) {
      try {
        sqlString = zlib.gunzipSync(archiveBuffer).toString('utf-8');
      } catch (err: any) {
        throw new BadRequestException(`Failed to decompress backup archive: ${err.message}`);
      }
    } else {
      sqlString = archiveBuffer.toString('utf-8');
    }

    if (!sqlString.includes('RESTORCH AUTOMATED TENANT BACKUP ARCHIVE')) {
      throw new BadRequestException(
        'Invalid backup file. The uploaded file is not a verified Restorch tenant archive.',
      );
    }

    // Extract tenant ID and Name from header comment
    const tenantIdMatch = sqlString.match(/-- Tenant ID: ([a-f0-9-]+)/i);
    const tenantNameMatch = sqlString.match(/-- Tenant Name: (.+)/i);

    const archiveTenantId = tenantIdMatch ? tenantIdMatch[1].trim() : '';
    const archiveTenantName = tenantNameMatch ? tenantNameMatch[1].trim() : 'Restored Tenant';

    if (!archiveTenantId) {
      throw new BadRequestException('Backup archive is missing a valid Tenant ID header.');
    }

    // Safety check: If restoring as a specific tenant, ensure the archive matches
    if (expectedTenantId && expectedTenantId !== archiveTenantId) {
      throw new BadRequestException(
        `Archive belongs to tenant ID ${archiveTenantId}, which does not match your active restaurant ID.`,
      );
    }

    this.logger.log(
      `Restoring tenant "${archiveTenantName}" (${archiveTenantId}) from verified backup archive...`,
    );

    // Split SQL statements safely, respecting single-quoted strings and '--' comments
    const statements = splitPostgresStatements(sqlString);

    // Execute in PostgreSQL transaction with statement timeout
    let appliedCount = 0;
    let skippedCount = 0;
    const skippedTables = new Set<string>();
    const strippedColumnsByTable = new Map<string, Set<string>>();

    try {
      await this.prisma.$transaction(
        async (tx) => {
          // Disable all foreign key triggers and constraint checks for this transaction only.
          // Using SET LOCAL avoids needing a `finally` query that would mask real errors with 25P02.
          await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica';`);

          const localColumnsByTable = await this.loadLocalColumnsByTable(tx);

          for (const stmt of statements) {
            const adapted = adaptStatementToLocalSchema(
              stmt,
              localColumnsByTable,
              skippedTables,
              strippedColumnsByTable,
            );
            if (!adapted) {
              skippedCount++;
              continue;
            }
            try {
              await tx.$executeRawUnsafe(adapted);
              appliedCount++;
            } catch (stmtErr: any) {
              this.logger.error(
                `Failed statement during restore: ${adapted.slice(0, 300)} — ${stmtErr.message}`,
              );
              throw stmtErr;
            }
          }
        },
        { timeout: 120000 }, // 120s timeout for large restores
      );

      if (skippedTables.size > 0) {
        this.logger.warn(
          `Skipped ${skippedCount} statements for tables not present in local schema: ${Array.from(skippedTables).join(', ')}`,
        );
      }
      if (strippedColumnsByTable.size > 0) {
        const summary = Array.from(strippedColumnsByTable.entries())
          .map(([t, cols]) => `${t}(${Array.from(cols).join(',')})`)
          .join('; ');
        this.logger.warn(
          `Stripped newer Cloud columns not present in local schema: ${summary}`,
        );
      }

      await this.syncPublicSequences();
      await this.ensureSystemRolesAndPermissions();

      this.logger.log(
        `Successfully restored tenant "${archiveTenantName}" (${archiveTenantId}) with ${appliedCount} SQL statements (${skippedCount} skipped).`,
      );

      return {
        tenantId: archiveTenantId,
        tenantName: archiveTenantName,
        statementsCount: appliedCount,
        success: true,
      };
    } catch (err: any) {
      this.logger.error(`Restoration failed: ${err.message}`, err.stack);
      throw new BadRequestException(`Database restore failed: ${err.message}`);
    }
  }

  /**
   * Preview an archive's metadata and table contents before executing import
   */
  previewArchive(
    archiveBuffer: Buffer,
    expectedTenantId?: string,
  ): {
    valid: boolean;
    tenantId: string;
    tenantName: string;
    exportedAt: string;
    fileSizeKb: number;
    tables: { tableName: string; recordsCount: number }[];
    totalRecords: number;
    totalStatements: number;
    isTenantMatch: boolean;
  } {
    if (!archiveBuffer || archiveBuffer.length === 0) {
      throw new BadRequestException('Empty backup archive uploaded.');
    }

    let sqlString = '';
    // Check gzip magic bytes (0x1f 0x8b)
    if (archiveBuffer[0] === 0x1f && archiveBuffer[1] === 0x8b) {
      try {
        sqlString = zlib.gunzipSync(archiveBuffer).toString('utf-8');
      } catch (err: any) {
        throw new BadRequestException(`Failed to decompress backup archive: ${err.message}`);
      }
    } else {
      sqlString = archiveBuffer.toString('utf-8');
    }

    if (!sqlString.includes('RESTORCH AUTOMATED TENANT BACKUP ARCHIVE')) {
      throw new BadRequestException(
        'Invalid backup file. The uploaded file is not a verified Restorch tenant archive.',
      );
    }

    const tenantIdMatch = sqlString.match(/-- Tenant ID: ([a-f0-9-]+)/i);
    const tenantNameMatch = sqlString.match(/-- Tenant Name: (.+)/i);
    const exportedAtMatch = sqlString.match(/-- Exported At: (.+)/i);

    const archiveTenantId = tenantIdMatch ? tenantIdMatch[1].trim() : '';
    const archiveTenantName = tenantNameMatch ? tenantNameMatch[1].trim() : 'Restored Tenant';
    const exportedAt = exportedAtMatch ? exportedAtMatch[1].trim() : new Date().toISOString();

    const tableMatches = [...sqlString.matchAll(/-- Table: public\."([^"]+)" \((\d+) records\)/g)];
    const tables = tableMatches.map((m) => ({
      tableName: m[1],
      recordsCount: parseInt(m[2], 10),
    }));

    const totalRecords = tables.reduce((acc, t) => acc + t.recordsCount, 0);
    const statementsCount = (sqlString.match(/;\s*$/gm) || []).length;
    const isTenantMatch = expectedTenantId ? expectedTenantId === archiveTenantId : true;

    return {
      valid: true,
      tenantId: archiveTenantId,
      tenantName: archiveTenantName,
      exportedAt,
      fileSizeKb: Math.round(archiveBuffer.length / 1024),
      tables,
      totalRecords,
      totalStatements: statementsCount,
      isTenantMatch,
    };
  }

  private async loadLocalColumnsByTable(
    tx: any,
  ): Promise<Map<string, Set<string>>> {
    const rows: { table_name: string; column_name: string }[] =
      await tx.$queryRawUnsafe(`
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = 'public';
      `);
    const map = new Map<string, Set<string>>();
    for (const row of rows) {
      let cols = map.get(row.table_name);
      if (!cols) {
        cols = new Set<string>();
        map.set(row.table_name, cols);
      }
      cols.add(row.column_name);
    }
    return map;
  }

  async syncPublicSequences(): Promise<void> {
    await this.prisma.$executeRawUnsafe(`
      DO $$
      DECLARE
        rec RECORD;
      BEGIN
        FOR rec IN
          SELECT
            n.nspname AS schema_name,
            c.relname AS table_name,
            a.attname AS column_name,
            pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS seq_name
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_attribute a ON a.attrelid = c.oid
          WHERE n.nspname = 'public'
            AND c.relkind = 'r'
            AND a.attnum > 0
            AND NOT a.attisdropped
            AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL
        LOOP
          EXECUTE format(
            'SELECT setval(%L, COALESCE((SELECT MAX(%I) FROM %I.%I), 1), (SELECT COUNT(*) > 0 FROM %I.%I))',
            rec.seq_name,
            rec.column_name, rec.schema_name, rec.table_name,
            rec.schema_name, rec.table_name
          );
        END LOOP;
      END $$;
    `);
  }

  /**
   * Ensures fixed system roles (1..13), permissions, and role-permission links
   * exist and stay up to date locally even if the cloud archive omitted them.
   */
  async ensureSystemRolesAndPermissions(): Promise<void> {
    await this.syncPublicSequences();
    for (const role of SYSTEM_ROLES) {
      await this.prisma.restaurantRole.upsert({
        where: { id: role.id },
        update: { code: role.code, name: role.name },
        create: role,
      });
    }

    for (const permission of SYSTEM_PERMISSIONS) {
      await this.prisma.permission.upsert({
        where: { code: permission.code },
        update: { domain: permission.domain },
        create: permission,
      });
    }

    const permissionRows = await this.prisma.permission.findMany();
    const idByCode = new Map(permissionRows.map((row) => [row.code, row.id]));

    for (const role of SYSTEM_ROLES) {
      const granted = SYSTEM_ROLE_PERMISSIONS[role.code];
      const codes =
        granted === '*'
          ? SYSTEM_PERMISSIONS.map((entry) => entry.code)
          : granted;
      const grantedIds = new Set<number>();
      for (const code of codes) {
        const permissionId = idByCode.get(code);
        if (!permissionId) continue;
        grantedIds.add(permissionId);
        await this.prisma.rolePermission.upsert({
          where: {
            roleId_permissionId: { roleId: role.id, permissionId },
          },
          update: { allowed: true },
          create: { roleId: role.id, permissionId, allowed: true },
        });
      }

      // Drop system grants no longer in the role matrix (e.g. storekeeper
      // losing inventory.item.create / inventory.view_cost by default).
      if (granted !== '*') {
        const systemPermissionIds = SYSTEM_PERMISSIONS.map(
          (entry) => idByCode.get(entry.code),
        ).filter((id): id is number => typeof id === 'number');
        await this.prisma.rolePermission.deleteMany({
          where: {
            roleId: role.id,
            permissionId: { in: systemPermissionIds },
            NOT: { permissionId: { in: [...grantedIds] } },
          },
        });
      }
    }

    this.logger.log('Verified system roles and permissions locally.');
  }
}

function splitPostgresStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inLineComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
      }
      continue;
    }

    if (!inSingleQuote && ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "'") {
      current += ch;
      if (inSingleQuote && next === "'") {
        current += next;
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }

    if (!inSingleQuote && ch === ';') {
      const trimmed = current.trim();
      if (trimmed) {
        statements.push(`${trimmed};`);
      }
      current = '';
      continue;
    }

    current += ch;
  }

  const trailing = current.trim();
  if (trailing) {
    statements.push(trailing);
  }
  return statements;
}

/**
 * Adapts a single backup SQL statement to the local PostgreSQL schema:
 * - Skips statements targeting tables that do not exist locally.
 * - Strips columns (and their matching VALUES / ON CONFLICT updates) that do not exist locally.
 */
function adaptStatementToLocalSchema(
  stmt: string,
  localColumnsByTable: Map<string, Set<string>>,
  skippedTables: Set<string>,
  strippedColumnsByTable: Map<string, Set<string>>,
): string | null {
  const trimmed = stmt.trim();
  if (!trimmed) return null;

  const deleteMatch = trimmed.match(/^DELETE\s+FROM\s+public\."([^"]+)"/i);
  if (deleteMatch) {
    const tableName = deleteMatch[1];
    if (!localColumnsByTable.has(tableName)) {
      skippedTables.add(tableName);
      return null;
    }
    return stmt;
  }

  const insertHeader = trimmed.match(
    /^INSERT\s+INTO\s+public\."([^"]+)"\s*\(/i,
  );
  if (!insertHeader) {
    return stmt;
  }

  const tableName = insertHeader[1];
  // Local system roles & permissions are synchronized by code after restore via ensureSystemRolesAndPermissions()
  // so differing auto-increment IDs between Cloud and Desktop never trigger unique code constraint failures.
  if (
    tableName === 'roles' ||
    tableName === 'permissions' ||
    tableName === 'role_permissions'
  ) {
    return null;
  }
  const localCols = localColumnsByTable.get(tableName);
  if (!localCols) {
    skippedTables.add(tableName);
    return null;
  }

  const colOpenIdx = insertHeader[0].length - 1;
  const colCloseIdx = findMatchingParen(trimmed, colOpenIdx);
  if (colCloseIdx === -1) return stmt;

  const rawCols = splitTopLevelCsv(trimmed.slice(colOpenIdx + 1, colCloseIdx));
  const colNames = rawCols.map((c) => c.trim().replace(/^"|"$/g, ''));

  const missingIndices = new Set<number>();
  for (let i = 0; i < colNames.length; i++) {
    if (!localCols.has(colNames[i])) {
      missingIndices.add(i);
      let stripped = strippedColumnsByTable.get(tableName);
      if (!stripped) {
        stripped = new Set<string>();
        strippedColumnsByTable.set(tableName, stripped);
      }
      stripped.add(colNames[i]);
    }
  }

  if (missingIndices.size === 0) {
    return stmt;
  }

  const afterCols = trimmed.slice(colCloseIdx + 1);
  const valuesMatch = afterCols.match(/^\s*VALUES\s*\(/i);
  if (!valuesMatch) return stmt;

  const valOpenIdx = colCloseIdx + 1 + valuesMatch[0].length - 1;
  const valCloseIdx = findMatchingParen(trimmed, valOpenIdx);
  if (valCloseIdx === -1) return stmt;

  const rawVals = splitTopLevelCsv(trimmed.slice(valOpenIdx + 1, valCloseIdx));
  if (rawVals.length !== colNames.length) {
    return stmt;
  }

  const keptCols: string[] = [];
  const keptVals: string[] = [];
  for (let i = 0; i < colNames.length; i++) {
    if (!missingIndices.has(i)) {
      keptCols.push(`"${colNames[i]}"`);
      keptVals.push(rawVals[i].trim());
    }
  }

  if (keptCols.length === 0) {
    return null;
  }

  let rebuilt = `INSERT INTO public."${tableName}" (${keptCols.join(', ')}) VALUES (${keptVals.join(', ')})`;

  const tail = trimmed.slice(valCloseIdx + 1).replace(/;\s*$/, '').trim();
  if (tail) {
    const conflictMatch = tail.match(
      /^ON\s+CONFLICT\s*\(([^)]+)\)\s+DO\s+(UPDATE\s+SET\s+([\s\S]+)|NOTHING)$/i,
    );
    if (conflictMatch) {
      const targetCols = splitTopLevelCsv(conflictMatch[1]).map((c) =>
        c.trim().replace(/^"|"$/g, ''),
      );
      if (targetCols.every((c) => localCols.has(c))) {
        const quotedTargets = targetCols.map((c) => `"${c}"`).join(', ');
        if (conflictMatch[3]) {
          const assignments = splitTopLevelCsv(conflictMatch[3]).filter(
            (assign) => {
              const colMatch = assign.trim().match(/^"([^"]+)"\s*=/);
              return colMatch ? localCols.has(colMatch[1]) : false;
            },
          );
          if (assignments.length > 0) {
            rebuilt += ` ON CONFLICT (${quotedTargets}) DO UPDATE SET ${assignments.map((a) => a.trim()).join(', ')}`;
          } else {
            rebuilt += ` ON CONFLICT (${quotedTargets}) DO NOTHING`;
          }
        } else {
          rebuilt += ` ON CONFLICT (${quotedTargets}) DO NOTHING`;
        }
      }
    } else {
      rebuilt += ` ${tail}`;
    }
  }

  return `${rebuilt};`;
}

function findMatchingParen(sql: string, openIdx: number): number {
  let depth = 0;
  let inSingleQuote = false;
  for (let i = openIdx; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'") {
      if (inSingleQuote && next === "'") {
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }
    if (inSingleQuote) continue;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCsv(input: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let bracketDepth = 0;
  let inSingleQuote = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (ch === "'") {
      current += ch;
      if (inSingleQuote && next === "'") {
        current += next;
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }

    if (!inSingleQuote) {
      if (ch === '(') depth++;
      else if (ch === ')' && depth > 0) depth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      else if (ch === ',' && depth === 0 && bracketDepth === 0) {
        parts.push(current);
        current = '';
        continue;
      }
    }

    current += ch;
  }

  if (current.trim() !== '' || parts.length > 0) {
    parts.push(current);
  }
  return parts;
}

