import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  InventoryListQueryDto,
  StartCountDto,
  UpdateCountLinesDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryIngredientsService } from '../catalog/inventory-ingredients.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { InventoryStockService } from '../stock/inventory-stock.service';
import { pageOf } from '../inventory-page';
import { roundQty, toBaseQty } from '../units';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryCountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
    private readonly locations: InventoryLocationsService,
    private readonly ingredients: InventoryIngredientsService,
    private readonly stock: InventoryStockService,
  ) {}


  // ─── Counts ────────────────────────────────────────────────────────────────

  async listCounts(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      action: 'count',
      strictAction: true,
      message: 'Viewing stock counts requires inventory count permission.',
    });
    const central = await this.access.hasCentralInventoryScope(ctx);
    const { page, limit, skip } = pageOf(query);
    const locationId = await this.locations.resolveScopedLocationId(
      ctx,
      query.locationId,
    );
    const where: Prisma.InventoryCountSessionWhereInput = {
      tenantId: ctx.tenantId!,
      ...(central ? {} : { branchId: ctx.branchId! }),
      ...(locationId ? { locationId } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.inventoryCountSession.count({ where }),
      this.prisma.inventoryCountSession.findMany({
        where,
        include: { _count: { select: { lines: true } } },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    return {
      data: rows.map((r) => ({
        id: r.id,
        locationId: r.locationId,
        status: r.status,
        notes: r.notes,
        lineCount: r._count.lines,
        createdAt: r.createdAt.toISOString(),
        postedAt: r.postedAt?.toISOString() ?? null,
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }


  async startCount(userId: string, dto: StartCountDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      action: 'count',
      strictAction: true,
      message: 'Starting stock counts requires inventory count permission.',
    });
    const location = await this.locations.resolveLocationForWrite(ctx, dto.locationId);
    const open = await this.prisma.inventoryCountSession.findFirst({
      where: {
        branchId: location.branchId ?? ctx.branchId!,
        locationId: location.id,
        status: 'DRAFT',
      },
      include: { _count: { select: { lines: true } } },
    });
    if (open) {
      if (open._count.lines === 0) {
        await this.prisma.inventoryCountSession.delete({
          where: { id: open.id },
        });
      } else {
        throw new ConflictException(
          'A draft count already exists for this store. Finish or delete that draft first.',
        );
      }
    }

    const defaultScope =
      location.type === 'STATION_STORE' ? 'STATION_RECIPES' : 'ALL';
    const scope = dto.scope ?? defaultScope;
    if (
      scope === 'SELECTED' &&
      (!dto.ingredientIds || dto.ingredientIds.length === 0)
    ) {
      throw new BadRequestException(
        'Pick at least one item when starting a selected-item count.',
      );
    }

    const ingredientIds = await this.ingredients.resolveCountIngredientIds({
      tenantId: ctx.tenantId!,
      location,
      scope,
      selectedIds: dto.ingredientIds,
    });

    if (ingredientIds.length === 0) {
      throw new BadRequestException(
        location.type === 'STATION_STORE'
          ? 'No items for this station yet. Request stock from the restaurant store, or start a selected-item count.'
          : 'No items match this count filter.',
      );
    }

    const ingredients = await this.prisma.inventoryIngredient.findMany({
      where: {
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
        id: { in: ingredientIds },
      },
      include: { balances: { where: { locationId: location.id } } },
      orderBy: { name: 'asc' },
    });

    const session = await this.prisma.$transaction(async (tx) => {
      const created = await tx.inventoryCountSession.create({
        data: {
          tenantId: ctx.tenantId!,
          branchId: location.branchId ?? ctx.branchId!,
          locationId: location.id,
          status: 'DRAFT',
          notes: dto.notes?.trim() || null,
          createdByMembershipId: ctx.staffMembershipId,
        },
      });
      if (ingredients.length > 0) {
        await tx.inventoryCountLine.createMany({
          data: ingredients.map((ing) => ({
            tenantId: ctx.tenantId!,
            countSessionId: created.id,
            ingredientId: ing.id,
            bookQtySnapshot:
              this.ingredients.pickBalance(ing.balances, location.id)?.onHandQty ?? dec(0),
          })),
        });
      }
      return created;
    });

    return this.getCount(userId, session.id);
  }


  async getCount(userId: string, sessionId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      action: 'count',
      strictAction: true,
      message: 'Viewing stock counts requires inventory count permission.',
    });
    const central = await this.access.hasCentralInventoryScope(ctx);
    const session = await this.prisma.inventoryCountSession.findFirst({
      where: {
        id: sessionId,
        tenantId: ctx.tenantId!,
        ...(central ? {} : { branchId: ctx.branchId! }),
      },
      include: {
        lines: {
          include: { ingredient: true },
          orderBy: { ingredient: { name: 'asc' } },
        },
      },
    });
    if (!session) throw new NotFoundException('Count session not found.');
    return {
      data: {
        id: session.id,
        status: session.status,
        notes: session.notes,
        createdAt: session.createdAt.toISOString(),
        postedAt: session.postedAt?.toISOString() ?? null,
        lines: session.lines.map((l) => ({
          id: l.id,
          ingredientId: l.ingredientId,
          name: l.ingredient.name,
          unit: l.ingredient.unit,
          countedUnit: l.countedUnit ?? l.ingredient.unit,
          bookQty: num(l.bookQtySnapshot),
          countedQty: l.countedQty != null ? num(l.countedQty) : null,
          varianceQty:
            l.countedQty != null
              ? num(l.countedQty) - num(l.bookQtySnapshot)
              : null,
        })),
      },
    };
  }


  async updateCountLines(
    userId: string,
    sessionId: string,
    dto: UpdateCountLinesDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      action: 'count',
      strictAction: true,
      message: 'Updating stock counts requires inventory count permission.',
    });
    const central = await this.access.hasCentralInventoryScope(ctx);
    const session = await this.prisma.inventoryCountSession.findFirst({
      where: {
        id: sessionId,
        tenantId: ctx.tenantId!,
        ...(central ? {} : { branchId: ctx.branchId! }),
      },
    });
    if (!session) throw new NotFoundException('Count session not found.');
    if (session.status !== 'DRAFT') {
      throw new BadRequestException('Only draft counts can be edited.');
    }

    await this.prisma.$transaction(async (tx) => {
      for (const line of dto.lines) {
        const ingredient = await tx.inventoryIngredient.findFirst({
          where: { id: line.ingredientId, tenantId: ctx.tenantId! },
          select: { id: true, unit: true, name: true },
        });
        if (!ingredient) {
          throw new NotFoundException(
            `Ingredient ${line.ingredientId} not found.`,
          );
        }
        const baseQty = roundQty(
          await toBaseQty(
            tx,
            ctx.tenantId!,
            line.countedQty,
            line.unit ?? ingredient.unit,
            ingredient.unit,
            ingredient.name,
          ),
        );
        await tx.inventoryCountLine.updateMany({
          where: {
            countSessionId: sessionId,
            ingredientId: line.ingredientId,
          },
          data: {
            countedQty: dec(baseQty),
            countedUnit: line.unit ?? ingredient.unit,
          },
        });
      }
    });
    return this.getCount(userId, sessionId);
  }


  async postCount(userId: string, sessionId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      action: 'count',
      strictAction: true,
      message: 'Posting stock counts requires inventory count permission.',
    });
    const central = await this.access.hasCentralInventoryScope(ctx);
    const session = await this.prisma.inventoryCountSession.findFirst({
      where: {
        id: sessionId,
        tenantId: ctx.tenantId!,
        ...(central ? {} : { branchId: ctx.branchId! }),
      },
      include: { lines: true },
    });
    if (!session) throw new NotFoundException('Count session not found.');
    if (session.status !== 'DRAFT') {
      throw new BadRequestException('Count already posted.');
    }
    const filled = session.lines.filter((l) => l.countedQty != null);
    if (filled.length === 0) {
      throw new BadRequestException(
        'Enter at least one counted quantity before posting. Blank lines stay unchanged.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      for (const line of filled) {
        const counted = dec(line.countedQty!);
        const book = dec(line.bookQtySnapshot);
        const delta = counted.minus(book);
        if (delta.isZero()) continue;
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: ctx.branchId!,
            ...(session.locationId ? { locationId: session.locationId } : {}),
            staffMembershipId: ctx.staffMembershipId,
          },
          line.ingredientId,
          delta,
          {
            entryType: 'COUNT_ADJUST',
            note: 'Physical count adjustment',
            countSessionId: session.id,
            setAbsolute: counted,
          },
        );
      }
      await tx.inventoryCountSession.update({
        where: { id: session.id },
        data: { status: 'POSTED', postedAt: new Date() },
      });
    });

    return this.getCount(userId, sessionId);
  }

  async deleteCount(userId: string, sessionId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      action: 'count',
      strictAction: true,
      message: 'Deleting stock counts requires inventory count permission.',
    });
    const central = await this.access.hasCentralInventoryScope(ctx);
    const session = await this.prisma.inventoryCountSession.findFirst({
      where: {
        id: sessionId,
        tenantId: ctx.tenantId!,
        ...(central ? {} : { branchId: ctx.branchId! }),
      },
    });
    if (!session) throw new NotFoundException('Count session not found.');
    if (session.status !== 'DRAFT') {
      throw new BadRequestException('Only draft counts can be deleted.');
    }
    await this.prisma.inventoryCountSession.delete({
      where: { id: sessionId },
    });
    return { data: { id: sessionId, deleted: true } };
  }
}
