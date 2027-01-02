import { FinanceEntryRowDto } from '../dto/finance-response.dto';

/** Ledger entry types that count as cost of goods sold / waste. */
export const COGS_ENTRY_TYPE = 'SALE_DEPLETE';
export const WASTE_ENTRY_TYPES = ['WASTE', 'YIELD_TRIM'];
export const REVERSAL_ENTRY_TYPES = [
  'REVERSAL',
  'SALE_DEPLETE_REVERSAL',
  'WASTE_REVERSAL',
];

/**
 * Inventory (ingredient) stock movement. Purchases are money paid to vendors;
 * OPENING is an initial balance, so it is deliberately not a purchase.
 */
export const PURCHASE_ENTRY_TYPES = ['RECEIVE'];
export const TRANSFER_IN_TYPES = ['TRANSFER_IN', 'TRANSFER_RETURN'];
export const TRANSFER_OUT_TYPES = ['TRANSFER_OUT'];
export const ADJUSTMENT_ENTRY_TYPES = [
  'COUNT_ADJUST',
  'TRANSFER_SHORTAGE',
  'STOCK_RESET',
];

/** Every ledger entry type the finance module needs to read. */
export const INVENTORY_ENTRY_TYPES = [
  ...PURCHASE_ENTRY_TYPES,
  'OPENING',
  ...TRANSFER_IN_TYPES,
  ...TRANSFER_OUT_TYPES,
  ...ADJUSTMENT_ENTRY_TYPES,
  COGS_ENTRY_TYPE,
  ...WASTE_ENTRY_TYPES,
  ...REVERSAL_ENTRY_TYPES,
];

/** Payroll runs that count towards employer cost. */
export const COUNTED_PAYROLL_STATUSES = ['APPROVED', 'PAID'];

export const MATERIAL_CATEGORY_CODE = 'MATERIALS';
export const PAYROLL_CATEGORY_CODE = 'PAYROLL';
export const SALE_CATEGORY_CODE = 'SALES';

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 200;
export const ADDIS_OFFSET = '+03:00';

export const MS_PER_DAY = 86400000;

export interface ResolvedScope {
  tenantId: string;
  scope: 'BRANCH' | 'TENANT';
  branchIds: string[];
  branchId: string | null;
  branchName: string | null;
  includeTenantWidePayroll: boolean;
  /**
   * Tenant scope only: also read branch-less ledger rows (main-warehouse
   * purchases). Branch scope hides them so managers never see head-office buys.
   */
  includeWarehouseLedger: boolean;
}

export interface EntryRow {
  row: FinanceEntryRowDto;
  sortDate: number;
}

/**
 * Signed quantity sums per ledger family. Summing every field equals the net
 * change in stock, so the per-ingredient bridge always reconciles.
 */
export interface StockBuckets {
  received: number;
  consumption: number;
  waste: number;
  transfer: number;
  adjustment: number;
  other: number;
  receivedValue: number;
  consumedValue: number;
  wasteValue: number;
}

export function emptyBuckets(): StockBuckets {
  return {
    received: 0,
    consumption: 0,
    waste: 0,
    transfer: 0,
    adjustment: 0,
    other: 0,
    receivedValue: 0,
    consumedValue: 0,
    wasteValue: 0,
  };
}

export function money(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2);
}

export function roundQty4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function percent(value: number): number {
  return Math.round(value * 10) / 10;
}

export function ymd(value: Date): string {
  return value.toISOString().slice(0, 10);
}
