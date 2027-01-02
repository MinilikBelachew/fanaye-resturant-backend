import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { ResetStockDto } from '../dto/inventory.dto';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

@Injectable()
export class InventoryStockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly locations: InventoryLocationsService,
    private readonly access: InventoryAccessService,
  ) {}

  async applyDelta(
    db: Prisma.TransactionClient | PrismaService,
    ctx: {
      tenantId: string;
      branchId: string | null;
      staffMembershipId?: string | null;
      locationId?: string | null;
    },
    ingredientId: string,
    delta: Prisma.Decimal,
    meta: {
      entryType: string;
      note?: string | null;
      supplierNote?: string | null;
      invoiceRef?: string | null;
      vendorId?: string | null;
      unitCost?: number;
      orderItemId?: string;
      countSessionId?: string;
      setAbsolute?: Prisma.Decimal;
    },
  ) {
    let locationId = ctx.locationId ?? null;
    if (!locationId) {
      if (!ctx.branchId) {
        throw new BadRequestException(
          'locationId is required when no branch store is available.',
        );
      }
      locationId = (
        await this.locations.ensureDefaultLocation(ctx.tenantId, ctx.branchId, db)
      ).id;
    }

    // Atomic upsert + increment avoids lost updates under concurrent orders.
    await db.inventoryStockBalance.upsert({
      where: {
        locationId_ingredientId: { locationId, ingredientId },
      },
      create: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        locationId,
        ingredientId,
        onHandQty: meta.setAbsolute !== undefined ? meta.setAbsolute : delta,
      },
      update:
        meta.setAbsolute !== undefined
          ? { onHandQty: meta.setAbsolute }
          : { onHandQty: { increment: delta } },
    });

    await db.inventoryLedgerEntry.create({
      data: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        locationId,
        ingredientId,
        entryType: meta.entryType,
        quantityDelta: delta,
        unitCostSnapshot:
          meta.unitCost !== undefined ? dec(meta.unitCost) : null,
        note: meta.note ?? null,
        supplierNote: meta.supplierNote ?? null,
        invoiceRef: meta.invoiceRef ?? null,
        vendorId: meta.vendorId ?? null,
        orderItemId: meta.orderItemId ?? null,
        countSessionId: meta.countSessionId ?? null,
        createdByMembershipId: ctx.staffMembershipId ?? null,
      },
    });
  }

  /**
   * Zero tenant ingredient on-hand qty (the stock sales deplete).
   * Catalog, units, conversions, recipes, orders, and materials stay.
   */
  async resetTenantStock(userId: string, dto: ResetStockDto) {
    if (dto.confirm !== true) {
      throw new BadRequestException(
        'Set confirm to true to reset tenant stock quantities.',
      );
    }

    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'manage',
      message: 'Only the owner can reset tenant stock.',
    });
    if (ctx.roleCode !== 'OWNER_ADMIN') {
      throw new ForbiddenException('Only the owner can reset tenant stock.');
    }

    const tenantId = ctx.tenantId!;
    const balances = await this.prisma.inventoryStockBalance.findMany({
      where: { tenantId, onHandQty: { not: 0 } },
      include: {
        ingredient: { select: { unitCost: true } },
      },
    });

    let previousStockValue = new Prisma.Decimal(0);
    const locationIds = new Set<string>();

    await this.prisma.$transaction(
      async (tx) => {
        for (const row of balances) {
          const onHand = dec(row.onHandQty);
          if (onHand.isZero()) continue;
          const unitCost = Number(row.ingredient.unitCost ?? 0);
          previousStockValue = previousStockValue.plus(onHand.mul(unitCost));
          const delta = onHand.negated();

          if (row.locationId) {
            locationIds.add(row.locationId);
            await this.applyDelta(
              tx,
              {
                tenantId,
                branchId: row.branchId,
                locationId: row.locationId,
                staffMembershipId: ctx.staffMembershipId,
              },
              row.ingredientId,
              delta,
              {
                entryType: 'STOCK_RESET',
                note: 'Tenant stock reset',
                unitCost,
                setAbsolute: dec(0),
              },
            );
            continue;
          }

          await tx.inventoryStockBalance.update({
            where: { id: row.id },
            data: { onHandQty: 0 },
          });
          await tx.inventoryLedgerEntry.create({
            data: {
              tenantId,
              branchId: row.branchId,
              locationId: null,
              ingredientId: row.ingredientId,
              entryType: 'STOCK_RESET',
              quantityDelta: delta,
              unitCostSnapshot: dec(unitCost),
              note: 'Tenant stock reset',
              createdByMembershipId: ctx.staffMembershipId ?? null,
            },
          });
        }
      },
      { timeout: 60_000 },
    );

    return {
      tenantId,
      resetBalanceCount: balances.length,
      locationCount: locationIds.size,
      previousStockValueEtb: previousStockValue.toDecimalPlaces(2).toFixed(2),
      stockValueEtb: '0.00',
    };
  }
}
