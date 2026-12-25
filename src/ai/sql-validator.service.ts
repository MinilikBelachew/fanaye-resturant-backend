import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Parser } from 'node-sql-parser';
import {
  getSqlTableRule,
  isDeniedSqlColumn,
  isDeniedSqlTable,
  isStarDeniedSqlTable,
} from './sql-schema-allowlist';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const FORBIDDEN_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'CREATE',
  'RENAME',
  'GRANT',
  'REVOKE',
  'COPY',
  'EXECUTE',
  'CALL',
  'VACUUM',
  'MERGE',
  'UPSERT',
  'DO',
  'PREPARE',
  'DEALLOCATE',
  'SET',
  'RESET',
  'LOCK',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'INTO',
];

const FORBIDDEN_FUNCTIONS = new Set([
  'pg_sleep',
  'pg_read_file',
  'pg_write_file',
  'pg_ls_dir',
  'dblink',
  'lo_import',
  'lo_export',
  'current_setting',
  'set_config',
  'txid_current',
]);

type SqlNode = Record<string, unknown>;

type TableRef = {
  table: string;
  alias: string;
  tenantColumn: 'tenant_id' | 'id' | null;
  joinOnly: boolean;
};

@Injectable()
export class SqlValidatorService {
  private readonly logger = new Logger(SqlValidatorService.name);
  private readonly parser = new Parser();

  validateAndSanitize(sql: string, tenantId: string): string {
    if (!sql || typeof sql !== 'string') {
      throw new BadRequestException('SQL query is empty or invalid.');
    }

    const tenantNormalized = tenantId.trim().toLowerCase();
    if (!UUID_RE.test(tenantNormalized)) {
      throw new BadRequestException(
        'Security rejection: Tenant isolation requires a valid restaurant id.',
      );
    }

    let cleanSql = sql
      .replace(/^```(sql)?/i, '')
      .replace(/```$/, '')
      .trim();

    this.assertNoCommentsOrDollarQuotes(cleanSql);

    const withoutQuotes = cleanSql.replace(/'(?:''|[^'])*'/g, '');
    const statements = withoutQuotes
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);

    if (statements.length > 1) {
      this.logger.warn(`Rejected multi-statement SQL: ${cleanSql}`);
      throw new BadRequestException(
        'Security rejection: Multi-statement SQL is strictly prohibited.',
      );
    }

    cleanSql = cleanSql.replace(/;+\s*$/, '').trim();

    const upper = cleanSql.toUpperCase();
    if (!upper.startsWith('SELECT') && !upper.startsWith('WITH')) {
      this.logger.warn(`Rejected non-SELECT statement: ${cleanSql}`);
      throw new BadRequestException(
        'Security rejection: Only read-only SELECT queries are allowed.',
      );
    }

    const tokens = upper.split(/[\s,();]+/);
    for (const token of tokens) {
      if (FORBIDDEN_KEYWORDS.includes(token)) {
        this.logger.warn(`Forbidden keyword [${token}] detected in: ${cleanSql}`);
        throw new BadRequestException(
          `Security rejection: Command '${token}' is not permitted in read-only queries.`,
        );
      }
    }

    const ast = this.parseSelect(cleanSql);
    this.assertSafeAst(ast, tenantNormalized, new Set());

    if (!/LIMIT\s+\d+/i.test(cleanSql)) {
      cleanSql = `${cleanSql} LIMIT 100`;
    } else {
      cleanSql = cleanSql.replace(/LIMIT\s+(\d+)/i, (_match, limitStr) => {
        const val = parseInt(limitStr, 10);
        return `LIMIT ${Math.min(val, 100)}`;
      });
    }

    return cleanSql;
  }

  private parseSelect(sql: string): SqlNode {
    try {
      const ast = this.parser.astify(sql, { database: 'PostgreSQL' });
      const statement = Array.isArray(ast) ? ast[0] : ast;
      if (!statement || (Array.isArray(ast) && ast.length !== 1)) {
        throw new Error('Expected a single SELECT statement.');
      }
      return statement as unknown as SqlNode;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Rejected unparsed SQL: ${message}`);
      throw new BadRequestException(
        'Security rejection: Query could not be parsed as a safe SELECT.',
      );
    }
  }

  private assertNoCommentsOrDollarQuotes(sql: string): void {
    const withoutQuotes = sql.replace(/'(?:''|[^'])*'/g, '');
    if (
      withoutQuotes.includes('--') ||
      withoutQuotes.includes('/*') ||
      withoutQuotes.includes('$$')
    ) {
      throw new BadRequestException(
        'Security rejection: SQL comments and dollar quotes are not permitted.',
      );
    }
  }

  private assertSafeAst(
    node: SqlNode,
    tenantId: string,
    cteNames: Set<string>,
  ): void {
    if (node.set_op || node._next) {
      throw new BadRequestException(
        'Security rejection: UNION and other set operations are not permitted.',
      );
    }
    if (String(node.type || '').toLowerCase() !== 'select') {
      throw new BadRequestException(
        'Security rejection: Only read-only SELECT queries are allowed.',
      );
    }
    if (node.into && (node.into as SqlNode).position) {
      throw new BadRequestException(
        'Security rejection: SELECT INTO is not permitted.',
      );
    }

    const localCtes = new Set(cteNames);
    const withClause = Array.isArray(node.with) ? node.with : [];
    for (const cte of withClause) {
      const cteNode = cte as SqlNode;
      const stmt = (cteNode.stmt as SqlNode) || cteNode;
      this.assertSafeAst(stmt, tenantId, localCtes);
      const cteName = this.readName(cteNode.name);
      if (cteName) localCtes.add(cteName.toLowerCase());
    }

    this.walkNode(node, tenantId, localCtes, true);

    const tableRefs = this.collectFromTables(node, tenantId, localCtes);
    this.assertTenantIsolation(node, tableRefs, tenantId);
    this.assertNoStarOnSensitiveTables(node, tableRefs);
  }

  private walkNode(
    value: unknown,
    tenantId: string,
    cteNames: Set<string>,
    isRoot = false,
  ): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) this.walkNode(item, tenantId, cteNames);
      return;
    }

    const node = value as SqlNode;
    const type = String(node.type || '').toLowerCase();

    if (type === 'function' || type === 'aggr_func') {
      const fn = this.readFunctionName(node).toLowerCase();
      if (
        fn &&
        (FORBIDDEN_FUNCTIONS.has(fn) ||
          fn.startsWith('pg_') ||
          fn.startsWith('lo_'))
      ) {
        throw new BadRequestException(
          'Security rejection: Dangerous PostgreSQL function or system catalog access.',
        );
      }
    }

    if (type === 'column_ref') {
      const column = this.readColumnName(node);
      if (column && isDeniedSqlColumn(column)) {
        throw new BadRequestException(
          'Security rejection: Query references a restricted column.',
        );
      }
    }

    if (type === 'select' && !isRoot) {
      this.assertSafeAst(node, tenantId, cteNames);
      return;
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === 'with') continue;
      this.walkNode(child, tenantId, cteNames);
    }
  }

  private collectFromTables(
    node: SqlNode,
    tenantId: string,
    cteNames: Set<string>,
  ): TableRef[] {
    const from = Array.isArray(node.from) ? node.from : [];
    const refs: TableRef[] = [];

    for (const item of from) {
      const fromItem = item as SqlNode;
      if (fromItem.expr && typeof fromItem.expr === 'object') {
        const expr = fromItem.expr as SqlNode;
        if (expr.ast && typeof expr.ast === 'object') {
          this.assertSafeAst(expr.ast as SqlNode, tenantId, cteNames);
          continue;
        }
      }

      const db = typeof fromItem.db === 'string' ? fromItem.db.toLowerCase() : '';
      if (db && db !== 'public') {
        throw new BadRequestException(
          'Security rejection: Only restaurant tables in the public schema are allowed.',
        );
      }

      const table = String(fromItem.table || '').toLowerCase();
      if (!table) continue;
      if (cteNames.has(table)) continue;

      if (
        table.startsWith('pg_') ||
        table === 'information_schema' ||
        isDeniedSqlTable(table)
      ) {
        throw new BadRequestException(
          'Security rejection: Query references a restricted table.',
        );
      }

      const rule = getSqlTableRule(table);
      refs.push({
        table,
        alias: String(fromItem.as || table).toLowerCase(),
        tenantColumn: rule?.tenantColumn ?? null,
        joinOnly: !rule?.tenantColumn,
      });
    }

    return refs;
  }

  private assertTenantIsolation(
    node: SqlNode,
    tableRefs: TableRef[],
    tenantId: string,
  ): void {
    const tenantTables = tableRefs.filter((ref) => ref.tenantColumn);
    const joinOnlyTables = tableRefs.filter((ref) => ref.joinOnly);

    if (joinOnlyTables.length > 0 && tenantTables.length === 0) {
      throw new BadRequestException(
        'Security rejection: Query does not contain required tenant isolation filter.',
      );
    }

    if (tenantTables.length === 0) {
      return;
    }

    const guaranteed = new Set<string>();
    this.collectGuaranteedFilters(
      node.where,
      tenantId,
      tenantTables,
      guaranteed,
    );

    const from = Array.isArray(node.from) ? node.from : [];
    for (const item of from) {
      const fromItem = item as SqlNode;
      this.collectGuaranteedFilters(
        fromItem.on,
        tenantId,
        tenantTables,
        guaranteed,
      );
    }

    for (const table of tenantTables) {
      const key = `${table.alias}.${table.tenantColumn}`;
      if (!guaranteed.has(key)) {
        this.logger.warn(
          `AI generated query without tenant filter for [${tenantId}] on ${table.table}`,
        );
        throw new BadRequestException(
          'Security rejection: Query does not contain required tenant isolation filter.',
        );
      }
    }
  }

  private collectGuaranteedFilters(
    expr: unknown,
    tenantId: string,
    tenantTables: TableRef[],
    guaranteed: Set<string>,
  ): void {
    for (const key of this.guaranteedFilters(expr, tenantId, tenantTables)) {
      guaranteed.add(key);
    }
  }

  private guaranteedFilters(
    expr: unknown,
    tenantId: string,
    tenantTables: TableRef[],
  ): Set<string> {
    if (!expr || typeof expr !== 'object') return new Set();
    const node = expr as SqlNode;
    const type = String(node.type || '').toLowerCase();

    if (type === 'binary_expr') {
      const operator = String(node.operator || '').toUpperCase();
      if (operator === 'AND') {
        return new Set([
          ...this.guaranteedFilters(node.left, tenantId, tenantTables),
          ...this.guaranteedFilters(node.right, tenantId, tenantTables),
        ]);
      }
      if (operator === 'OR') {
        const left = this.guaranteedFilters(node.left, tenantId, tenantTables);
        const right = this.guaranteedFilters(node.right, tenantId, tenantTables);
        return new Set([...left].filter((key) => right.has(key)));
      }
      if (operator === '=') {
        const matched = this.matchTenantEquality(
          node.left,
          node.right,
          tenantId,
          tenantTables,
        );
        return matched ? new Set([matched]) : new Set();
      }
    }

    return new Set();
  }

  private matchTenantEquality(
    left: unknown,
    right: unknown,
    tenantId: string,
    tenantTables: TableRef[],
  ): string | null {
    return (
      this.matchTenantSide(left, right, tenantId, tenantTables) ||
      this.matchTenantSide(right, left, tenantId, tenantTables)
    );
  }

  private matchTenantSide(
    columnNode: unknown,
    valueNode: unknown,
    tenantId: string,
    tenantTables: TableRef[],
  ): string | null {
    if (!columnNode || typeof columnNode !== 'object') return null;
    const column = columnNode as SqlNode;
    if (String(column.type || '').toLowerCase() !== 'column_ref') return null;

    const columnName = this.readColumnName(column)?.toLowerCase();
    if (!columnName) return null;
    if (this.readUuidValue(valueNode) !== tenantId) return null;

    const tableName =
      typeof column.table === 'string' ? column.table.toLowerCase() : '';
    const candidates = tenantTables.filter(
      (table) => table.tenantColumn === columnName,
    );
    if (candidates.length === 0) return null;

    if (tableName) {
      const matched = candidates.find(
        (table) => table.alias === tableName || table.table === tableName,
      );
      return matched ? `${matched.alias}.${matched.tenantColumn}` : null;
    }

    if (candidates.length === 1) {
      return `${candidates[0].alias}.${candidates[0].tenantColumn}`;
    }

    return null;
  }

  private readUuidValue(value: unknown): string | null {
    if (!value || typeof value !== 'object') return null;
    const node = value as SqlNode;
    const type = String(node.type || '').toLowerCase();
    if (type === 'single_quote_string' || type === 'string') {
      const raw = String(node.value || '')
        .trim()
        .toLowerCase();
      return UUID_RE.test(raw) ? raw : null;
    }
    if (type === 'cast') {
      return this.readUuidValue(node.expr);
    }
    return null;
  }

  private assertNoStarOnSensitiveTables(
    node: SqlNode,
    tableRefs: TableRef[],
  ): void {
    const columns = Array.isArray(node.columns) ? node.columns : [];
    const hasStar = columns.some((column) => {
      const col = column as SqlNode;
      const expr = (col.expr as SqlNode) || col;
      return (
        expr.column === '*' ||
        (expr.column as SqlNode)?.expr === '*' ||
        String((expr as SqlNode).type || '') === 'star'
      );
    });
    if (!hasStar) return;

    if (tableRefs.some((ref) => isStarDeniedSqlTable(ref.table))) {
      throw new BadRequestException(
        'Security rejection: Query references a restricted column.',
      );
    }
  }

  private readColumnName(node: SqlNode): string | null {
    if (node.column === '*') return '*';
    if (typeof node.column === 'string') return node.column;
    const column = node.column as SqlNode | undefined;
    if (!column) return null;
    if (typeof column === 'string') return column;
    const expr = column.expr as SqlNode | string | undefined;
    if (typeof expr === 'string') return expr;
    if (expr && typeof expr === 'object' && typeof expr.value === 'string') {
      return expr.value;
    }
    return null;
  }

  private readFunctionName(node: SqlNode): string {
    if (typeof node.name === 'string') return node.name;
    const name = node.name as SqlNode | undefined;
    const parts = name?.name;
    if (Array.isArray(parts) && parts[0] && typeof parts[0] === 'object') {
      return String((parts[0] as SqlNode).value || '');
    }
    return '';
  }

  private readName(value: unknown): string | null {
    if (!value) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'object' && value && 'value' in (value as SqlNode)) {
      return String((value as SqlNode).value || '');
    }
    return null;
  }
}
