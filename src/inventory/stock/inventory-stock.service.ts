import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

@Injectable()
export class InventoryStockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly locations: InventoryLocationsService,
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
}
