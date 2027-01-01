import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { InventoryStockService } from '../stock/inventory-stock.service';
import { roundMoney4 } from '../inventory-money';
import { roundQty, toBaseQty } from '../units';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryRecipesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly locations: InventoryLocationsService,
    private readonly stock: InventoryStockService,
  ) {}


  // ─── Order hooks (public for OrdersModule) ─────────────────────────────────

  async depleteForOrderItem(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
      menuItemId: string | null;
      quantity: number;
    },
    membershipId?: string | null,
  ): Promise<void> {
    if (!orderItem.menuItemId) return;

    const already = await tx.inventoryLedgerEntry.findFirst({
      where: {
        orderItemId: orderItem.id,
        entryType: 'SALE_DEPLETE',
      },
    });
    if (already) return;

    const recipe = await tx.menuItemRecipeLine.findMany({
      where: { menuItemId: orderItem.menuItemId },
      include: {
        ingredient: {
          select: { standardYieldPercent: true, unit: true, name: true },
        },
      },
    });
    if (recipe.length === 0) return;

    const [stationInventoryEnabled, branchSettings] = await Promise.all([
      this.locations.isStationInventoryEnabled(orderItem.branchId, tx),
      typeof tx.branchSettings?.findUnique === 'function'
        ? tx.branchSettings.findUnique({
            where: { branchId: orderItem.branchId },
            select: { blockOrdersOnZeroStock: true },
          })
        : Promise.resolve(null),
    ]);
    const blockOnZero = branchSettings?.blockOrdersOnZeroStock ?? false;

    let depleteLocation: { id: string; name: string } | null = null;
    let dishName = 'Menu item';

    if (stationInventoryEnabled || blockOnZero) {
      const orderItemRow =
        typeof tx.orderItem?.findUnique === 'function'
          ? await tx.orderItem.findUnique({
              where: { id: orderItem.id },
              select: {
                currentPreparationStationId: true,
                itemNameSnapshot: true,
              },
            })
          : null;
      let targetStationId = orderItemRow?.currentPreparationStationId ?? null;
      const needsMenuLookup =
        (stationInventoryEnabled && !targetStationId) ||
        (blockOnZero && !orderItemRow?.itemNameSnapshot);
      const menuItemRow =
        needsMenuLookup && typeof tx.menuItem?.findUnique === 'function'
          ? await tx.menuItem.findUnique({
              where: { id: orderItem.menuItemId },
              select: { preparationStationId: true, name: true },
            })
          : null;
      if (!targetStationId) {
        targetStationId = menuItemRow?.preparationStationId ?? null;
      }
      dishName = orderItemRow?.itemNameSnapshot || menuItemRow?.name || 'Menu item';

      if (stationInventoryEnabled && targetStationId) {
        const stationStore = await this.locations.findStationStoreForStation(
          orderItem.tenantId,
          orderItem.branchId,
          targetStationId,
          tx,
        );
        if (stationStore) {
          depleteLocation = { id: stationStore.id, name: stationStore.name };
        }
      }

      if (blockOnZero && !depleteLocation) {
        const defaultStore = await this.locations.ensureDefaultLocation(
          orderItem.tenantId,
          orderItem.branchId,
          tx,
        );
        depleteLocation = { id: defaultStore.id, name: defaultStore.name };
      }
    }

    // Sort by ingredientId so FOR UPDATE row locks follow a consistent canonical order across concurrent orders.
    const sortedRecipe = [...recipe].sort((a, b) =>
      a.ingredientId.localeCompare(b.ingredientId),
    );
    const preparedLines: Array<{
      ingredientId: string;
      name: string;
      unit: string;
      epTotalBase: number;
      apTotalBase: number;
      yieldPct: number;
      yieldFrac: number;
    }> = [];
    const requiredTotals = new Map<
      string,
      { name: string; unit: string; apTotalBase: Prisma.Decimal }
    >();

    for (const line of sortedRecipe) {
      // Recipe qty is editable portion (EP) in the line's typed unit.
      // Convert the full line amount (per-serving × order qty) before rounding so
      // pack multiples land cleanly (e.g. 96 cups → exactly 1 kilo, not 0.9984).
      const typedUnit = line.unit ?? line.ingredient.unit;
      const epTotalTyped =
        num(line.quantityPerServing) * num(orderItem.quantity);
      const epTotalBase = await toBaseQty(
        tx,
        orderItem.tenantId,
        epTotalTyped,
        typedUnit,
        line.ingredient.unit,
        line.ingredient.name,
      );
      // Convert EP to purchased (AP) using yield %, then round once.
      const yieldPct = num(line.ingredient.standardYieldPercent);
      const yieldFrac = yieldPct > 0 && yieldPct <= 100 ? yieldPct / 100 : 1;
      const apTotalBase = roundQty(epTotalBase / yieldFrac);

      preparedLines.push({
        ingredientId: line.ingredientId,
        name: line.ingredient.name,
        unit: line.ingredient.unit,
        epTotalBase,
        apTotalBase,
        yieldPct,
        yieldFrac,
      });

      const prev = requiredTotals.get(line.ingredientId);
      const prevDec = prev ? prev.apTotalBase : dec(0);
      requiredTotals.set(line.ingredientId, {
        name: line.ingredient.name,
        unit: line.ingredient.unit,
        apTotalBase: prevDec.plus(dec(apTotalBase)),
      });
    }

    if (blockOnZero && depleteLocation) {
      for (const [ingredientId, req] of requiredTotals.entries()) {
        if (req.apTotalBase.lte(0)) continue;
        let onHandDec = dec(0);
        if (typeof tx.$queryRaw === 'function') {
          const rows = await tx.$queryRaw<
            Array<{ on_hand_qty: Prisma.Decimal | string | number }>
          >(
            Prisma.sql`SELECT on_hand_qty FROM inventory_stock_balances WHERE location_id = ${depleteLocation.id}::uuid AND ingredient_id = ${ingredientId}::uuid FOR UPDATE`,
          );
          if (rows.length > 0 && rows[0]?.on_hand_qty != null) {
            onHandDec = dec(rows[0].on_hand_qty);
          }
        } else if (typeof tx.inventoryStockBalance?.findUnique === 'function') {
          const row = await tx.inventoryStockBalance.findUnique({
            where: {
              locationId_ingredientId: {
                locationId: depleteLocation.id,
                ingredientId,
              },
            },
            select: { onHandQty: true },
          });
          if (row?.onHandQty != null) {
            onHandDec = dec(row.onHandQty);
          }
        }

        if (onHandDec.lt(req.apTotalBase)) {
          const haveStr = String(roundQty(Number(onHandDec)));
          const needStr = String(roundQty(Number(req.apTotalBase)));
          const message = `Not enough "${req.name}" at ${depleteLocation.name} for "${dishName}" (have ${haveStr} ${req.unit}, need ${needStr} ${req.unit}).`;
          throw new UnprocessableEntityException({
            status: 422,
            code: 'INSUFFICIENT_INGREDIENT_STOCK',
            message,
            errors: { ingredient: message },
          });
        }
      }
    }

    for (const line of preparedLines) {
      const delta = dec(line.apTotalBase).negated();
      await this.stock.applyDelta(
        tx,
        {
          tenantId: orderItem.tenantId,
          branchId: orderItem.branchId,
          ...(depleteLocation ? { locationId: depleteLocation.id } : {}),
          staffMembershipId: membershipId ?? null,
        },
        line.ingredientId,
        delta,
        {
          entryType: 'SALE_DEPLETE',
          orderItemId: orderItem.id,
          note:
            line.yieldFrac < 1
              ? `Recipe depletion (EP ${roundQty(line.epTotalBase)} → AP ${roundMoney4(line.apTotalBase)} @ ${line.yieldPct}% yield)`
              : 'Recipe depletion',
        },
      );
    }
  }


  private async loadNetUnreversedEntries(
    tx: Prisma.TransactionClient,
    orderItemId: string,
  ): Promise<
    Array<{
      ingredientId: string;
      locationId: string | null;
      remainingDepleted: Prisma.Decimal;
    }>
  > {
    const entries = await tx.inventoryLedgerEntry.findMany({
      where: {
        orderItemId,
        entryType: { in: ['SALE_DEPLETE', 'REVERSAL'] },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (entries.length === 0) return [];

    const buckets = new Map<
      string,
      {
        ingredientId: string;
        locationId: string | null;
        netDelta: Prisma.Decimal;
      }
    >();
    for (const entry of entries) {
      const key = `${entry.ingredientId}:${entry.locationId ?? 'BRANCH'}`;
      const prev = buckets.get(key);
      const nextDelta = (prev ? prev.netDelta : dec(0)).plus(
        dec(entry.quantityDelta),
      );
      buckets.set(key, {
        ingredientId: entry.ingredientId,
        locationId: entry.locationId ?? null,
        netDelta: nextDelta,
      });
    }

    const out: Array<{
      ingredientId: string;
      locationId: string | null;
      remainingDepleted: Prisma.Decimal;
    }> = [];
    for (const bucket of buckets.values()) {
      // Negative netDelta means ingredients are still depleted for this item.
      if (bucket.netDelta.lt(0)) {
        out.push({
          ingredientId: bucket.ingredientId,
          locationId: bucket.locationId,
          remainingDepleted: bucket.netDelta.negated(),
        });
      }
    }
    return out;
  }

  async reverseForOrderItem(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
    },
    membershipId?: string | null,
    note = 'Cancel reverse',
  ): Promise<void> {
    const remaining = await this.loadNetUnreversedEntries(tx, orderItem.id);
    if (remaining.length === 0) return;

    for (const entry of remaining) {
      await this.stock.applyDelta(
        tx,
        {
          tenantId: orderItem.tenantId,
          branchId: orderItem.branchId,
          ...(entry.locationId ? { locationId: entry.locationId } : {}),
          staffMembershipId: membershipId ?? null,
        },
        entry.ingredientId,
        entry.remainingDepleted,
        {
          entryType: 'REVERSAL',
          orderItemId: orderItem.id,
          note,
        },
      );
    }
  }

  async reverseQuantityForOrderItem(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
    },
    opts: {
      previousQty: number;
      reduceQty: number;
      note?: string;
    },
    membershipId?: string | null,
  ): Promise<
    Array<{
      ingredientId: string;
      locationId: string | null;
      qty: Prisma.Decimal;
    }>
  > {
    if (opts.previousQty <= 0 || opts.reduceQty <= 0) return [];
    const remaining = await this.loadNetUnreversedEntries(tx, orderItem.id);
    if (remaining.length === 0) return [];

    const reversed: Array<{
      ingredientId: string;
      locationId: string | null;
      qty: Prisma.Decimal;
    }> = [];

    for (const entry of remaining) {
      const share =
        opts.reduceQty >= opts.previousQty
          ? entry.remainingDepleted
          : entry.remainingDepleted
              .mul(opts.reduceQty)
              .div(opts.previousQty)
              .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
      const clamped = share.gt(entry.remainingDepleted)
        ? entry.remainingDepleted
        : share;
      if (clamped.lte(0)) continue;

      await this.stock.applyDelta(
        tx,
        {
          tenantId: orderItem.tenantId,
          branchId: orderItem.branchId,
          ...(entry.locationId ? { locationId: entry.locationId } : {}),
          staffMembershipId: membershipId ?? null,
        },
        entry.ingredientId,
        clamped,
        {
          entryType: 'REVERSAL',
          orderItemId: orderItem.id,
          note: opts.note ?? `Quantity reduced by ${opts.reduceQty}`,
        },
      );
      reversed.push({
        ingredientId: entry.ingredientId,
        locationId: entry.locationId,
        qty: clamped,
      });
    }
    return reversed;
  }

  async recordWasteForOrderItemAdjustment(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
    },
    wasteOrderItemId: string,
    opts: {
      previousQty: number;
      wasteQty: number;
      note?: string;
    },
    membershipId?: string | null,
  ): Promise<void> {
    const reversed = await this.reverseQuantityForOrderItem(
      tx,
      orderItem,
      {
        previousQty: opts.previousQty,
        reduceQty: opts.wasteQty,
        note: 'Reclassify cooked mistake to waste ledger',
      },
      membershipId,
    );
    for (const entry of reversed) {
      await this.stock.applyDelta(
        tx,
        {
          tenantId: orderItem.tenantId,
          branchId: orderItem.branchId,
          ...(entry.locationId ? { locationId: entry.locationId } : {}),
          staffMembershipId: membershipId ?? null,
        },
        entry.ingredientId,
        entry.qty.negated(),
        {
          entryType: 'WASTE',
          orderItemId: wasteOrderItemId,
          note: opts.note ?? 'Cooked by mistake (customer not billed)',
        },
      );
    }
  }

  /**
   * Deplete recipe (or same-name ingredient) stock for a food log.
   * Does not block on zero stock: the food is already gone.
   */
  async depleteForFoodLog(
    tx: Prisma.TransactionClient,
    opts: {
      tenantId: string;
      branchId: string;
      menuItemId: string;
      menuItemName: string;
      quantity: number;
      preparationStationId?: string | null;
      membershipId?: string | null;
      note: string;
    },
  ): Promise<
    Array<{
      ingredientId: string;
      name: string;
      unit: string;
      quantity: number;
    }>
  > {
    const recipe = await tx.menuItemRecipeLine.findMany({
      where: { menuItemId: opts.menuItemId },
      include: {
        ingredient: {
          select: { standardYieldPercent: true, unit: true, name: true },
        },
      },
    });

    type Line = {
      ingredientId: string;
      quantityPerServing: number;
      unit: string | null;
      ingredient: {
        standardYieldPercent: Prisma.Decimal | null;
        unit: string;
        name: string;
      };
    };

    let lines: Line[] = recipe.map((line) => ({
      ingredientId: line.ingredientId,
      quantityPerServing: num(line.quantityPerServing),
      unit: line.unit,
      ingredient: line.ingredient,
    }));

    if (lines.length === 0) {
      const fallback = await tx.inventoryIngredient.findFirst({
        where: {
          tenantId: opts.tenantId,
          status: 'ACTIVE',
          name: { equals: opts.menuItemName, mode: 'insensitive' },
        },
        select: {
          id: true,
          name: true,
          unit: true,
          standardYieldPercent: true,
        },
      });
      if (!fallback) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'FOOD_LOG_NO_STOCK_LINK',
          message: `"${opts.menuItemName}" has no recipe and no matching inventory item, so stock cannot be reduced.`,
        });
      }
      lines = [
        {
          ingredientId: fallback.id,
          quantityPerServing: 1,
          unit: fallback.unit,
          ingredient: {
            standardYieldPercent: fallback.standardYieldPercent,
            unit: fallback.unit,
            name: fallback.name,
          },
        },
      ];
    }

    const stationInventoryEnabled =
      await this.locations.isStationInventoryEnabled(opts.branchId, tx);
    const branchStore = await this.locations.ensureDefaultLocation(
      opts.tenantId,
      opts.branchId,
      tx,
    );
    let stationStore: { id: string } | null = null;
    if (stationInventoryEnabled && opts.preparationStationId) {
      stationStore = await this.locations.findStationStoreForStation(
        opts.tenantId,
        opts.branchId,
        opts.preparationStationId,
        tx,
      );
    }

    const depleted: Array<{
      ingredientId: string;
      name: string;
      unit: string;
      quantity: number;
    }> = [];
    const sorted = [...lines].sort((a, b) =>
      a.ingredientId.localeCompare(b.ingredientId),
    );

    for (const line of sorted) {
      const typedUnit = line.unit ?? line.ingredient.unit;
      const epTotalTyped = line.quantityPerServing * opts.quantity;
      const epTotalBase = await toBaseQty(
        tx,
        opts.tenantId,
        epTotalTyped,
        typedUnit,
        line.ingredient.unit,
        line.ingredient.name,
      );
      const yieldPct = num(line.ingredient.standardYieldPercent);
      const yieldFrac = yieldPct > 0 && yieldPct <= 100 ? yieldPct / 100 : 1;
      const apTotalBase = roundQty(epTotalBase / yieldFrac);
      if (apTotalBase <= 0) continue;

      // Kitchen shelves only hold stock after a transfer. If the station
      // does not have enough, reduce the restaurant store the inventory
      // board shows by default.
      let locationId = branchStore.id;
      if (stationStore) {
        const stationQty = await this.onHandQty(
          tx,
          stationStore.id,
          line.ingredientId,
        );
        if (stationQty >= apTotalBase) {
          locationId = stationStore.id;
        }
      }

      await this.stock.applyDelta(
        tx,
        {
          tenantId: opts.tenantId,
          branchId: opts.branchId,
          locationId,
          staffMembershipId: opts.membershipId ?? null,
        },
        line.ingredientId,
        dec(apTotalBase).negated(),
        {
          entryType: 'FOOD_LOG',
          note: opts.note,
        },
      );
      depleted.push({
        ingredientId: line.ingredientId,
        name: line.ingredient.name,
        unit: line.ingredient.unit,
        quantity: apTotalBase,
      });
    }

    return depleted;
  }

  private async onHandQty(
    tx: Prisma.TransactionClient,
    locationId: string,
    ingredientId: string,
  ): Promise<number> {
    const row = await tx.inventoryStockBalance.findUnique({
      where: {
        locationId_ingredientId: { locationId, ingredientId },
      },
      select: { onHandQty: true },
    });
    return num(row?.onHandQty);
  }

  async replaceRecipeLines(
    tx: Prisma.TransactionClient,
    tenantId: string,
    menuItemId: string,
    lines: {
      ingredientId: string;
      quantityPerServing: number;
      unit?: string;
    }[],
  ): Promise<void> {
    await tx.menuItemRecipeLine.deleteMany({ where: { menuItemId } });
    if (lines.length === 0) return;
    const converted = await Promise.all(
      lines.map(async (l) => {
        const ingredient = await tx.inventoryIngredient.findFirst({
          where: { id: l.ingredientId, tenantId },
          select: { id: true, unit: true, name: true },
        });
        if (!ingredient) {
          throw new NotFoundException(
            `Ingredient ${l.ingredientId} not found.`,
          );
        }
        const typedUnit = l.unit ?? ingredient.unit;
        await toBaseQty(
          tx,
          tenantId,
          l.quantityPerServing,
          typedUnit,
          ingredient.unit,
          ingredient.name,
        );
        return {
          ingredientId: l.ingredientId,
          quantityPerServing: roundQty(l.quantityPerServing),
          unit: typedUnit,
        };
      }),
    );
    await tx.menuItemRecipeLine.createMany({
      data: converted.map((l, index) => ({
        tenantId,
        menuItemId,
        ingredientId: l.ingredientId,
        quantityPerServing: dec(l.quantityPerServing),
        unit: l.unit,
        sortOrder: index,
      })),
    });
  }
}
