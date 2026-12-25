import * as fs from 'fs';
import * as path from 'path';

export type SqlTableRule = {
  table: string;
  tenantColumn: 'tenant_id' | 'id' | null;
};

const DENIED_TABLES = new Set([
  '_prisma_migrations',
  'app_users',
  'auth_sessions',
  'user_credentials',
  'file',
  'permissions',
  'plan_entitlements',
  'platform_support_sessions',
  'platform_user_roles',
  'role_permissions',
  'roles',
  'subscription_plans',
  'customer_biometric_profiles',
  'staff_biometric_profiles',
  'idempotency_commands',
]);

const DENIED_COLUMNS = new Set([
  'password_hash',
  'pin_lookup_hash',
  'hash',
  'floor_kiosk_pin',
  'embedding',
  'frontal_embedding',
  'left_angle_embedding',
  'right_angle_embedding',
  'fused_embedding',
]);

const STAR_DENIED_TABLES = new Set(['branch_settings']);

function prismaSchemaPath(): string {
  const fromCwd = path.join(process.cwd(), 'prisma', 'schema.prisma');
  if (fs.existsSync(fromCwd)) return fromCwd;
  return path.join(__dirname, '..', '..', 'prisma', 'schema.prisma');
}

function defaultTableName(modelName: string): string {
  return modelName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function loadTableRules(): Map<string, SqlTableRule> {
  const rules = new Map<string, SqlTableRule>();
  const schema = fs.readFileSync(prismaSchemaPath(), 'utf8');
  const blocks = schema.split(/^model /m).slice(1);

  for (const block of blocks) {
    const modelName = block.split(/\s/, 1)[0];
    const mapped = block.match(/@@map\("([^"]+)"\)/);
    const table = (mapped?.[1] || defaultTableName(modelName)).toLowerCase();
    const hasTenantId =
      /\btenantId\b/.test(block) && /@map\("tenant_id"\)/.test(block);

    if (table === 'tenants') {
      rules.set(table, { table, tenantColumn: 'id' });
      continue;
    }

    rules.set(table, {
      table,
      tenantColumn: hasTenantId ? 'tenant_id' : null,
    });
  }

  return rules;
}

const TABLE_RULES = loadTableRules();

export function getSqlTableRule(table: string): SqlTableRule | null {
  return TABLE_RULES.get(table.toLowerCase()) ?? null;
}

export function isDeniedSqlTable(table: string): boolean {
  const name = table.toLowerCase();
  return DENIED_TABLES.has(name) || !TABLE_RULES.has(name);
}

export function isDeniedSqlColumn(column: string): boolean {
  return DENIED_COLUMNS.has(column.toLowerCase());
}

export function isStarDeniedSqlTable(table: string): boolean {
  return STAR_DENIED_TABLES.has(table.toLowerCase());
}
