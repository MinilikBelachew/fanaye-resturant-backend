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


  async reverseForOrderItem(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
    },
    membershipId?: string | null,
  ): Promise<void> {
    const depleted = await tx.inventoryLedgerEntry.findMany({
      where: {
        orderItemId: orderItem.id,
        entryType: 'SALE_DEPLETE',
      },
    });
    if (depleted.length === 0) return;

    const alreadyReversed = await tx.inventoryLedgerEntry.findFirst({
      where: {
        orderItemId: orderItem.id,
        entryType: 'REVERSAL',
      },
    });
    if (alreadyReversed) return;

    for (const entry of depleted) {
      await this.stock.applyDelta(
        tx,
        {
          tenantId: orderItem.tenantId,
          branchId: orderItem.branchId,
          ...(entry.locationId ? { locationId: entry.locationId } : {}),
          staffMembershipId: membershipId ?? null,
        },
        entry.ingredientId,
        dec(entry.quantityDelta).negated(),
        {
          entryType: 'REVERSAL',
          orderItemId: orderItem.id,
          note: 'Cancel reverse',
        },
      );
    }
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
