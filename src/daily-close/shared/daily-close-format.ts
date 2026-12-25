import { Prisma } from '@prisma/client';
import { DailyCloseBlockerDto } from '../dto/daily-close-response.dto';

export function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

export function ymd(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function parseBlockers(json: Prisma.JsonValue | null): DailyCloseBlockerDto[] {
  if (!json || !Array.isArray(json)) return [];
  return json.map((item) => {
    const row = item as Record<string, unknown>;
    const versionRaw = row.expectedVersion;
    return {
      code: String(row.code ?? 'UNKNOWN'),
      message: String(
        row.message ?? row.tableName ?? row.code ?? 'Blocking issue',
      ),
      entityId:
        (row.entityId as string) ??
        (row.tableId as string) ??
        (row.cashierSessionId as string) ??
        null,
      expectedVersion:
        typeof versionRaw === 'number'
          ? versionRaw
          : versionRaw != null
            ? Number(versionRaw)
            : null,
    };
  });
}
