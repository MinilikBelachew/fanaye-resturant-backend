import { UnprocessableEntityException } from '@nestjs/common';

export type Period = 'day' | 'week' | 'month';
export type Section =
  | 'all'
  | 'waiters'
  | 'cancels'
  | 'inventory'
  | 'cash'
  | 'stations';

export function resolvePaymentChannel(
  method: string,
  transferChannel: string | null,
  bankFromAudit?: string,
  bankProvider?: string | null,
  labelByKey?: Map<string, string>,
): { channel: string; label: string } {
  if (method === 'CASH') {
    return { channel: 'cash', label: 'Cash' };
  }
  const fromProvider = (bankProvider ?? '').trim().toLowerCase();
  if (fromProvider) {
    return {
      channel: fromProvider,
      label: labelByKey?.get(fromProvider) ?? fallbackBankLabel(fromProvider),
    };
  }
  const rawCh = (transferChannel ?? '').toUpperCase();
  const ch = rawCh === 'BANK' && bankFromAudit ? bankFromAudit : rawCh;
  const key = normalizeLegacyChannel(ch);
  return {
    channel: key,
    label: labelByKey?.get(key) ?? fallbackBankLabel(key),
  };
}

function normalizeLegacyChannel(ch: string): string {
  const u = (ch || '').toUpperCase();
  if (u === 'CBE' || u === 'COMMERCIAL_BANK') return 'cbe';
  if (u.includes('TELEBIRR')) return 'telebirr';
  if (u === 'BOA' || u.includes('ABYSSINIA')) return 'boa';
  if (u.includes('DASHEN')) return 'dashen';
  if (u.includes('AWASH')) return 'awash';
  if (u.includes('CBEBIRR') || u.includes('CBE_BIRR')) return 'cbebirr';
  if (u && u !== 'BANK') return u.toLowerCase();
  return 'other';
}

function fallbackBankLabel(key: string): string {
  const labels: Record<string, string> = {
    cbe: 'CBE',
    telebirr: 'Telebirr',
    dashen: 'Dashen',
    awash: 'Awash',
    boa: 'Bank of Abyssinia',
    cbebirr: 'CBE Birr',
    other: 'Other Bank / Card',
    cash: 'Cash',
  };
  return labels[key] ?? key;
}

export function parsePeriod(raw?: string): Period {
  const value = (raw || 'day').toLowerCase();
  if (value === 'day' || value === 'week' || value === 'month') return value;
  throw new UnprocessableEntityException({
    status: 422,
    errors: { period: 'invalid' },
  });
}

export function parseSection(raw?: string): Section {
  const value = (raw || 'all').toLowerCase();
  if (
    value === 'all' ||
    value === 'waiters' ||
    value === 'cancels' ||
    value === 'inventory' ||
    value === 'cash' ||
    value === 'stations'
  ) {
    return value;
  }
  throw new UnprocessableEntityException({
    status: 422,
    errors: { section: 'invalid' },
  });
}

export function rangeFor(
  period: Period,
  fromDate?: string,
  toDate?: string,
): { from: Date; to: Date } {
  if (fromDate && toDate) {
    const f = new Date(`${fromDate}T00:00:00.000Z`);
    const t = new Date(`${toDate}T00:00:00.000Z`);
    if (!Number.isNaN(f.getTime()) && !Number.isNaN(t.getTime())) {
      return f.getTime() <= t.getTime()
        ? { from: f, to: t }
        : { from: t, to: f };
    }
  }
  const now = new Date();
  const to = utcDay(now);
  if (period === 'day') return { from: to, to };
  if (period === 'week') {
    const from = new Date(to);
    from.setUTCDate(from.getUTCDate() - 6);
    return { from, to };
  }
  // Rolling last 30 days (aligned with manager dashboard "Last month").
  const from = new Date(to);
  from.setUTCDate(from.getUTCDate() - 29);
  return { from, to };
}

export function utcDay(value: Date): Date {
  return new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
  );
}

export function ymd(value: Date): string {
  return value.toISOString().slice(0, 10);
}
