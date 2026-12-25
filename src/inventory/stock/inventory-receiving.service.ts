import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { OpsEventType } from '../../realtime/ops-events';
import {
  CreatePurchaseHandoverDto,
  InventoryListQueryDto,
  PostYieldTestDto,
  ReceiveStockBatchDto,
  ReceiveStockDto,
  RejectPurchaseHandoverDto,
  UpdateYieldTestDto,
  WasteStockDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryIngredientsService } from '../catalog/inventory-ingredients.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { InventoryStockService } from './inventory-stock.service';
import { pageOf } from '../inventory-page';
import { roundMoney, roundMoney4 } from '../inventory-money';
import { withConversionNote } from '../inventory-convert';
import { emitInventoryEvent } from '../inventory-notify';
import { roundQty, toBaseQty } from '../units';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryReceivingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
    private readonly locations: InventoryLocationsService,
    private readonly ingredients: InventoryIngredientsService,
    private readonly stock: InventoryStockService,
    private readonly opsNotify: OpsNotifyService,
  ) {}


  // ─── Receive / Waste ───────────────────────────────────────────────────────

  async receive(userId: string, dto: ReceiveStockDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'receive',
      message: 'Receiving purchases requires receive or inventory management permission.',
    });
    const ingredient = await this.ingredients.findIngredient(ctx, dto.ingredientId);
    let vendor: any = null;
    if (dto.vendorId) {
      vendor = await this.prisma.vendor.findFirst({
        where: {
          id: dto.vendorId,
          tenantId: ctx.tenantId!,
          status: 'ACTIVE',
        },
      });
      if (!vendor) {
        throw new BadRequestException('Vendor not found or inactive.');
      }
    }
    const qty = dec(
      roundQty(
        await toBaseQty(
          this.prisma,
          ctx.tenantId!,
          dto.quantity,
          dto.unit,
          ingredient.unit,
          ingredient.name,
        ),
      ),
    );
    await this.prisma.$transaction(async (tx) => {
      const location = await this.locations.resolveLocationForWrite(
        ctx,
        dto.locationId,
        tx,
      );
      const balanceBranchId =
        location.type === 'MAIN_WAREHOUSE'
          ? null
          : (location.branchId ?? ctx.branchId ?? null);
      await this.stock.applyDelta(
        tx,
        {
          tenantId: ctx.tenantId!,
          branchId: balanceBranchId,
          locationId: location.id,
          staffMembershipId: ctx.staffMembershipId,
        },
        ingredient.id,
        qty,
        {
          entryType: 'RECEIVE',
          unitCost: dto.unitCost,
          vendorId: vendor?.id ?? null,
          note: withConversionNote(
            dto.note,
            dto.quantity,
            dto.unit,
            qty,
            ingredient.unit,
          ),
          supplierNote: dto.supplierNote,
          invoiceRef: dto.invoiceRef,
        },
      );
      if (dto.unitCost !== undefined) {
        await tx.inventoryIngredient.update({
          where: { id: ingredient.id },
          data: { unitCost: dec(dto.unitCost) },
        });
      }
    });
    const refreshed = await this.prisma.inventoryIngredient.findUniqueOrThrow({
      where: { id: ingredient.id },
      include: { balances: true },
    });
    return { data: this.ingredients.toIngredientDto(refreshed, dto.locationId) };
  }


  async receiveBatch(userId: string, dto: ReceiveStockBatchDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'receive',
      message: 'Receiving purchases requires receive or inventory management permission.',
    });
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('At least one item must be received.');
    }
    let vendor: any = null;
    if (dto.vendorId) {
      vendor = await this.prisma.vendor.findFirst({
        where: {
          id: dto.vendorId,
          tenantId: ctx.tenantId!,
          status: 'ACTIVE',
        },
      });
      if (!vendor) {
        throw new BadRequestException('Vendor not found or inactive.');
      }
    }

    // Pre-validate all ingredients and pre-calculate base quantities
    const preparedItems: {
      ingredient: any;
      qty: any;
      item: (typeof dto.items)[number];
    }[] = [];

    for (const item of dto.items) {
      const ingredient = await this.ingredients.findIngredient(ctx, item.ingredientId);
      const qty = dec(
        roundQty(
          await toBaseQty(
            this.prisma,
            ctx.tenantId!,
            item.quantity,
            item.unit,
            ingredient.unit,
            ingredient.name,
          ),
        ),
      );
      preparedItems.push({ ingredient, qty, item });
    }

    // Atomic transaction for all items
    await this.prisma.$transaction(async (tx) => {
      const location = await this.locations.resolveLocationForWrite(
        ctx,
        dto.locationId,
        tx,
      );
      const balanceBranchId =
        location.type === 'MAIN_WAREHOUSE'
          ? null
          : (location.branchId ?? ctx.branchId ?? null);

      for (const { ingredient, qty, item } of preparedItems) {
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: balanceBranchId,
            locationId: location.id,
            staffMembershipId: ctx.staffMembershipId,
          },
          ingredient.id,
          qty,
          {
            entryType: 'RECEIVE',
            unitCost: item.unitCost,
            vendorId: vendor?.id ?? null,
            note: withConversionNote(
              dto.note,
              item.quantity,
              item.unit,
              qty,
              ingredient.unit,
            ),
            invoiceRef: dto.invoiceRef,
          },
        );
        if (item.unitCost !== undefined) {
          await tx.inventoryIngredient.update({
            where: { id: ingredient.id },
            data: { unitCost: dec(item.unitCost) },
          });
        }
      }
    });

    return {
      data: {
        receivedCount: preparedItems.length,
        vendorId: vendor?.id ?? null,
        vendorName: vendor?.name ?? null,
        invoiceRef: dto.invoiceRef ?? null,
      },
    };
  }


  // ─── Purchase Handovers (Purchaser → Storekeeper) ──────────────────────────

  async listPurchaseHandovers(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['purchase', 'receive', 'manage', 'read'],
      message: 'Purchase handovers require purchase or inventory permission.',
    });
    const { page, limit, skip } = pageOf(query);
    const isPurchaser = ctx.roleCode === 'PURCHASER';

    const where: Prisma.InventoryPurchaseHandoverWhereInput = {
      tenantId: ctx.tenantId!,
    };

    if (isPurchaser) {
      if (!ctx.staffMembershipId) {
        return {
          data: [],
          meta: { page, limit, total: 0, totalPages: 1, pendingCount: 0 },
        };
      }
      where.purchasedByMembershipId = ctx.staffMembershipId;
      if (query.locationId) {
        where.locationId = query.locationId;
      }
    } else {
      const scopedLocationId = await this.locations.resolveScopedLocationId(
        ctx,
        query.locationId,
      );
      if (scopedLocationId) {
        where.locationId = scopedLocationId;
      }
    }

    const pendingWhere: Prisma.InventoryPurchaseHandoverWhereInput = {
      ...where,
      status: 'PENDING',
    };

    if (query.status && query.status !== 'ALL') {
      where.status = query.status.toUpperCase();
    }

    if (query.q?.trim()) {
      const q = query.q.trim();
      where.OR = [
        { invoiceRef: { contains: q, mode: 'insensitive' } },
        { note: { contains: q, mode: 'insensitive' } },
        { vendor: { name: { contains: q, mode: 'insensitive' } } },
        {
          lines: {
            some: {
              ingredient: { name: { contains: q, mode: 'insensitive' } },
            },
          },
        },
      ];
    }

    const [total, pendingCount, rows] = await Promise.all([
      this.prisma.inventoryPurchaseHandover.count({ where }),
      this.prisma.inventoryPurchaseHandover.count({ where: pendingWhere }),
      this.prisma.inventoryPurchaseHandover.findMany({
        where,
        include: {
          location: {
            select: {
              id: true,
              name: true,
              code: true,
              type: true,
              branchId: true,
              branch: { select: { id: true, name: true, displayCode: true } },
            },
          },
          vendor: {
            select: { id: true, name: true, type: true, phone: true },
          },
          purchasedBy: {
            select: { id: true, employeeDisplayName: true },
          },
          decidedBy: {
            select: { id: true, employeeDisplayName: true },
          },
          lines: {
            include: {
              ingredient: {
                select: {
                  id: true,
                  name: true,
                  unit: true,
                  imageUrl: true,
                  itemKind: true,
                },
              },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((row) => this.toPurchaseHandoverDto(row)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        pendingCount,
      },
    };
  }


  async createPurchaseHandover(
    userId: string,
    dto: CreatePurchaseHandoverDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['purchase', 'receive', 'manage'],
      message: 'Submitting a purchase requires purchase permission.',
    });

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('At least one purchased item is required.');
    }

    let vendor: { id: string; name: string } | null = null;
    if (dto.vendorId) {
      const found = await this.prisma.vendor.findFirst({
        where: {
          id: dto.vendorId,
          tenantId: ctx.tenantId!,
          status: 'ACTIVE',
        },
        select: { id: true, name: true },
      });
      if (!found) {
        throw new BadRequestException('Vendor not found or inactive.');
      }
      vendor = found;
    }

    const preparedLines: {
      ingredientId: string;
      quantity: Prisma.Decimal;
      unit: string | null;
      unitCost: Prisma.Decimal | null;
    }[] = [];

    const ingredients = await this.prisma.inventoryIngredient.findMany({
      where: {
        tenantId: ctx.tenantId!,
        id: { in: dto.items.map((item) => item.ingredientId) },
      },
      select: { id: true, name: true, unit: true },
    });
    const byId = new Map(ingredients.map((item) => [item.id, item]));
    for (const item of dto.items) {
      const ingredient = byId.get(item.ingredientId);
      if (!ingredient) throw new NotFoundException('Ingredient not found.');
      const unitTrimmed = item.unit?.trim() || null;
      await toBaseQty(
        this.prisma,
        ctx.tenantId!,
        item.quantity,
        unitTrimmed ?? undefined,
        ingredient.unit,
        ingredient.name,
      );
      preparedLines.push({
        ingredientId: ingredient.id,
        quantity: dec(item.quantity),
        unit: unitTrimmed,
        unitCost: item.unitCost !== undefined ? dec(item.unitCost) : null,
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const location = await this.locations.resolveLocationForPurchase(
        ctx,
        dto.locationId,
        tx,
      );
      return tx.inventoryPurchaseHandover.create({
        data: {
          tenantId: ctx.tenantId!,
          locationId: location.id,
          vendorId: vendor?.id ?? null,
          status: 'PENDING',
          invoiceRef: dto.invoiceRef?.trim() || null,
          receiptUrl: dto.receiptUrl?.trim() || null,
          note: dto.note?.trim() || null,
          purchasedByMembershipId: ctx.staffMembershipId ?? null,
          lines: {
            create: preparedLines,
          },
        },
        include: {
          location: {
            select: {
              id: true,
              name: true,
              code: true,
              type: true,
              branchId: true,
              branch: { select: { id: true, name: true, displayCode: true } },
            },
          },
          vendor: {
            select: { id: true, name: true, type: true, phone: true },
          },
          purchasedBy: {
            select: { id: true, employeeDisplayName: true },
          },
          decidedBy: {
            select: { id: true, employeeDisplayName: true },
          },
          lines: {
            include: {
              ingredient: {
                select: {
                  id: true,
                  name: true,
                  unit: true,
                  imageUrl: true,
                  itemKind: true,
                },
              },
            },
          },
        },
      });
    });

    const handoverBranchId = created.location.branchId ?? ctx.branchId ?? '';
    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      created.location.branchId ?? ctx.branchId,
      OpsEventType.INVENTORY_PURCHASE_HANDOVER_CREATED,
      `New purchase handover for ${created.location.name}`,
      vendor
        ? `From ${vendor.name} (${preparedLines.length} items)`
        : `${preparedLines.length} items`,
      { handoverId: created.id, locationId: created.locationId },
    );
    try {
      await this.opsNotify.notifyStorekeepers({
        type: OpsEventType.INVENTORY_PURCHASE_HANDOVER_CREATED,
        tenantId: ctx.tenantId!,
        branchId: handoverBranchId,
        severity: 'ATTENTION',
        relatedEntityType: 'PurchaseHandover',
        relatedEntityId: created.id,
        title: `New purchase handover for ${created.location.name}`,
        body: vendor
          ? `From ${vendor.name} (${preparedLines.length} items)`
          : `${preparedLines.length} items`,
        payload: { handoverId: created.id, locationId: created.locationId },
      });
    } catch {
      // Notification failure must not block purchase submission
    }

    return { data: this.toPurchaseHandoverDto(created) };
  }


  async acceptPurchaseHandover(userId: string, handoverId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['receive', 'manage'],
      message: 'Only storekeepers or managers can accept purchase handovers.',
    });

    const updated = await this.prisma.$transaction(async (tx) => {
      const handover = await tx.inventoryPurchaseHandover.findFirst({
        where: { id: handoverId, tenantId: ctx.tenantId! },
        include: {
          location: true,
          purchasedBy: { select: { id: true, employeeDisplayName: true } },
          lines: {
            include: {
              ingredient: true,
            },
          },
        },
      });
      if (!handover) {
        throw new NotFoundException('Purchase handover not found.');
      }
      if (handover.status !== 'PENDING') {
        throw new ConflictException(
          `This handover has already been ${handover.status.toLowerCase()}.`,
        );
      }

      if (!(await this.access.hasCentralInventoryScope(ctx))) {
        const store = await this.locations.ensureDefaultLocation(
          ctx.tenantId!,
          ctx.branchId!,
          tx,
        );
        if (handover.locationId !== store.id) {
          throw new ForbiddenException(
            'You can only accept handovers for your restaurant store.',
          );
        }
      }

      const claimed = await tx.inventoryPurchaseHandover.updateMany({
        where: { id: handover.id, status: 'PENDING' },
        data: {
          status: 'ACCEPTED',
          decidedByMembershipId: ctx.staffMembershipId ?? null,
          decidedAt: new Date(),
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Handover was already processed.');
      }

      const balanceBranchId =
        handover.location.type === 'MAIN_WAREHOUSE'
          ? null
          : (handover.location.branchId ?? ctx.branchId ?? null);
      const purchaserLabel = handover.purchasedBy?.employeeDisplayName
        ? `Purchaser: ${handover.purchasedBy.employeeDisplayName}`
        : null;

      for (const line of handover.lines) {
        const lineQty = Number(line.quantity);
        const baseQty = dec(
          roundQty(
            await toBaseQty(
              tx,
              ctx.tenantId!,
              lineQty,
              line.unit ?? undefined,
              line.ingredient.unit,
              line.ingredient.name,
            ),
          ),
        );
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: balanceBranchId,
            locationId: handover.locationId,
            staffMembershipId: ctx.staffMembershipId,
          },
          line.ingredientId,
          baseQty,
          {
            entryType: 'RECEIVE',
            unitCost:
              line.unitCost != null ? Number(line.unitCost) : undefined,
            vendorId: handover.vendorId ?? null,
            note: withConversionNote(
              handover.note ?? undefined,
              lineQty,
              line.unit ?? undefined,
              baseQty,
              line.ingredient.unit,
            ),
            supplierNote: purchaserLabel ?? undefined,
            invoiceRef: handover.invoiceRef ?? undefined,
          },
        );
        if (line.unitCost != null) {
          await tx.inventoryIngredient.update({
            where: { id: line.ingredientId },
            data: { unitCost: line.unitCost },
          });
        }
      }

      return tx.inventoryPurchaseHandover.findUniqueOrThrow({
        where: { id: handover.id },
        include: {
          location: {
            select: {
              id: true,
              name: true,
              code: true,
              type: true,
              branchId: true,
              branch: { select: { id: true, name: true, displayCode: true } },
            },
          },
          vendor: {
            select: { id: true, name: true, type: true, phone: true },
          },
          purchasedBy: {
            select: { id: true, employeeDisplayName: true },
          },
          decidedBy: {
            select: { id: true, employeeDisplayName: true },
          },
          lines: {
            include: {
              ingredient: {
                select: {
                  id: true,
                  name: true,
                  unit: true,
                  imageUrl: true,
                  itemKind: true,
                },
              },
            },
          },
        },
      });
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      updated.location.branchId ?? ctx.branchId,
      OpsEventType.INVENTORY_PURCHASE_HANDOVER_ACCEPTED,
      `Purchase handover accepted at ${updated.location.name}`,
      `${updated.lines.length} items added to stock`,
      { handoverId: updated.id, locationId: updated.locationId },
    );

    return { data: this.toPurchaseHandoverDto(updated) };
  }


  async rejectPurchaseHandover(
    userId: string,
    handoverId: string,
    dto: RejectPurchaseHandoverDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['receive', 'manage'],
      message: 'Only storekeepers or managers can reject purchase handovers.',
    });

    const handover = await this.prisma.inventoryPurchaseHandover.findFirst({
      where: { id: handoverId, tenantId: ctx.tenantId! },
      include: { location: true },
    });
    if (!handover) {
      throw new NotFoundException('Purchase handover not found.');
    }
    if (handover.status !== 'PENDING') {
      throw new ConflictException(
        `This handover has already been ${handover.status.toLowerCase()}.`,
      );
    }

    if (!(await this.access.hasCentralInventoryScope(ctx))) {
      const store = await this.locations.ensureDefaultLocation(ctx.tenantId!, ctx.branchId!);
      if (handover.locationId !== store.id) {
        throw new ForbiddenException(
          'You can only reject handovers for your restaurant store.',
        );
      }
    }

    const updated = await this.prisma.inventoryPurchaseHandover.update({
      where: { id: handover.id },
      data: {
        status: 'REJECTED',
        rejectionReason: dto.reason?.trim() || null,
        decidedByMembershipId: ctx.staffMembershipId ?? null,
        decidedAt: new Date(),
      },
      include: {
        location: {
          select: {
            id: true,
            name: true,
            code: true,
            type: true,
            branchId: true,
            branch: { select: { id: true, name: true, displayCode: true } },
          },
        },
        vendor: {
          select: { id: true, name: true, type: true, phone: true },
        },
        purchasedBy: {
          select: { id: true, employeeDisplayName: true },
        },
        decidedBy: {
          select: { id: true, employeeDisplayName: true },
        },
        lines: {
          include: {
            ingredient: {
              select: {
                id: true,
                name: true,
                unit: true,
                imageUrl: true,
                itemKind: true,
              },
            },
          },
        },
      },
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      updated.location.branchId ?? ctx.branchId,
      OpsEventType.INVENTORY_PURCHASE_HANDOVER_REJECTED,
      `Purchase handover rejected`,
      updated.rejectionReason || `Rejected by ${ctx.displayName}`,
      { handoverId: updated.id, locationId: updated.locationId },
    );

    return { data: this.toPurchaseHandoverDto(updated) };
  }


  async cancelPurchaseHandover(userId: string, handoverId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['purchase', 'manage'],
      message: 'Cancelling a purchase requires purchase permission.',
    });

    const handover = await this.prisma.inventoryPurchaseHandover.findFirst({
      where: { id: handoverId, tenantId: ctx.tenantId! },
      include: { location: true },
    });
    if (!handover) {
      throw new NotFoundException('Purchase handover not found.');
    }
    if (handover.status !== 'PENDING') {
      throw new ConflictException(
        `This handover has already been ${handover.status.toLowerCase()}.`,
      );
    }
    if (
      ctx.roleCode === 'PURCHASER' &&
      handover.purchasedByMembershipId !== ctx.staffMembershipId
    ) {
      throw new ForbiddenException('You can only cancel your own purchases.');
    }

    const updated = await this.prisma.inventoryPurchaseHandover.update({
      where: { id: handover.id },
      data: {
        status: 'CANCELLED',
        rejectionReason: 'Cancelled by purchaser',
        decidedByMembershipId: ctx.staffMembershipId ?? null,
        decidedAt: new Date(),
      },
      include: {
        location: {
          select: {
            id: true,
            name: true,
            code: true,
            type: true,
            branchId: true,
            branch: { select: { id: true, name: true, displayCode: true } },
          },
        },
        vendor: {
          select: { id: true, name: true, type: true, phone: true },
        },
        purchasedBy: {
          select: { id: true, employeeDisplayName: true },
        },
        decidedBy: {
          select: { id: true, employeeDisplayName: true },
        },
        lines: {
          include: {
            ingredient: {
              select: {
                id: true,
                name: true,
                unit: true,
                imageUrl: true,
                itemKind: true,
              },
            },
          },
        },
      },
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      updated.location.branchId ?? ctx.branchId,
      OpsEventType.INVENTORY_PURCHASE_HANDOVER_REJECTED,
      'Purchase cancelled',
      `${ctx.displayName} cancelled a pending purchase`,
      { handoverId: updated.id, locationId: updated.locationId },
    );

    return { data: this.toPurchaseHandoverDto(updated) };
  }


  async waste(userId: string, dto: WasteStockDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      action: 'waste',
      strictAction: true,
      message: 'Wastage logging requires wastage permission.',
    });
    const ingredient = await this.ingredients.findIngredient(ctx, dto.ingredientId);
    const qty = dec(
      roundQty(
        await toBaseQty(
          this.prisma,
          ctx.tenantId!,
          dto.quantity,
          dto.unit,
          ingredient.unit,
          ingredient.name,
        ),
      ),
    );
    const location = await this.locations.resolveLocationForWrite(ctx, dto.locationId);
    await this.stock.applyDelta(
      this.prisma,
      {
        tenantId: ctx.tenantId!,
        branchId: location.branchId ?? ctx.branchId ?? null,
        locationId: location.id,
        staffMembershipId: ctx.staffMembershipId,
      },
      ingredient.id,
      qty.negated(),
      {
        entryType: 'WASTE',
        unitCost: num(ingredient.unitCost),
        note: withConversionNote(
          dto.note ?? 'Waste',
          dto.quantity,
          dto.unit,
          qty,
          ingredient.unit,
        ),
      },
    );
    const refreshed = await this.prisma.inventoryIngredient.findUniqueOrThrow({
      where: { id: ingredient.id },
      include: { balances: true },
    });
    return { data: this.ingredients.toIngredientDto(refreshed, location.id) };
  }


  /**
   * Single-SKU yield test (onion/potato style).
   * Yield% = usable ÷ purchased × 100.
   * Usable (EP) unit cost = AP unit cost ÷ yield fraction
   *   e.g. 40 ETB/kg ÷ 0.8 = 50 ETB per usable kg (0.2 kg trim carries its cost into the 0.8).
   */
  async listYieldTests(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const { page, limit, skip } = pageOf(query);
    const where: Prisma.InventoryYieldTestWhereInput = {
      tenantId: ctx.tenantId!,
      ...(query.locationId ? { locationId: query.locationId } : {}),
      ...(query.q?.trim()
        ? {
            ingredient: {
              name: { contains: query.q.trim(), mode: 'insensitive' },
            },
          }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.inventoryYieldTest.count({ where }),
      this.prisma.inventoryYieldTest.findMany({
        where,
        include: this.yieldTestInclude(),
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    return {
      data: rows.map((r) => this.toYieldTestDto(r)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }


  async postYieldTest(userId: string, dto: PostYieldTestDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'create',
      message: 'Not allowed to post yield tests.',
    });

    if (dto.usableQuantity > dto.purchasedQuantity) {
      throw new BadRequestException(
        'Usable quantity cannot exceed purchased quantity.',
      );
    }

    const ingredient = await this.ingredients.findIngredient(ctx, dto.ingredientId);
    const location = await this.locations.resolveLocationForWrite(
      ctx,
      dto.locationId,
      this.prisma,
    );

    const typedUnit = dto.unit ?? ingredient.unit;
    const purchased = roundQty(
      await toBaseQty(
        this.prisma,
        ctx.tenantId!,
        dto.purchasedQuantity,
        typedUnit,
        ingredient.unit,
        ingredient.name,
      ),
    );
    const usable = roundQty(
      await toBaseQty(
        this.prisma,
        ctx.tenantId!,
        dto.usableQuantity,
        typedUnit,
        ingredient.unit,
        ingredient.name,
      ),
    );
    const trimQty = roundMoney4(purchased - usable);
    const yieldPercent = roundMoney((usable / purchased) * 100);
    const yieldFraction = usable / purchased;
    const apUnitCost = num(ingredient.unitCost);
    const epUnitCost =
      yieldFraction > 0 ? roundMoney4(apUnitCost / yieldFraction) : apUnitCost;
    const writeOffTrim = dto.writeOffTrim !== false;
    const note = dto.note?.trim() || null;

    if (writeOffTrim) {
      const bal = await this.prisma.inventoryStockBalance.findUnique({
        where: {
          locationId_ingredientId: {
            locationId: location.id,
            ingredientId: ingredient.id,
          },
        },
      });
      const onHand = num(bal?.onHandQty);
      if (onHand < purchased) {
        throw new BadRequestException(
          `Not enough "${ingredient.name}" at ${location.name} for this yield test (have ${onHand}, purchased ${purchased}). Receive stock first, or turn off write-off.`,
        );
      }
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.inventoryIngredient.update({
        where: { id: ingredient.id },
        data: { standardYieldPercent: dec(yieldPercent) },
      });

      if (writeOffTrim && trimQty > 0) {
        const balanceBranchId =
          location.type === 'MAIN_WAREHOUSE'
            ? null
            : (location.branchId ?? ctx.branchId ?? null);
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: balanceBranchId,
            locationId: location.id,
            staffMembershipId: ctx.staffMembershipId,
          },
          ingredient.id,
          dec(trimQty).negated(),
          {
            entryType: 'YIELD_TRIM',
            unitCost: apUnitCost,
            note:
              note ||
              `Yield test ${yieldPercent}% · trim ${trimQty} ${ingredient.unit}`,
          },
        );
      }

      return tx.inventoryYieldTest.create({
        data: {
          tenantId: ctx.tenantId!,
          locationId: location.id,
          ingredientId: ingredient.id,
          unit: typedUnit,
          purchasedQuantity: dec(purchased),
          usableQuantity: dec(usable),
          trimQuantity: dec(trimQty),
          yieldPercent: dec(yieldPercent),
          apUnitCost: dec(apUnitCost),
          epUnitCost: dec(epUnitCost),
          wroteOffTrim: writeOffTrim && trimQty > 0,
          note,
          postedByMembershipId: ctx.staffMembershipId,
        },
        include: this.yieldTestInclude(),
      });
    });

    return { data: this.toYieldTestDto(created) };
  }


  async updateYieldTest(userId: string, id: string, dto: UpdateYieldTestDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'update',
      message: 'Not allowed to edit yield tests.',
    });

    const existing = await this.prisma.inventoryYieldTest.findFirst({
      where: { id, tenantId: ctx.tenantId! },
      include: { ingredient: true },
    });
    if (!existing) throw new NotFoundException('Yield test not found.');

    const typedUnit = dto.unit ?? existing.unit ?? existing.ingredient.unit;
    const hasNewQuantity =
      dto.purchasedQuantity !== undefined || dto.usableQuantity !== undefined;
    const purchased =
      dto.purchasedQuantity !== undefined
        ? roundQty(
            await toBaseQty(
              this.prisma,
              ctx.tenantId!,
              dto.purchasedQuantity,
              typedUnit,
              existing.ingredient.unit,
              existing.ingredient.name,
            ),
          )
        : num(existing.purchasedQuantity);
    const usable =
      dto.usableQuantity !== undefined
        ? roundQty(
            await toBaseQty(
              this.prisma,
              ctx.tenantId!,
              dto.usableQuantity,
              typedUnit,
              existing.ingredient.unit,
              existing.ingredient.name,
            ),
          )
        : num(existing.usableQuantity);
    if (usable > purchased) {
      throw new BadRequestException(
        'Usable quantity cannot exceed purchased quantity.',
      );
    }

    const trimQty = roundMoney4(purchased - usable);
    const yieldPercent = roundMoney((usable / purchased) * 100);
    const yieldFraction = usable / purchased;
    const apUnitCost = num(existing.ingredient.unitCost);
    const epUnitCost =
      yieldFraction > 0 ? roundMoney4(apUnitCost / yieldFraction) : apUnitCost;

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.inventoryYieldTest.update({
        where: { id },
        data: {
          ...(hasNewQuantity ? { unit: typedUnit } : {}),
          purchasedQuantity: dec(purchased),
          usableQuantity: dec(usable),
          trimQuantity: dec(trimQty),
          yieldPercent: dec(yieldPercent),
          apUnitCost: dec(apUnitCost),
          epUnitCost: dec(epUnitCost),
          ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
        },
        include: this.yieldTestInclude(),
      });

      // Keep ingredient yield aligned to the latest test for this ingredient.
      const latest = await tx.inventoryYieldTest.findFirst({
        where: {
          tenantId: ctx.tenantId!,
          ingredientId: existing.ingredientId,
        },
        orderBy: { createdAt: 'desc' },
      });
      if (latest) {
        await tx.inventoryIngredient.update({
          where: { id: existing.ingredientId },
          data: { standardYieldPercent: latest.yieldPercent },
        });
      }

      return row;
    });

    return { data: this.toYieldTestDto(updated) };
  }


  async deleteYieldTest(userId: string, id: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'delete',
      message: 'Not allowed to delete yield tests.',
    });

    const existing = await this.prisma.inventoryYieldTest.findFirst({
      where: { id, tenantId: ctx.tenantId! },
    });
    if (!existing) throw new NotFoundException('Yield test not found.');

    await this.prisma.$transaction(async (tx) => {
      await tx.inventoryYieldTest.delete({ where: { id } });
      const latest = await tx.inventoryYieldTest.findFirst({
        where: {
          tenantId: ctx.tenantId!,
          ingredientId: existing.ingredientId,
        },
        orderBy: { createdAt: 'desc' },
      });
      await tx.inventoryIngredient.update({
        where: { id: existing.ingredientId },
        data: {
          standardYieldPercent: latest ? latest.yieldPercent : null,
        },
      });
    });

    return { data: { id } };
  }


  private yieldTestInclude() {
    return {
      ingredient: {
        select: {
          id: true,
          name: true,
          unit: true,
          unitCost: true,
          itemKind: true,
        },
      },
      location: {
        select: { id: true, name: true, type: true, code: true },
      },
    } as const;
  }


  private toYieldTestDto(row: {
    id: string;
    unit: string | null;
    purchasedQuantity: Prisma.Decimal;
    usableQuantity: Prisma.Decimal;
    trimQuantity: Prisma.Decimal;
    yieldPercent: Prisma.Decimal;
    apUnitCost: Prisma.Decimal;
    epUnitCost: Prisma.Decimal;
    wroteOffTrim: boolean;
    note: string | null;
    locationId: string | null;
    createdAt: Date;
    updatedAt: Date;
    ingredient: {
      id: string;
      name: string;
      unit: string;
      unitCost: Prisma.Decimal;
      itemKind: string;
    };
    location: {
      id: string;
      name: string;
      type: string;
      code: string;
    } | null;
  }) {
    return {
      id: row.id,
      unit: row.unit,
      purchasedQuantity: num(row.purchasedQuantity),
      usableQuantity: num(row.usableQuantity),
      trimQuantity: num(row.trimQuantity),
      yieldPercent: num(row.yieldPercent),
      apUnitCost: num(row.apUnitCost),
      epUnitCost: num(row.epUnitCost),
      wroteOffTrim: row.wroteOffTrim,
      note: row.note,
      locationId: row.locationId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      ingredient: {
        id: row.ingredient.id,
        name: row.ingredient.name,
        unit: row.ingredient.unit,
        unitCost: num(row.ingredient.unitCost),
        itemKind: row.ingredient.itemKind,
      },
      location: row.location,
    };
  }


  private toPurchaseHandoverDto(row: {
    id: string;
    tenantId: string;
    locationId: string;
    vendorId: string | null;
    status: string;
    invoiceRef: string | null;
    receiptUrl: string | null;
    note: string | null;
    rejectionReason: string | null;
    createdAt: Date;
    decidedAt: Date | null;
    location: {
      id: string;
      name: string;
      code: string;
      type: string;
      branchId: string | null;
      branch: { id: string; name: string; displayCode: string | null } | null;
    };
    vendor: {
      id: string;
      name: string;
      type: string;
      phone: string | null;
    } | null;
    purchasedBy: { id: string; employeeDisplayName: string } | null;
    decidedBy: { id: string; employeeDisplayName: string } | null;
    lines: Array<{
      id: string;
      ingredientId: string;
      quantity: Prisma.Decimal;
      unit: string | null;
      unitCost: Prisma.Decimal | null;
      ingredient: {
        id: string;
        name: string;
        unit: string;
        imageUrl: string | null;
        itemKind: string;
      };
    }>;
  }) {
    const lines = row.lines.map((line) => {
      const qty = num(line.quantity);
      const unitCost = line.unitCost != null ? num(line.unitCost) : null;
      return {
        id: line.id,
        ingredientId: line.ingredientId,
        ingredientName: line.ingredient.name,
        ingredientUnit: line.ingredient.unit,
        ingredientImageUrl: line.ingredient.imageUrl,
        itemKind: line.ingredient.itemKind,
        quantity: qty,
        unit: line.unit ?? line.ingredient.unit,
        unitCost,
        lineTotal: unitCost != null ? roundMoney(qty * unitCost) : null,
      };
    });
    const totalAmount = lines.reduce((sum, l) => sum + (l.lineTotal ?? 0), 0);
    return {
      id: row.id,
      tenantId: row.tenantId,
      locationId: row.locationId,
      location: row.location,
      vendorId: row.vendorId,
      vendor: row.vendor,
      status: row.status,
      invoiceRef: row.invoiceRef,
      receiptUrl: row.receiptUrl,
      note: row.note,
      rejectionReason: row.rejectionReason,
      purchasedBy: row.purchasedBy
        ? {
            id: row.purchasedBy.id,
            name: row.purchasedBy.employeeDisplayName,
          }
        : null,
      decidedBy: row.decidedBy
        ? {
            id: row.decidedBy.id,
            name: row.decidedBy.employeeDisplayName,
          }
        : null,
      totalAmount: roundMoney(totalAmount),
      lines,
      createdAt: row.createdAt.toISOString(),
      decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    };
  }
}
