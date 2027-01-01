import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  BranchAnalyticsQueryDto,
  InventoryListQueryDto,
  StoreSheetQueryDto,
} from '../dto/inventory.dto';
import {
  computeStoreSheetMatrix,
  resolveStoreSheetWindow,
} from './store-sheet.util';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { InventorySupplyService } from '../supply/inventory-supply.service';
import { pageOf } from '../inventory-page';
import { roundMoney } from '../inventory-money';
import { resolveAnalyticsWindow } from '../inventory-analytics-window';


function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryAnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
    private readonly locations: InventoryLocationsService,
    private readonly supply: InventorySupplyService,
  ) {}


  // ─── Ledger ────────────────────────────────────────────────────────────────

  private resolveLedgerEntryTypeFilter(
    type?: string,
  ): Prisma.InventoryLedgerEntryWhereInput['entryType'] | undefined {
    if (!type?.trim()) return undefined;
    const key = type.trim().toUpperCase();
    const groups: Record<string, string[]> = {
      PRODUCTION: ['PRODUCE_CONSUME', 'PRODUCE_OUTPUT'],
      INTERNAL_PRODUCE: ['PRODUCE_CONSUME', 'PRODUCE_OUTPUT'],
      TRANSFERS: [
        'TRANSFER_OUT',
        'TRANSFER_IN',
        'TRANSFER_RETURN',
        'TRANSFER_SHORTAGE',
      ],
      PURCHASES: ['RECEIVE', 'OPENING'],
    };
    if (groups[key]) return { in: groups[key] };
    return key;
  }


  async listLedger(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const locationId = await this.locations.resolveScopedLocationId(
      ctx,
      query.locationId,
    );
    const { page, limit, skip } = pageOf(query);
    const entryType = this.resolveLedgerEntryTypeFilter(query.type);
    const where: Prisma.InventoryLedgerEntryWhereInput = {
      tenantId: ctx.tenantId!,
      ...(locationId ? { locationId } : {}),
      ...(query.ingredientId ? { ingredientId: query.ingredientId } : {}),
      ...(entryType ? { entryType } : {}),
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: new Date(query.from) } : {}),
              ...(query.to ? { lte: new Date(query.to) } : {}),
            },
          }
        : {}),
      ...(query.q?.trim()
        ? {
            OR: [
              { note: { contains: query.q.trim(), mode: 'insensitive' } },
              {
                supplierNote: {
                  contains: query.q.trim(),
                  mode: 'insensitive',
                },
              },
              {
                invoiceRef: { contains: query.q.trim(), mode: 'insensitive' },
              },
              {
                ingredient: {
                  name: { contains: query.q.trim(), mode: 'insensitive' },
                },
              },
              {
                vendor: {
                  name: { contains: query.q.trim(), mode: 'insensitive' },
                },
              },
            ],
          }
        : {}),
    };
    // Confirm the anchor still belongs to this scope before seeking.
    const anchor =
      query.after && page > 1
        ? await this.prisma.inventoryLedgerEntry.findFirst({
            where: { ...where, id: query.after },
            select: { id: true },
          })
        : null;
    const [total, rows] = await Promise.all([
      this.prisma.inventoryLedgerEntry.count({ where }),
      this.prisma.inventoryLedgerEntry.findMany({
        where,
        include: {
          ingredient: {
            select: { id: true, name: true, unit: true, unitCost: true },
          },
          location: {
            select: {
              id: true,
              name: true,
              type: true,
              code: true,
              branch: { select: { id: true, name: true } },
            },
          },
          vendor: {
            select: { id: true, name: true, type: true, phone: true },
          },
          createdBy: {
            select: {
              id: true,
              employeeDisplayName: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...(anchor ? { cursor: anchor, skip: 1 } : { skip }),
        take: limit,
      }),
    ]);
    return {
      data: rows.map((r) => this.toLedgerDto(r)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }


  async getMovementSeries(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const locationId = await this.locations.resolveScopedLocationId(
      ctx,
      query.locationId,
    );

    const to = query.to ? new Date(query.to) : new Date();
    to.setHours(23, 59, 59, 999);
    const from = query.from
      ? new Date(query.from)
      : new Date(to.getTime() - 13 * 24 * 60 * 60 * 1000);
    from.setHours(0, 0, 0, 0);

    const entries = await this.prisma.inventoryLedgerEntry.findMany({
      where: {
        tenantId: ctx.tenantId!,
        ...(locationId ? { locationId } : {}),
        createdAt: { gte: from, lte: to },
      },
      select: {
        createdAt: true,
        entryType: true,
        quantityDelta: true,
        unitCostSnapshot: true,
        ingredient: { select: { unitCost: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    type DayBucket = {
      date: string;
      receive: number;
      waste: number;
      produceOut: number;
      produceUse: number;
      transferOut: number;
      transferIn: number;
      sales: number;
    };

    const buckets = new Map<string, DayBucket>();
    const cursor = new Date(from);
    while (cursor <= to) {
      const key = cursor.toISOString().slice(0, 10);
      buckets.set(key, {
        date: key,
        receive: 0,
        waste: 0,
        produceOut: 0,
        produceUse: 0,
        transferOut: 0,
        transferIn: 0,
        sales: 0,
      });
      cursor.setDate(cursor.getDate() + 1);
    }

    for (const entry of entries) {
      const key = entry.createdAt.toISOString().slice(0, 10);
      const bucket = buckets.get(key);
      if (!bucket) continue;
      const qty = Math.abs(num(entry.quantityDelta));
      const unitCost =
        entry.unitCostSnapshot != null
          ? num(entry.unitCostSnapshot)
          : num(entry.ingredient.unitCost);
      const value = roundMoney(qty * unitCost);
      switch (entry.entryType) {
        case 'RECEIVE':
        case 'OPENING':
          bucket.receive += value;
          break;
        case 'WASTE':
        case 'YIELD_TRIM':
          bucket.waste += value;
          break;
        case 'PRODUCE_OUTPUT':
          bucket.produceOut += value;
          break;
        case 'PRODUCE_CONSUME':
          bucket.produceUse += value;
          break;
        case 'TRANSFER_OUT':
          bucket.transferOut += value;
          break;
        case 'TRANSFER_IN':
        case 'TRANSFER_RETURN':
          bucket.transferIn += value;
          break;
        case 'SALE_DEPLETE':
        case 'FOOD_LOG':
          bucket.sales += value;
          break;
        default:
          break;
      }
    }

    const series = Array.from(buckets.values()).map((b) => ({
      date: b.date,
      receive: roundMoney(b.receive),
      waste: roundMoney(b.waste),
      produceOut: roundMoney(b.produceOut),
      produceUse: roundMoney(b.produceUse),
      transferOut: roundMoney(b.transferOut),
      transferIn: roundMoney(b.transferIn),
      sales: roundMoney(b.sales),
    }));

    const totals = series.reduce(
      (acc, row) => ({
        receive: roundMoney(acc.receive + row.receive),
        waste: roundMoney(acc.waste + row.waste),
        produceOut: roundMoney(acc.produceOut + row.produceOut),
        produceUse: roundMoney(acc.produceUse + row.produceUse),
        transferOut: roundMoney(acc.transferOut + row.transferOut),
        transferIn: roundMoney(acc.transferIn + row.transferIn),
        sales: roundMoney(acc.sales + row.sales),
      }),
      {
        receive: 0,
        waste: 0,
        produceOut: 0,
        produceUse: 0,
        transferOut: 0,
        transferIn: 0,
        sales: 0,
      },
    );

    return {
      data: {
        from: from.toISOString(),
        to: to.toISOString(),
        currencyCode: 'ETB',
        series,
        totals,
      },
    };
  }


  // ─── Analytics (restaurant view) ───────────────────────────────────────────

  async getBranchAnalytics(userId: string, query: BranchAnalyticsQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });

    const { range, from, to, days, now } = resolveAnalyticsWindow(query);

    // Restaurant/branch-scoped managers see their own branch store; central roles see all branch stores.
    let locationIds: string[];
    if (await this.access.hasCentralInventoryScope(ctx)) {
      const branchLocations = await this.prisma.inventoryLocation.findMany({
        where: {
          tenantId: ctx.tenantId!,
          type: 'BRANCH_STORE',
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      locationIds = branchLocations.map((l) => l.id);
    } else {
      if (!ctx.branchId) {
        throw new ForbiddenException('No restaurant branch on this account.');
      }
      const store = await this.locations.ensureDefaultLocation(
        ctx.tenantId!,
        ctx.branchId,
      );
      if (await this.locations.isStationInventoryEnabled(ctx.branchId)) {
        const branchLocs = await this.prisma.inventoryLocation.findMany({
          where: {
            tenantId: ctx.tenantId!,
            branchId: ctx.branchId,
            type: { in: ['BRANCH_STORE', 'STATION_STORE'] },
            status: 'ACTIVE',
          },
          select: { id: true },
        });
        locationIds = branchLocs.length
          ? branchLocs.map((l) => l.id)
          : [store.id];
      } else {
        locationIds = [store.id];
      }
    }

    const [entries, balances, incomingTransfers, change24h, ingredients] =
      await Promise.all([
        this.prisma.inventoryLedgerEntry.findMany({
          where: {
            tenantId: ctx.tenantId!,
            ...(locationIds.length ? { locationId: { in: locationIds } } : {}),
            createdAt: { gte: from, lte: to },
            entryType: {
              in: [
                'SALE_DEPLETE',
                'FOOD_LOG',
                'PRODUCE_CONSUME',
                'WASTE',
                'RECEIVE',
                'TRANSFER_IN',
              ],
            },
          },
          select: {
            createdAt: true,
            entryType: true,
            quantityDelta: true,
            unitCostSnapshot: true,
            ingredientId: true,
            ingredient: { select: { name: true, unit: true, unitCost: true } },
            orderItem: { select: { itemNameSnapshot: true } },
            note: true,
          },
          orderBy: { createdAt: 'asc' },
        }),
        this.prisma.inventoryStockBalance.findMany({
          where: {
            tenantId: ctx.tenantId!,
            ...(locationIds.length ? { locationId: { in: locationIds } } : {}),
          },
          select: {
            ingredientId: true,
            onHandQty: true,
            ingredient: {
              select: {
                name: true,
                unit: true,
                unitCost: true,
                parLevel: true,
              },
            },
          },
        }),
        this.prisma.inventoryTransfer.findMany({
          where: {
            tenantId: ctx.tenantId!,
            toLocationId: { in: locationIds },
            status: { in: ['SENT', 'IN_TRANSIT', 'ARRIVED'] },
          },
          select: {
            id: true,
            status: true,
            sentAt: true,
            fromLocation: { select: { name: true } },
            toLocation: { select: { name: true } },
            lines: {
              select: {
                ingredientId: true,
                quantitySent: true,
                ingredient: {
                  select: { name: true, unit: true, unitCost: true },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 20,
        }),
        this.prisma.inventoryLedgerEntry.groupBy({
          by: ['ingredientId'],
          where: {
            tenantId: ctx.tenantId!,
            ...(locationIds.length ? { locationId: { in: locationIds } } : {}),
            createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
          },
          _sum: { quantityDelta: true },
        }),
        this.prisma.inventoryIngredient.findMany({
          where: { tenantId: ctx.tenantId!, status: 'ACTIVE' },
          select: {
            id: true,
            name: true,
            unit: true,
            unitCost: true,
            parLevel: true,
            itemKind: true,
            categoryId: true,
            category: { select: { id: true, name: true } },
          },
          orderBy: { name: 'asc' },
        }),
      ]);

    const round3 = (v: number) => Math.round(v * 1000) / 1000;

    // Local (UTC+3) calendar day keys; toISOString would shift midnight boundaries.
    const localDayKey = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate(),
      ).padStart(2, '0')}`;

    type DayBucket = {
      date: string;
      used: number;
      waste: number;
      received: number;
    };
    const buckets = new Map<string, DayBucket>();
    const cursor = new Date(from);
    while (cursor <= to) {
      const key = localDayKey(cursor);
      buckets.set(key, { date: key, used: 0, waste: 0, received: 0 });
      cursor.setDate(cursor.getDate() + 1);
    }

    type ItemAgg = {
      ingredientId: string;
      name: string;
      unit: string;
      unitCost: number;
      itemKind: string;
      categoryId: string | null;
      categoryName: string | null;
      parLevel: number;
      onHandQty: number;
      incomingQty: number;
      usedQty: number;
      usedValue: number;
      wasteQty: number;
      wasteValue: number;
      change24h: number;
      dailyUsed: number[];
      dailyReceived: number[];
      usedBy: Map<string, number>;
    };
    const itemMap = new Map<string, ItemAgg>();
    const ensureItem = (
      id: string,
      name: string,
      unit: string,
      unitCost: number,
      meta?: {
        itemKind?: string | null;
        categoryId?: string | null;
        categoryName?: string | null;
      },
    ): ItemAgg => {
      let agg = itemMap.get(id);
      if (!agg) {
        agg = {
          ingredientId: id,
          name,
          unit,
          unitCost,
          itemKind: meta?.itemKind ?? 'RAW',
          categoryId: meta?.categoryId ?? null,
          categoryName: meta?.categoryName ?? null,
          parLevel: 0,
          onHandQty: 0,
          incomingQty: 0,
          usedQty: 0,
          usedValue: 0,
          wasteQty: 0,
          wasteValue: 0,
          change24h: 0,
          dailyUsed: new Array<number>(days).fill(0),
          dailyReceived: new Array<number>(days).fill(0),
          usedBy: new Map(),
        };
        itemMap.set(id, agg);
      } else if (meta) {
        if (meta.itemKind) agg.itemKind = meta.itemKind;
        if (meta.categoryId !== undefined) agg.categoryId = meta.categoryId;
        if (meta.categoryName !== undefined)
          agg.categoryName = meta.categoryName;
      }
      return agg;
    };

    const bucketDates = Array.from(buckets.keys());
    const bucketIndex = new Map(bucketDates.map((d, i) => [d, i]));
    const change24hByIngredient = new Map(
      change24h.map((r) => [r.ingredientId, num(r._sum.quantityDelta)]),
    );

    for (const ingredient of ingredients) {
      const agg = ensureItem(
        ingredient.id,
        ingredient.name,
        ingredient.unit,
        num(ingredient.unitCost),
        {
          itemKind: ingredient.itemKind,
          categoryId: ingredient.categoryId,
          categoryName: ingredient.category?.name ?? null,
        },
      );
      agg.parLevel = num(ingredient.parLevel);
      agg.change24h = change24hByIngredient.get(ingredient.id) ?? 0;
    }

    type MenuIngAgg = {
      ingredientId: string;
      name: string;
      unit: string;
      totalQty: number;
      value: number;
      daily: number[];
    };
    type MenuAgg = { name: string; ingredients: Map<string, MenuIngAgg> };
    const menuMap = new Map<string, MenuAgg>();

    for (const balance of balances) {
      const agg = ensureItem(
        balance.ingredientId,
        balance.ingredient.name,
        balance.ingredient.unit,
        num(balance.ingredient.unitCost),
      );
      agg.onHandQty += num(balance.onHandQty);
    }

    for (const transfer of incomingTransfers) {
      for (const line of transfer.lines) {
        const agg = ensureItem(
          line.ingredientId,
          line.ingredient.name,
          line.ingredient.unit,
          num(line.ingredient.unitCost),
        );
        agg.incomingQty += num(line.quantitySent);
      }
    }

    for (const entry of entries) {
      const qty = Math.abs(num(entry.quantityDelta));
      const unitCost =
        entry.unitCostSnapshot != null
          ? num(entry.unitCostSnapshot)
          : num(entry.ingredient.unitCost);
      const value = roundMoney(qty * unitCost);
      const key = localDayKey(entry.createdAt);
      const bucket = buckets.get(key);

      if (entry.entryType === 'RECEIVE' || entry.entryType === 'TRANSFER_IN') {
        if (bucket) bucket.received += qty;
        const idx = bucketIndex.get(key);
        if (idx !== undefined) {
          const rAgg = ensureItem(
            entry.ingredientId,
            entry.ingredient.name,
            entry.ingredient.unit,
            num(entry.ingredient.unitCost),
          );
          rAgg.dailyReceived[idx] += qty;
        }
        continue;
      }

      const agg = ensureItem(
        entry.ingredientId,
        entry.ingredient.name,
        entry.ingredient.unit,
        num(entry.ingredient.unitCost),
      );

      if (entry.entryType === 'WASTE') {
        if (bucket) bucket.waste += qty;
        agg.wasteQty += qty;
        agg.wasteValue += value;
      } else {
        if (bucket) bucket.used += qty;
        const idx = bucketIndex.get(key);
        if (idx !== undefined) agg.dailyUsed[idx] += qty;
        agg.usedQty += qty;
        agg.usedValue += value;
        const foodLogName =
          entry.entryType === 'FOOD_LOG'
            ? entry.note?.split(' × ')[1]?.split(' · ')[0]?.trim() || 'Food log'
            : null;
        const label =
          entry.entryType === 'PRODUCE_CONSUME'
            ? 'Kitchen production'
            : foodLogName ||
              entry.orderItem?.itemNameSnapshot ||
              'Other sales';
        agg.usedBy.set(label, (agg.usedBy.get(label) ?? 0) + qty);

        if (
          entry.entryType === 'SALE_DEPLETE' ||
          entry.entryType === 'FOOD_LOG'
        ) {
          const menuName =
            foodLogName ||
            entry.orderItem?.itemNameSnapshot ||
            'Other sales';
          let menuAgg = menuMap.get(menuName);
          if (!menuAgg) {
            menuAgg = { name: menuName, ingredients: new Map() };
            menuMap.set(menuName, menuAgg);
          }
          let ingAgg = menuAgg.ingredients.get(entry.ingredientId);
          if (!ingAgg) {
            ingAgg = {
              ingredientId: entry.ingredientId,
              name: entry.ingredient.name,
              unit: entry.ingredient.unit,
              totalQty: 0,
              value: 0,
              daily: new Array<number>(days).fill(0),
            };
            menuAgg.ingredients.set(entry.ingredientId, ingAgg);
          }
          ingAgg.totalQty += qty;
          ingAgg.value += value;
          if (idx !== undefined) ingAgg.daily[idx] += qty;
        }
      }
    }

    let usedQty = 0;
    let usedValue = 0;
    let wasteQty = 0;
    let wasteValue = 0;
    let stockValue = 0;
    const lowStockIds = new Set<string>();
    for (const agg of itemMap.values()) {
      usedQty += agg.usedQty;
      usedValue += agg.usedValue;
      wasteQty += agg.wasteQty;
      wasteValue += agg.wasteValue;
      stockValue += agg.onHandQty * agg.unitCost;
      if (agg.parLevel > 0 && agg.onHandQty <= agg.parLevel) {
        lowStockIds.add(agg.ingredientId);
      }
    }

    return {
      data: {
        range,
        from: from.toISOString(),
        to: to.toISOString(),
        summary: {
          usedQty: round3(usedQty),
          usedValue: roundMoney(usedValue),
          wasteQty: round3(wasteQty),
          wasteValue: roundMoney(wasteValue),
          incomingCount: incomingTransfers.length,
          stockValue: roundMoney(stockValue),
          lowStockCount: lowStockIds.size,
        },
        trend: Array.from(buckets.values()).map((b) => ({
          date: b.date,
          used: round3(b.used),
          waste: round3(b.waste),
          received: round3(b.received),
        })),
        incomingTransfers: incomingTransfers.map((t) => ({
          id: t.id,
          status: t.status,
          fromName: t.fromLocation?.name ?? null,
          toName: t.toLocation?.name ?? null,
          sentAt: t.sentAt?.toISOString() ?? null,
        })),
        items: Array.from(itemMap.values())
          .map((a) => ({
            ingredientId: a.ingredientId,
            name: a.name,
            unit: a.unit,
            itemKind: a.itemKind,
            categoryId: a.categoryId,
            categoryName: a.categoryName,
            onHandQty: round3(a.onHandQty),
            incomingQty: round3(a.incomingQty),
            usedQty: round3(a.usedQty),
            usedValue: roundMoney(a.usedValue),
            wasteQty: round3(a.wasteQty),
            wasteValue: roundMoney(a.wasteValue),
            change24h: round3(a.change24h),
            dailyUsed: a.dailyUsed.map((v) => round3(v)),
            dailyReceived: a.dailyReceived.map((v) => round3(v)),
            usedBy: Array.from(a.usedBy.entries())
              .map(([label, qty]) => ({ label, qty: round3(qty) }))
              .sort((x, y) => y.qty - x.qty),
          }))
          .sort(
            (x, y) =>
              y.usedQty - x.usedQty ||
              y.onHandQty - x.onHandQty ||
              x.name.localeCompare(y.name),
          ),
        menuItems: Array.from(menuMap.values())
          .map((m) => {
            const ingredients = Array.from(m.ingredients.values())
              .map((i) => ({
                ingredientId: i.ingredientId,
                name: i.name,
                unit: i.unit,
                totalQty: round3(i.totalQty),
                value: roundMoney(i.value),
                daily: i.daily.map((v) => round3(v)),
              }))
              .sort((a, b) => b.totalQty - a.totalQty);
            const value = ingredients.reduce((sum, i) => sum + i.value, 0);
            return { name: m.name, value: roundMoney(value), ingredients };
          })
          .sort((a, b) => b.value - a.value),
      },
    };
  }


  async getCentralAnalytics(userId: string, query: BranchAnalyticsQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can view central analytics.',
    );

    const { range, from, to, days, now } = resolveAnalyticsWindow(query);

    const main = await this.access.findMainWarehouse(ctx.tenantId!);
    if (!main) {
      throw new BadRequestException(
        'Enable a main warehouse before viewing central analytics.',
      );
    }

    const [
      entries,
      balances,
      change24h,
      ingredients,
      transfers,
      pendingRequests,
      inTransitCount,
    ] = await Promise.all([
      this.prisma.inventoryLedgerEntry.findMany({
        where: {
          tenantId: ctx.tenantId!,
          locationId: main.id,
          createdAt: { gte: from, lte: to },
          entryType: { in: ['RECEIVE', 'TRANSFER_OUT', 'WASTE'] },
        },
        select: {
          createdAt: true,
          entryType: true,
          quantityDelta: true,
          unitCostSnapshot: true,
          ingredientId: true,
          vendorId: true,
          vendor: { select: { name: true } },
          ingredient: { select: { name: true, unit: true, unitCost: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.inventoryStockBalance.findMany({
        where: { tenantId: ctx.tenantId!, locationId: main.id },
        select: {
          ingredientId: true,
          onHandQty: true,
          ingredient: {
            select: { name: true, unit: true, unitCost: true, parLevel: true },
          },
        },
      }),
      this.prisma.inventoryLedgerEntry.groupBy({
        by: ['ingredientId'],
        where: {
          tenantId: ctx.tenantId!,
          locationId: main.id,
          createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
        },
        _sum: { quantityDelta: true },
      }),
      this.prisma.inventoryIngredient.findMany({
        where: { tenantId: ctx.tenantId!, status: 'ACTIVE' },
        select: {
          id: true,
          name: true,
          unit: true,
          unitCost: true,
          parLevel: true,
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.inventoryTransfer.findMany({
        where: {
          tenantId: ctx.tenantId!,
          fromLocationId: main.id,
          status: { in: ['SENT', 'IN_TRANSIT', 'ARRIVED', 'RECEIVED'] },
          sentAt: { gte: from, lte: to },
        },
        select: {
          status: true,
          sentAt: true,
          toLocation: { select: { name: true } },
          lines: {
            select: {
              ingredientId: true,
              quantitySent: true,
              ingredient: {
                select: { name: true, unit: true, unitCost: true },
              },
            },
          },
        },
        orderBy: { sentAt: 'asc' },
      }),
      this.prisma.inventorySupplyRequest.findMany({
        where: {
          tenantId: ctx.tenantId!,
          toLocationId: main.id,
          status: 'SUBMITTED',
        },
        include: this.supply.supplyInclude(),
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      this.prisma.inventoryTransfer.count({
        where: {
          tenantId: ctx.tenantId!,
          fromLocationId: main.id,
          status: { in: ['SENT', 'IN_TRANSIT', 'ARRIVED'] },
        },
      }),
    ]);

    const round3 = (v: number) => Math.round(v * 1000) / 1000;

    // Local (UTC+3) calendar day keys; toISOString would shift midnight boundaries.
    const localDayKey = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate(),
      ).padStart(2, '0')}`;

    type DayBucket = { date: string; received: number; sent: number };
    const buckets = new Map<string, DayBucket>();
    const cursor = new Date(from);
    while (cursor <= to) {
      const key = localDayKey(cursor);
      buckets.set(key, { date: key, received: 0, sent: 0 });
      cursor.setDate(cursor.getDate() + 1);
    }
    const bucketDates = Array.from(buckets.keys());
    const bucketIndex = new Map(bucketDates.map((d, i) => [d, i]));

    type ItemAgg = {
      ingredientId: string;
      name: string;
      unit: string;
      unitCost: number;
      parLevel: number;
      onHandQty: number;
      receivedQty: number;
      receivedValue: number;
      sentQty: number;
      sentValue: number;
      wasteQty: number;
      wasteValue: number;
      change24h: number;
      dailyReceived: number[];
      dailySent: number[];
    };
    const itemMap = new Map<string, ItemAgg>();
    const ensureItem = (
      id: string,
      name: string,
      unit: string,
      unitCost: number,
    ): ItemAgg => {
      let agg = itemMap.get(id);
      if (!agg) {
        agg = {
          ingredientId: id,
          name,
          unit,
          unitCost,
          parLevel: 0,
          onHandQty: 0,
          receivedQty: 0,
          receivedValue: 0,
          sentQty: 0,
          sentValue: 0,
          wasteQty: 0,
          wasteValue: 0,
          change24h: 0,
          dailyReceived: new Array<number>(days).fill(0),
          dailySent: new Array<number>(days).fill(0),
        };
        itemMap.set(id, agg);
      }
      return agg;
    };

    const change24hByIngredient = new Map(
      change24h.map((r) => [r.ingredientId, num(r._sum.quantityDelta)]),
    );

    for (const ingredient of ingredients) {
      const agg = ensureItem(
        ingredient.id,
        ingredient.name,
        ingredient.unit,
        num(ingredient.unitCost),
      );
      agg.parLevel = num(ingredient.parLevel);
      agg.change24h = change24hByIngredient.get(ingredient.id) ?? 0;
    }

    for (const balance of balances) {
      const agg = ensureItem(
        balance.ingredientId,
        balance.ingredient.name,
        balance.ingredient.unit,
        num(balance.ingredient.unitCost),
      );
      agg.onHandQty += num(balance.onHandQty);
    }

    type VendorAgg = {
      vendorName: string;
      qty: number;
      value: number;
      daily: number[];
    };
    const vendorMap = new Map<string, VendorAgg>();

    type BranchAgg = {
      branchName: string;
      qty: number;
      value: number;
      daily: number[];
    };
    const branchMap = new Map<string, BranchAgg>();

    for (const entry of entries) {
      const qty = Math.abs(num(entry.quantityDelta));
      const unitCost =
        entry.unitCostSnapshot != null
          ? num(entry.unitCostSnapshot)
          : num(entry.ingredient.unitCost);
      const value = roundMoney(qty * unitCost);
      const key = localDayKey(entry.createdAt);
      const bucket = buckets.get(key);
      const idx = bucketIndex.get(key);

      if (entry.entryType === 'RECEIVE') {
        if (bucket) bucket.received += qty;
        const agg = ensureItem(
          entry.ingredientId,
          entry.ingredient.name,
          entry.ingredient.unit,
          num(entry.ingredient.unitCost),
        );
        agg.receivedQty += qty;
        agg.receivedValue += value;
        if (idx !== undefined) agg.dailyReceived[idx] += qty;

        const vendorKey = entry.vendorId ?? 'unknown';
        let vAgg = vendorMap.get(vendorKey);
        if (!vAgg) {
          vAgg = {
            vendorName: entry.vendor?.name ?? 'Unknown vendor',
            qty: 0,
            value: 0,
            daily: new Array<number>(days).fill(0),
          };
          vendorMap.set(vendorKey, vAgg);
        }
        vAgg.qty += qty;
        vAgg.value += value;
        if (idx !== undefined) vAgg.daily[idx] += qty;
      } else if (entry.entryType === 'TRANSFER_OUT') {
        if (bucket) bucket.sent += qty;
        const agg = ensureItem(
          entry.ingredientId,
          entry.ingredient.name,
          entry.ingredient.unit,
          num(entry.ingredient.unitCost),
        );
        agg.sentQty += qty;
        agg.sentValue += value;
        if (idx !== undefined) agg.dailySent[idx] += qty;
      } else if (entry.entryType === 'WASTE') {
        const agg = ensureItem(
          entry.ingredientId,
          entry.ingredient.name,
          entry.ingredient.unit,
          num(entry.ingredient.unitCost),
        );
        agg.wasteQty += qty;
        agg.wasteValue += value;
      }
    }

    for (const transfer of transfers) {
      const key = transfer.sentAt ? localDayKey(transfer.sentAt) : null;
      const idx = key ? bucketIndex.get(key) : undefined;
      const branchName = transfer.toLocation?.name ?? 'Unknown branch';
      let bAgg = branchMap.get(branchName);
      if (!bAgg) {
        bAgg = {
          branchName,
          qty: 0,
          value: 0,
          daily: new Array<number>(days).fill(0),
        };
        branchMap.set(branchName, bAgg);
      }
      for (const line of transfer.lines) {
        const qty = num(line.quantitySent);
        bAgg.qty += qty;
        bAgg.value += roundMoney(qty * num(line.ingredient.unitCost));
        if (idx !== undefined) bAgg.daily[idx] += qty;
      }
    }

    let receivedQty = 0;
    let receivedValue = 0;
    let sentQty = 0;
    let sentValue = 0;
    let wasteQty = 0;
    let wasteValue = 0;
    let stockValue = 0;
    const lowStockIds = new Set<string>();
    for (const agg of itemMap.values()) {
      receivedQty += agg.receivedQty;
      receivedValue += agg.receivedValue;
      sentQty += agg.sentQty;
      sentValue += agg.sentValue;
      wasteQty += agg.wasteQty;
      wasteValue += agg.wasteValue;
      stockValue += agg.onHandQty * agg.unitCost;
      if (agg.parLevel > 0 && agg.onHandQty <= agg.parLevel) {
        lowStockIds.add(agg.ingredientId);
      }
    }

    return {
      data: {
        range,
        from: from.toISOString(),
        to: to.toISOString(),
        summary: {
          receivedQty: round3(receivedQty),
          receivedValue: roundMoney(receivedValue),
          sentQty: round3(sentQty),
          sentValue: roundMoney(sentValue),
          wasteQty: round3(wasteQty),
          wasteValue: roundMoney(wasteValue),
          pendingRequests: pendingRequests.length,
          inTransit: inTransitCount,
          stockValue: roundMoney(stockValue),
          lowStockCount: lowStockIds.size,
        },
        trend: Array.from(buckets.values()).map((b) => ({
          date: b.date,
          received: round3(b.received),
          sent: round3(b.sent),
        })),
        items: Array.from(itemMap.values())
          .map((a) => ({
            ingredientId: a.ingredientId,
            name: a.name,
            unit: a.unit,
            onHandQty: round3(a.onHandQty),
            receivedQty: round3(a.receivedQty),
            receivedValue: roundMoney(a.receivedValue),
            sentQty: round3(a.sentQty),
            sentValue: roundMoney(a.sentValue),
            wasteQty: round3(a.wasteQty),
            wasteValue: roundMoney(a.wasteValue),
            change24h: round3(a.change24h),
            dailyReceived: a.dailyReceived.map((v) => round3(v)),
            dailySent: a.dailySent.map((v) => round3(v)),
          }))
          .sort(
            (x, y) =>
              y.sentQty - x.sentQty ||
              y.receivedQty - x.receivedQty ||
              y.onHandQty - x.onHandQty ||
              x.name.localeCompare(y.name),
          ),
        sentPerBranch: Array.from(branchMap.values())
          .map((b) => ({
            branchName: b.branchName,
            qty: round3(b.qty),
            value: roundMoney(b.value),
            daily: b.daily.map((v) => round3(v)),
          }))
          .sort((x, y) => y.qty - x.qty),
        receivedPerVendor: Array.from(vendorMap.values())
          .map((v) => ({
            vendorName: v.vendorName,
            qty: round3(v.qty),
            value: roundMoney(v.value),
            daily: v.daily.map((n) => round3(n)),
          }))
          .sort((x, y) => y.qty - x.qty),
        pendingRequests: pendingRequests.map((r) => ({
          id: r.id,
          status: r.status,
          fromName: r.fromLocation?.name ?? null,
          note: r.note,
          requestedAt: r.createdAt.toISOString(),
          lines: r.lines.map((l) => ({
            ingredientId: l.ingredientId,
            name: l.ingredient.name,
            unit: l.ingredient.unit,
            quantityRequested: round3(num(l.quantityRequested)),
          })),
        })),
      },
    };
  }


  async getLedgerEntry(userId: string, id: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const row = await this.prisma.inventoryLedgerEntry.findFirst({
      where: { id, tenantId: ctx.tenantId! },
      include: {
        ingredient: true,
        location: {
          select: {
            id: true,
            name: true,
            type: true,
            code: true,
            branch: { select: { id: true, name: true } },
          },
        },
        vendor: {
          select: { id: true, name: true, type: true, phone: true },
        },
        createdBy: {
          select: {
            id: true,
            employeeDisplayName: true,
          },
        },
      },
    });
    if (!row) {
      throw new NotFoundException('Ledger entry not found.');
    }
    if (!(await this.access.hasCentralInventoryScope(ctx)) && ctx.branchId) {
      const store = await this.locations.ensureDefaultLocation(
        ctx.tenantId!,
        ctx.branchId,
      );
      if (row.locationId && row.locationId !== store.id) {
        throw new ForbiddenException(
          'You can only view ledger entries for your restaurant store.',
        );
      }
    }
    return { data: this.toLedgerDto(row) };
  }


  private toLedgerDto(r: {
    id: string;
    entryType: string;
    quantityDelta: Prisma.Decimal;
    unitCostSnapshot: Prisma.Decimal | null;
    note: string | null;
    supplierNote: string | null;
    invoiceRef: string | null;
    orderItemId: string | null;
    countSessionId: string | null;
    transferId: string | null;
    productionBatchId: string | null;
    locationId: string | null;
    createdAt: Date;
    ingredient: {
      id: string;
      name: string;
      unit: string;
      unitCost: Prisma.Decimal;
    };
    location?: {
      id: string;
      name: string;
      type: string;
      code: string;
      branch: { id: string; name: string } | null;
    } | null;
    vendor?: {
      id: string;
      name: string;
      type: string;
      phone: string | null;
    } | null;
    createdBy?: { id: string; employeeDisplayName: string } | null;
  }) {
    const quantityDelta = num(r.quantityDelta);
    const unitCost =
      r.unitCostSnapshot != null
        ? num(r.unitCostSnapshot)
        : num(r.ingredient.unitCost);
    return {
      id: r.id,
      entryType: r.entryType,
      quantityDelta,
      unitCostSnapshot:
        r.unitCostSnapshot != null ? num(r.unitCostSnapshot) : null,
      unitCost,
      lineValue: roundMoney(quantityDelta * unitCost),
      note: r.note,
      supplierNote: r.supplierNote,
      invoiceRef: r.invoiceRef,
      vendor: r.vendor
        ? {
            id: r.vendor.id,
            name: r.vendor.name,
            type: r.vendor.type,
            phone: r.vendor.phone,
          }
        : null,
      orderItemId: r.orderItemId,
      countSessionId: r.countSessionId,
      transferId: r.transferId,
      productionBatchId: r.productionBatchId,
      locationId: r.locationId,
      createdAt: r.createdAt.toISOString(),
      ingredient: {
        id: r.ingredient.id,
        name: r.ingredient.name,
        unit: r.ingredient.unit,
      },
      location: r.location
        ? {
            id: r.location.id,
            name: r.location.name,
            type: r.location.type,
            code: r.location.code,
            branchName: r.location.branch?.name ?? null,
          }
        : null,
      createdByName: r.createdBy?.employeeDisplayName ?? null,
    };
  }

  // ─── Daily Store Sheet Matrix ───────────────────────────────────────────────

  async getStoreSheet(userId: string, query: StoreSheetQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const scopedId = await this.locations.resolveScopedLocationId(
      ctx,
      query.locationId,
    );

    let location = scopedId
      ? await this.prisma.inventoryLocation.findFirst({
          where: { id: scopedId, tenantId: ctx.tenantId!, status: 'ACTIVE' },
          select: {
            id: true,
            name: true,
            code: true,
            type: true,
            branchId: true,
            branch: { select: { id: true, name: true, timezone: true } },
            station: { select: { id: true, name: true } },
          },
        })
      : null;

    if (scopedId && !location) {
      throw new NotFoundException('Inventory location not found.');
    }

    if (!location) {
      if (ctx.branchId) {
        const fallback = await this.locations.ensureDefaultLocation(
          ctx.tenantId!,
          ctx.branchId,
        );
        location = await this.prisma.inventoryLocation.findFirst({
          where: { id: fallback.id },
          select: {
            id: true,
            name: true,
            code: true,
            type: true,
            branchId: true,
            branch: { select: { id: true, name: true, timezone: true } },
            station: { select: { id: true, name: true } },
          },
        });
      } else {
        location = await this.prisma.inventoryLocation.findFirst({
          where: { tenantId: ctx.tenantId!, status: 'ACTIVE' },
          orderBy: [{ isDefault: 'desc' }, { type: 'asc' }, { name: 'asc' }],
          select: {
            id: true,
            name: true,
            code: true,
            type: true,
            branchId: true,
            branch: { select: { id: true, name: true, timezone: true } },
            station: { select: { id: true, name: true } },
          },
        });
      }
    }

    const timeZone = location?.branch?.timezone || 'Africa/Addis_Ababa';
    const { range, fromYmd, toYmd, todayYmd, fromStart, toEnd, days } =
      resolveStoreSheetWindow(query, timeZone);

    const tenant = await this.prisma.tenant.findFirst({
      where: { id: ctx.tenantId! },
      select: { displayName: true },
    });

    if (!location) {
      return {
        data: {
          range,
          from: fromYmd,
          to: toYmd,
          fromIso: fromStart.toISOString(),
          toIso: toEnd.toISOString(),
          restaurantName: tenant?.displayName ?? '',
          location: null,
          days: days.map((date) => ({ date, isFuture: date > todayYmd })),
          items: [],
          summary: {
            totalItems: 0,
            activeItems: 0,
            totalInQty: 0,
            totalOutQty: 0,
          },
        },
      };
    }

    const [ingredients, balances, entries] = await Promise.all([
      this.prisma.inventoryIngredient.findMany({
        where: { tenantId: ctx.tenantId!, status: 'ACTIVE' },
        select: {
          id: true,
          name: true,
          unit: true,
          unitCost: true,
          parLevel: true,
          itemKind: true,
          categoryId: true,
          category: { select: { id: true, name: true } },
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.inventoryStockBalance.findMany({
        where: { tenantId: ctx.tenantId!, locationId: location.id },
        select: { ingredientId: true, onHandQty: true },
      }),
      this.prisma.inventoryLedgerEntry.findMany({
        where: {
          tenantId: ctx.tenantId!,
          locationId: location.id,
          createdAt: { gte: fromStart },
        },
        select: {
          ingredientId: true,
          quantityDelta: true,
          createdAt: true,
        },
      }),
    ]);

    const matrix = computeStoreSheetMatrix({
      days,
      todayYmd,
      timeZone,
      ingredients: ingredients.map((ing) => ({
        id: ing.id,
        name: ing.name,
        unit: ing.unit,
        unitCost: num(ing.unitCost),
        parLevel: num(ing.parLevel),
        itemKind: ing.itemKind,
        categoryId: ing.categoryId,
        categoryName: ing.category?.name ?? null,
      })),
      balances: balances.map((b) => ({
        ingredientId: b.ingredientId,
        onHandQty: num(b.onHandQty),
      })),
      entriesSinceFrom: entries.map((e) => ({
        ingredientId: e.ingredientId,
        quantityDelta: num(e.quantityDelta),
        createdAt: e.createdAt,
      })),
      filters: {
        q: query.q,
        categoryId: query.categoryId,
        itemKind: query.itemKind,
        onlyActive: query.onlyActive === 'true',
      },
    });

    return {
      data: {
        range,
        from: fromYmd,
        to: toYmd,
        fromIso: fromStart.toISOString(),
        toIso: toEnd.toISOString(),
        restaurantName: tenant?.displayName ?? '',
        location: {
          id: location.id,
          name: location.name,
          code: location.code,
          type: location.type,
          branchId: location.branchId,
          branchName: location.branch?.name ?? null,
          stationName: location.station?.name ?? null,
        },
        days: matrix.days,
        items: matrix.items,
        summary: matrix.summary,
      },
    };
  }
}
