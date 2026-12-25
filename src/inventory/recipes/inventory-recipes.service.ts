import { Injectable, NotFoundException } from '@nestjs/common';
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

    let depleteLocationId: string | undefined;
    if (await this.locations.isStationInventoryEnabled(orderItem.branchId, tx)) {
      const orderItemRow = await tx.orderItem.findUnique({
        where: { id: orderItem.id },
        select: { currentPreparationStationId: true },
      });
      let targetStationId = orderItemRow?.currentPreparationStationId ?? null;
      if (!targetStationId) {
        const menuItemRow = await tx.menuItem.findUnique({
          where: { id: orderItem.menuItemId },
          select: { preparationStationId: true },
        });
        targetStationId = menuItemRow?.preparationStationId ?? null;
      }
      if (targetStationId) {
        const stationStore = await this.locations.findStationStoreForStation(
          orderItem.tenantId,
          orderItem.branchId,
          targetStationId,
          tx,
        );
        depleteLocationId = stationStore?.id;
      }
    }

    for (const line of recipe) {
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
      const delta = dec(apTotalBase).negated();
      await this.stock.applyDelta(
        tx,
        {
          tenantId: orderItem.tenantId,
          branchId: orderItem.branchId,
          ...(depleteLocationId ? { locationId: depleteLocationId } : {}),
          staffMembershipId: membershipId ?? null,
        },
        line.ingredientId,
        delta,
        {
          entryType: 'SALE_DEPLETE',
          orderItemId: orderItem.id,
          note:
            yieldFrac < 1
              ? `Recipe depletion (EP ${roundQty(epTotalBase)} → AP ${roundMoney4(apTotalBase)} @ ${yieldPct}% yield)`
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
