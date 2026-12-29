import {
  addCalendarDays,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
  localDayRange,
} from '../../common/business-date';

const MAX_STORE_SHEET_DAYS = 35;

export interface StoreSheetIngredientMeta {
  id: string;
  name: string;
  unit: string;
  unitCost: number;
  parLevel: number;
  itemKind: string;
  categoryId: string | null;
  categoryName: string | null;
}

export interface StoreSheetBalanceInput {
  ingredientId: string;
  onHandQty: number;
}

export interface StoreSheetLedgerInput {
  ingredientId: string;
  quantityDelta: number;
  createdAt: Date;
}

export interface StoreSheetDayMeta {
  date: string;
  isFuture: boolean;
}

export interface StoreSheetDayCell {
  date: string;
  inStore: number;
  inQty: number;
  outQty: number;
  closing: number;
}

export interface StoreSheetItemRow {
  ingredientId: string;
  name: string;
  unit: string;
  itemKind: string;
  categoryId: string | null;
  categoryName: string | null;
  parLevel: number;
  currentOnHand: number;
  openingQty: number;
  totalIn: number;
  totalOut: number;
  closingQty: number;
  hasActivity: boolean;
  days: StoreSheetDayCell[];
}

export interface StoreSheetMatrixResult {
  days: StoreSheetDayMeta[];
  items: StoreSheetItemRow[];
  summary: {
    totalItems: number;
    activeItems: number;
    totalInQty: number;
    totalOutQty: number;
  };
}

export interface StoreSheetFilters {
  q?: string;
  categoryId?: string;
  itemKind?: string;
  onlyActive?: boolean;
}

export function roundQty3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function parseYmdInput(raw: string | undefined, timeZone: string): string | null {
  if (!raw?.trim()) return null;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return calendarYmd(parsed, timeZone);
}

function offsetForZone(timeZone: string, refDate: Date): string {
  if (timeZone === DEFAULT_BRANCH_TIMEZONE) return '+03:00';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    }).formatToParts(refDate);
    const raw = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    const match = raw.match(/GMT([+-]\d{2}:\d{2})/);
    return match ? match[1] : '+03:00';
  } catch {
    return '+03:00';
  }
}

/**
 * Resolves Addis Ababa (or branch timezone) calendar window for Daily Store Sheet.
 * Guarantees deterministic YYYY-MM-DD buckets regardless of server TZ.
 */
export function resolveStoreSheetWindow(
  query: { range?: string; from?: string; to?: string },
  timeZone = DEFAULT_BRANCH_TIMEZONE,
  now = new Date(),
): {
  range: string;
  fromYmd: string;
  toYmd: string;
  todayYmd: string;
  fromStart: Date;
  toEnd: Date;
  days: string[];
} {
  const todayYmd = calendarYmd(now, timeZone);
  const parsedFrom = parseYmdInput(query.from, timeZone);
  const parsedTo = parseYmdInput(query.to, timeZone);

  let range: string;
  let fromYmd: string;
  let toYmd: string;

  if (parsedFrom || parsedTo) {
    fromYmd = parsedFrom ?? parsedTo ?? todayYmd;
    toYmd = parsedTo ?? parsedFrom ?? todayYmd;
    if (fromYmd > toYmd) {
      const tmp = fromYmd;
      fromYmd = toYmd;
      toYmd = tmp;
    }
    const minAllowedFrom = addCalendarDays(toYmd, -(MAX_STORE_SHEET_DAYS - 1));
    if (fromYmd < minAllowedFrom) {
      fromYmd = minAllowedFrom;
    }
    range = 'custom';
  } else {
    range =
      query.range === 'week' || query.range === 'month' ? query.range : 'today';
    const span = range === 'month' ? 30 : range === 'week' ? 7 : 1;
    toYmd = todayYmd;
    fromYmd = addCalendarDays(toYmd, -(span - 1));
  }

  const days: string[] = [];
  let cursor = fromYmd;
  while (cursor <= toYmd && days.length < MAX_STORE_SHEET_DAYS) {
    days.push(cursor);
    cursor = addCalendarDays(cursor, 1);
  }

  const offset = offsetForZone(timeZone, now);
  const fromStart = localDayRange(fromYmd, offset).start;
  const toEnd = localDayRange(toYmd, offset).end;

  return {
    range,
    fromYmd,
    toYmd,
    todayYmd,
    fromStart,
    toEnd,
    days,
  };
}

/**
 * Computes exact day-by-day opening (inStore), inflows (inQty), outflows (outQty),
 * and closing balances by rolling backward from current live stock using all
 * ledger entries recorded from `fromStart` up to now.
 */
export function computeStoreSheetMatrix(params: {
  days: string[];
  todayYmd: string;
  ingredients: StoreSheetIngredientMeta[];
  balances: StoreSheetBalanceInput[];
  entriesSinceFrom: StoreSheetLedgerInput[];
  filters?: StoreSheetFilters;
  timeZone?: string;
}): StoreSheetMatrixResult {
  const tz = params.timeZone || DEFAULT_BRANCH_TIMEZONE;
  const dayIndexByYmd = new Map(params.days.map((d, idx) => [d, idx]));
  const dayCount = params.days.length;

  const currentOnHandById = new Map<string, number>();
  for (const b of params.balances) {
    const prev = currentOnHandById.get(b.ingredientId) ?? 0;
    currentOnHandById.set(b.ingredientId, roundQty3(prev + b.onHandQty));
  }

  const netDeltaSinceFromById = new Map<string, number>();
  const dailyBucketsById = new Map<
    string,
    Array<{ inQty: number; outQty: number }>
  >();

  for (const entry of params.entriesSinceFrom) {
    const prevNet = netDeltaSinceFromById.get(entry.ingredientId) ?? 0;
    netDeltaSinceFromById.set(
      entry.ingredientId,
      roundQty3(prevNet + entry.quantityDelta),
    );

    const entryYmd = calendarYmd(entry.createdAt, tz);
    const idx = dayIndexByYmd.get(entryYmd);
    if (idx === undefined) continue;

    let buckets = dailyBucketsById.get(entry.ingredientId);
    if (!buckets) {
      buckets = Array.from({ length: dayCount }, () => ({
        inQty: 0,
        outQty: 0,
      }));
      dailyBucketsById.set(entry.ingredientId, buckets);
    }

    const cell = buckets[idx];
    if (entry.quantityDelta > 0) {
      cell.inQty = roundQty3(cell.inQty + entry.quantityDelta);
    } else if (entry.quantityDelta < 0) {
      cell.outQty = roundQty3(cell.outQty + Math.abs(entry.quantityDelta));
    }
  }

  const search = params.filters?.q?.trim().toLowerCase() ?? '';
  const categoryFilter = params.filters?.categoryId?.trim() || 'ALL';
  const kindFilter = params.filters?.itemKind?.trim().toUpperCase() || 'ALL';
  const onlyActive = Boolean(params.filters?.onlyActive);

  let totalInQty = 0;
  let totalOutQty = 0;
  let activeItems = 0;
  const items: StoreSheetItemRow[] = [];

  for (const ing of params.ingredients) {
    const kind = (ing.itemKind || 'RAW').toUpperCase();
    if (kindFilter !== 'ALL' && kind !== kindFilter) continue;

    if (categoryFilter === 'NONE') {
      if (ing.categoryId) continue;
    } else if (categoryFilter !== 'ALL' && ing.categoryId !== categoryFilter) {
      continue;
    }

    if (search) {
      const hay =
        `${ing.name} ${ing.unit} ${ing.categoryName ?? ''}`.toLowerCase();
      if (!hay.includes(search)) continue;
    }

    const currentOnHand = roundQty3(currentOnHandById.get(ing.id) ?? 0);
    const netSinceFrom = roundQty3(netDeltaSinceFromById.get(ing.id) ?? 0);
    const openingAtFrom = roundQty3(currentOnHand - netSinceFrom);
    const buckets = dailyBucketsById.get(ing.id);

    let running = openingAtFrom;
    let rowTotalIn = 0;
    let rowTotalOut = 0;
    let hasActivity = currentOnHand !== 0 || openingAtFrom !== 0;

    const cells: StoreSheetDayCell[] = params.days.map((date, idx) => {
      const inStore = roundQty3(running);
      const inQty = buckets ? buckets[idx].inQty : 0;
      const outQty = buckets ? buckets[idx].outQty : 0;
      const closing = roundQty3(inStore + inQty - outQty);
      if (inStore !== 0 || inQty !== 0 || outQty !== 0 || closing !== 0) {
        hasActivity = true;
      }
      rowTotalIn = roundQty3(rowTotalIn + inQty);
      rowTotalOut = roundQty3(rowTotalOut + outQty);
      running = closing;
      return { date, inStore, inQty, outQty, closing };
    });

    if (hasActivity) activeItems += 1;
    if (onlyActive && !hasActivity) continue;

    totalInQty = roundQty3(totalInQty + rowTotalIn);
    totalOutQty = roundQty3(totalOutQty + rowTotalOut);

    items.push({
      ingredientId: ing.id,
      name: ing.name,
      unit: ing.unit,
      itemKind: kind,
      categoryId: ing.categoryId,
      categoryName: ing.categoryName,
      parLevel: ing.parLevel,
      currentOnHand,
      openingQty: openingAtFrom,
      totalIn: rowTotalIn,
      totalOut: rowTotalOut,
      closingQty: running,
      hasActivity,
      days: cells,
    });
  }

  return {
    days: params.days.map((date) => ({
      date,
      isFuture: date > params.todayYmd,
    })),
    items,
    summary: {
      totalItems: items.length,
      activeItems,
      totalInQty,
      totalOutQty,
    },
  };
}
