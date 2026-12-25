export function formatK(val: number): string {
  if (val >= 1_000_000) {
    return `ETB ${(val / 1_000_000).toFixed(1)}M`;
  }
  if (val >= 1_000) {
    return `ETB ${(val / 1_000).toFixed(1)}k`;
  }
  return `ETB ${val.toLocaleString()}`;
}

export const PLAN_PRICES: Record<string, number> = {
  STARTER: 15000,
  PRO: 45000,
  ENTERPRISE: 120000,
};

export const BRANCH_MAX_KEY = 'branch.max_count';

export function parseBranchMax(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (raw && typeof raw === 'object' && 'value' in (raw as object)) {
    const n = Number((raw as { value: unknown }).value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 1;
}
