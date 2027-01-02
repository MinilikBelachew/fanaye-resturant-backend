import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import {
  CreateIngredientDto,
  INVENTORY_ITEM_KINDS,
  InventoryItemKind,
  InventoryListQueryDto,
  UpdateIngredientDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { pageOf } from '../inventory-page';
import { roundMoney, roundMoney4 } from '../inventory-money';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryIngredientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
    private readonly casl: CaslService,
    private readonly locations: InventoryLocationsService,
  ) {}

  async listIngredients(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const locationId = await this.locations.resolveScopedLocationId(
      ctx,
      query.locationId,
    );
    const { page, limit, skip } = pageOf(query);
    const scopedIds = await this.resolveListItemScopeIds(
      ctx.tenantId!,
      locationId,
      query.itemScope,
    );
    const where: Prisma.InventoryIngredientWhereInput = {
      tenantId: ctx.tenantId!,
      status: query.status || 'ACTIVE',
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.q?.trim()
        ? { name: { contains: query.q.trim(), mode: 'insensitive' } }
        : {}),
      ...(scopedIds ? { id: { in: scopedIds } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.inventoryIngredient.count({ where }),
      this.prisma.inventoryIngredient.findMany({
        where,
        include: {
          balances: locationId ? { where: { locationId } } : true,
          category: {
            select: { id: true, name: true, amharicName: true, code: true },
          },
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
      }),
    ]);
    const ingredientIds = rows.map((r) => r.id);
    const openingGroups =
      ingredientIds.length > 0
        ? await this.prisma.inventoryLedgerEntry.groupBy({
            by: ['ingredientId'],
            where: {
              tenantId: ctx.tenantId!,
              entryType: 'OPENING',
              ingredientId: { in: ingredientIds },
              ...(locationId ? { locationId } : {}),
            },
            _sum: { quantityDelta: true },
          })
        : [];
    const openingByIngredient = new Map<string, number>();
    for (const g of openingGroups) {
      openingByIngredient.set(g.ingredientId, num(g._sum.quantityDelta));
    }
    return {
      data: rows.map((r) =>
        this.toIngredientDto(r, locationId, openingByIngredient.get(r.id) ?? 0),
      ),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  async createIngredient(userId: string, dto: CreateIngredientDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'catalog',
    });
    const name = dto.name.trim();
    const unit = await this.assertKnownUnit(ctx.tenantId!, dto.unit.trim());
    const itemKind = this.assertItemKind(dto.itemKind ?? 'RAW');
    const existing = await this.prisma.inventoryIngredient.findFirst({
      where: {
        tenantId: ctx.tenantId!,
        name: { equals: name, mode: 'insensitive' },
      },
    });
    if (existing) {
      throw new ConflictException(
        'An ingredient with that name already exists.',
      );
    }

    const initialQty =
      ctx.roleCode === 'PURCHASER' ? 0 : (dto.initialQty ?? 0);
    const created = await this.prisma.$transaction(async (tx) => {
      const location =
        ctx.roleCode === 'PURCHASER'
          ? await this.locations.resolveLocationForPurchase(ctx, dto.locationId, tx)
          : await this.locations.resolveLocationForWrite(ctx, dto.locationId, tx);
      const balanceBranchId =
        location.type === 'MAIN_WAREHOUSE'
          ? null
          : (location.branchId ?? ctx.branchId ?? null);

      const ingredient = await tx.inventoryIngredient.create({
        data: {
          tenantId: ctx.tenantId!,
          // Tenant catalog; branchId kept for legacy branch-scoped rows.
          branchId: balanceBranchId,
          categoryId: dto.categoryId || null,
          name,
          unit,
          itemKind,
          unitCost: dec(dto.unitCost ?? 0),
          parLevel: dec(dto.parLevel ?? 0),
          status: 'ACTIVE',
          imageUrl: dto.imageUrl?.trim() || null,
        },
      });
      await tx.inventoryStockBalance.create({
        data: {
          tenantId: ctx.tenantId!,
          branchId: balanceBranchId,
          locationId: location.id,
          ingredientId: ingredient.id,
          onHandQty: dec(initialQty),
        },
      });
      if (initialQty > 0) {
        await tx.inventoryLedgerEntry.create({
          data: {
            tenantId: ctx.tenantId!,
            branchId: balanceBranchId,
            locationId: location.id,
            ingredientId: ingredient.id,
            entryType: 'OPENING',
            quantityDelta: dec(initialQty),
            unitCostSnapshot: dec(dto.unitCost ?? 0),
            note: 'Opening stock',
            createdByMembershipId: ctx.staffMembershipId,
          },
        });
      }
      return tx.inventoryIngredient.findUniqueOrThrow({
        where: { id: ingredient.id },
        include: {
          balances: true,
          category: {
            select: { id: true, name: true, amharicName: true, code: true },
          },
        },
      });
    });
    return { data: this.toIngredientDto(created, undefined, initialQty) };
  }

  async updateIngredient(userId: string, id: string, dto: UpdateIngredientDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'catalog',
    });
    this.access.assertNotPurchaserMutation(ctx, 'items');
    if (dto.openingQty !== undefined && ctx.roleCode !== 'FNB_MANAGER') {
      this.casl.assertCan(
        ctx,
        'manage',
        'Inventory',
        'Only managers or storekeepers can edit opening stock.',
      );
    }
    const ingredient = await this.findIngredient(ctx, id);
    if (dto.name?.trim() && dto.name.trim() !== ingredient.name) {
      const clash = await this.prisma.inventoryIngredient.findFirst({
        where: {
          tenantId: ctx.tenantId!,
          name: { equals: dto.name.trim(), mode: 'insensitive' },
          NOT: { id },
        },
      });
      if (clash) {
        throw new ConflictException(
          'An ingredient with that name already exists.',
        );
      }
    }
    const unit =
      dto.unit?.trim() != null && dto.unit.trim() !== ''
        ? await this.assertKnownUnit(ctx.tenantId!, dto.unit.trim())
        : undefined;
    const itemKind =
      dto.itemKind !== undefined
        ? this.assertItemKind(dto.itemKind)
        : undefined;

    const { updated, targetLocationId, resolvedOpeningQty } =
      await this.prisma.$transaction(async (tx) => {
        const updatedIngredient = await tx.inventoryIngredient.update({
          where: { id },
          data: {
            ...(dto.name?.trim() ? { name: dto.name.trim() } : {}),
            ...(unit ? { unit } : {}),
            ...(itemKind ? { itemKind } : {}),
            ...(dto.unitCost !== undefined
              ? { unitCost: dec(dto.unitCost) }
              : {}),
            ...(dto.standardYieldPercent !== undefined
              ? {
                  standardYieldPercent:
                    dto.standardYieldPercent == null
                      ? null
                      : dec(dto.standardYieldPercent),
                }
              : {}),
            ...(dto.parLevel !== undefined
              ? { parLevel: dec(dto.parLevel) }
              : {}),
            ...(dto.status?.trim() ? { status: dto.status.trim() } : {}),
            ...(dto.imageUrl !== undefined
              ? { imageUrl: dto.imageUrl?.trim() || null }
              : {}),
            ...(dto.categoryId !== undefined
              ? { categoryId: dto.categoryId || null }
              : {}),
          },
        });

        let resolvedLocId: string | null = dto.locationId ?? null;
        let finalOpeningQty: number | undefined = undefined;

        if (dto.openingQty !== undefined) {
          const location = await this.locations.resolveLocationForWrite(
            ctx,
            dto.locationId,
            tx,
          );
          resolvedLocId = location.id;
          const balanceBranchId =
            location.type === 'MAIN_WAREHOUSE'
              ? null
              : (location.branchId ?? ctx.branchId ?? null);

          const existingOpeningEntries =
            await tx.inventoryLedgerEntry.findMany({
              where: {
                tenantId: ctx.tenantId!,
                ingredientId: id,
                locationId: location.id,
                entryType: 'OPENING',
              },
              orderBy: { createdAt: 'asc' },
            });

          const oldOpening = existingOpeningEntries.reduce(
            (sum, entry) => sum.plus(entry.quantityDelta),
            dec(0),
          );
          const nextOpening = dec(dto.openingQty);
          const delta = nextOpening.minus(oldOpening);
          finalOpeningQty = num(nextOpening);

          if (!delta.isZero()) {
            const balance = await tx.inventoryStockBalance.findUnique({
              where: {
                locationId_ingredientId: {
                  locationId: location.id,
                  ingredientId: id,
                },
              },
            });
            const currentOnHand = balance ? dec(balance.onHandQty) : dec(0);
            const nextOnHand = currentOnHand.plus(delta);
            if (nextOnHand.isNegative()) {
              throw new BadRequestException(
                `Cannot set opening stock to ${nextOpening.toString()} because current on-hand at ${location.name} is ${currentOnHand.toString()}.`,
              );
            }

            if (balance) {
              await tx.inventoryStockBalance.update({
                where: { id: balance.id },
                data: { onHandQty: nextOnHand },
              });
            } else {
              await tx.inventoryStockBalance.create({
                data: {
                  tenantId: ctx.tenantId!,
                  branchId: balanceBranchId,
                  locationId: location.id,
                  ingredientId: id,
                  onHandQty: nextOnHand,
                },
              });
            }

            const costSnapshot = dec(
              dto.unitCost !== undefined
                ? dto.unitCost
                : updatedIngredient.unitCost,
            );

            if (existingOpeningEntries.length > 0) {
              if (nextOpening.gt(0)) {
                await tx.inventoryLedgerEntry.update({
                  where: { id: existingOpeningEntries[0].id },
                  data: {
                    quantityDelta: nextOpening,
                    unitCostSnapshot: costSnapshot,
                    note: existingOpeningEntries[0].note || 'Opening stock',
                  },
                });
                if (existingOpeningEntries.length > 1) {
                  await tx.inventoryLedgerEntry.deleteMany({
                    where: {
                      id: {
                        in: existingOpeningEntries.slice(1).map((e) => e.id),
                      },
                    },
                  });
                }
              } else {
                await tx.inventoryLedgerEntry.deleteMany({
                  where: {
                    id: { in: existingOpeningEntries.map((e) => e.id) },
                  },
                });
              }
            } else if (nextOpening.gt(0)) {
              await tx.inventoryLedgerEntry.create({
                data: {
                  tenantId: ctx.tenantId!,
                  branchId: balanceBranchId,
                  locationId: location.id,
                  ingredientId: id,
                  entryType: 'OPENING',
                  quantityDelta: nextOpening,
                  unitCostSnapshot: costSnapshot,
                  note: 'Opening stock',
                  createdByMembershipId: ctx.staffMembershipId,
                },
              });
            }

            await tx.auditEvent.create({
              data: {
                tenantId: ctx.tenantId!,
                branchId: balanceBranchId,
                actorUserId: userId,
                actorStaffMembershipId: ctx.staffMembershipId ?? null,
                action: 'OPENING_STOCK_UPDATED',
                entityType: 'INVENTORY_INGREDIENT',
                entityId: id,
                metadataJson: {
                  locationId: location.id,
                  locationName: location.name,
                  ingredientName: updatedIngredient.name,
                  previousOpeningQty: oldOpening.toString(),
                  newOpeningQty: nextOpening.toString(),
                  delta: delta.toString(),
                },
              },
            });
          }
        }

        const refreshed = await tx.inventoryIngredient.findUniqueOrThrow({
          where: { id },
          include: {
            balances: resolvedLocId
              ? { where: { locationId: resolvedLocId } }
              : true,
            category: {
              select: { id: true, name: true, amharicName: true, code: true },
            },
          },
        });
        return {
          updated: refreshed,
          targetLocationId: resolvedLocId,
          resolvedOpeningQty: finalOpeningQty,
        };
      });
    return {
      data: this.toIngredientDto(updated, targetLocationId, resolvedOpeningQty),
    };
  }

  /** Soft-delete: hide from catalog. Blocks if any location still has on-hand qty. */
  async deleteIngredient(userId: string, id: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'catalog',
    });
    this.access.assertNotPurchaserMutation(ctx, 'items');
    const ingredient = await this.findIngredient(ctx, id);
    const balances = await this.prisma.inventoryStockBalance.findMany({
      where: { tenantId: ctx.tenantId!, ingredientId: id },
      select: { onHandQty: true },
    });
    const remaining = balances.reduce((sum, b) => sum + num(b.onHandQty), 0);
    if (remaining > 0) {
      throw new BadRequestException(
        `Cannot delete "${ingredient.name}" while ${remaining} is still on hand somewhere. Waste or transfer it first.`,
      );
    }
    const updated = await this.prisma.inventoryIngredient.update({
      where: { id },
      data: { status: 'INACTIVE' },
      include: { balances: true },
    });
    return { data: this.toIngredientDto(updated) };
  }

  async listBalances(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const { page, limit, skip } = pageOf(query);
    const lowStock = query.lowStock === 'true' || query.lowStock === '1';
    const negativeOnly =
      query.negativeOnly === 'true' || query.negativeOnly === '1';
    const locationId = await this.locations.resolveScopedLocationId(
      ctx,
      query.locationId,
    );
    const scopedIds = await this.resolveListItemScopeIds(
      ctx.tenantId!,
      locationId,
      query.itemScope,
    );

    // Keep the summary and the displayed balances on the same snapshot.
    const { ingredients, stats } = await this.prisma.$transaction(
      async (tx) => {
        const [stats] = await tx.$queryRaw<
          Array<{
            ids: string[];
            total: number;
            low: number;
            negtotal: number;
            value: string;
            lowvalue: string;
          }>
        >(Prisma.sql`
        WITH stock AS (
          SELECT i.id, i.name,
            coalesce(b.qty,0) <= coalesce(i.par_level,0) AS low,
            coalesce(b.qty,0) < 0 AS negative,
            round(coalesce(b.qty,0) * coalesce(i.unit_cost,0),2) AS value
          FROM inventory_ingredients i
          LEFT JOIN LATERAL (
            SELECT on_hand_qty AS qty FROM inventory_stock_balances
            WHERE ingredient_id=i.id AND tenant_id=i.tenant_id
              ${locationId ? Prisma.sql`AND location_id=${locationId}::uuid` : Prisma.empty}
            ORDER BY location_id NULLS FIRST, id LIMIT 1
          ) b ON true
          WHERE i.tenant_id=${ctx.tenantId}::uuid AND i.status=${query.status || 'ACTIVE'}
            ${query.categoryId ? Prisma.sql`AND i.category_id=${query.categoryId}::uuid` : Prisma.empty}
            ${query.q?.trim() ? Prisma.sql`AND strpos(lower(i.name),lower(${query.q.trim()}))>0` : Prisma.empty}
            ${scopedIds ? Prisma.sql`AND i.id=ANY(${scopedIds}::uuid[])` : Prisma.empty}
        ), matched AS (
          SELECT * FROM stock
          WHERE (NOT ${lowStock} OR low)
            AND (NOT ${negativeOnly} OR negative)
        )
        SELECT count(*)::int total, (count(*) FILTER (WHERE low))::int low,
          (SELECT count(*)::int FROM stock WHERE negative) negtotal,
          coalesce(sum(value),0)::text value,
          coalesce(sum(value) FILTER (WHERE low),0)::text lowvalue,
          ARRAY(SELECT id FROM matched ORDER BY name,id LIMIT ${limit} OFFSET ${skip}) ids
        FROM matched`);
        const ingredients = await tx.inventoryIngredient.findMany({
          where: { tenantId: ctx.tenantId!, id: { in: stats.ids } },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          include: {
            balances: {
              where: {
                tenantId: ctx.tenantId!,
                locationId: locationId || undefined,
              },
              orderBy: [
                { locationId: { sort: 'asc', nulls: 'first' } },
                { id: 'asc' },
              ],
              take: 1,
              select: { locationId: true, onHandQty: true, updatedAt: true },
            },
            category: {
              select: { id: true, name: true, amharicName: true, code: true },
            },
          },
        });
        return { ingredients, stats };
      },
      {
        isolationLevel: 'RepeatableRead',
        maxWait: 15_000,
        timeout: 25_000,
      },
    );

    const data = ingredients.map((ing) => {
      const bal = this.pickBalance(ing.balances, locationId);
      const onHand = num(bal?.onHandQty);
      const par = num(ing.parLevel);
      const unitCost = num(ing.unitCost);
      const stockValue = roundMoney(onHand * unitCost);
      return {
        ingredientId: ing.id,
        name: ing.name,
        unit: ing.unit,
        itemKind: ing.itemKind ?? 'RAW',
        unitCost,
        standardYieldPercent:
          ing.standardYieldPercent == null
            ? null
            : num(ing.standardYieldPercent),
        usableUnitCost: this.usableUnitCostFrom(
          unitCost,
          ing.standardYieldPercent == null
            ? null
            : num(ing.standardYieldPercent),
        ),
        stockValue,
        parLevel: par,
        onHandQty: onHand,
        isLowStock: onHand <= par,
        isNegativeStock: onHand < 0,
        status: ing.status,
        imageUrl: ing.imageUrl ?? null,
        categoryId: ing.categoryId ?? null,
        category: ing.category ?? null,
        locationId: bal?.locationId ?? locationId,
        updatedAt: bal?.updatedAt ?? ing.updatedAt,
      };
    });
    const total = stats.total;
    const totalStockValue = Number(stats.value);
    const lowStockValue = Number(stats.lowvalue);
    const lowStockCount = stats.low;
    const negativeCount = stats.negtotal ?? 0;
    return {
      data,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
      summary: {
        currencyCode: 'ETB',
        skuCount: total,
        lowStockCount,
        negativeCount,
        totalStockValue,
        lowStockValue,
      },
    };
  }

  async assertKnownUnit(tenantId: string, code: string) {
    const unit = await this.prisma.inventoryUnit.findFirst({
      where: {
        code,
        status: 'ACTIVE',
        OR: [{ tenantId: null }, { tenantId }],
      },
    });
    if (!unit) {
      throw new BadRequestException(
        `Unknown unit "${code}". Pick a unit from the inventory unit catalog.`,
      );
    }
    return unit.code;
  }

  assertItemKind(value: string): InventoryItemKind {
    if (!(INVENTORY_ITEM_KINDS as readonly string[]).includes(value)) {
      throw new BadRequestException(
        `itemKind must be one of: ${INVENTORY_ITEM_KINDS.join(', ')}`,
      );
    }
    return value as InventoryItemKind;
  }

  async findIngredient(ctx: AuthContextDto, id: string) {
    const ingredient = await this.prisma.inventoryIngredient.findFirst({
      where: {
        id,
        tenantId: ctx.tenantId!,
      },
      include: { balances: true },
    });
    if (!ingredient) throw new NotFoundException('Ingredient not found.');
    return ingredient;
  }

  /** null = no extra id filter; [] = match nothing. */
  async resolveListItemScopeIds(
    tenantId: string,
    locationId: string | null,
    itemScope?: string | null,
  ): Promise<string[] | null> {
    if (!itemScope || itemScope === 'ALL' || itemScope === 'SELECTED') {
      return null;
    }
    if (!locationId) {
      if (itemScope === 'STATION_RECIPES' || itemScope === 'WITH_STOCK') {
        return [];
      }
      return null;
    }
    const location = await this.prisma.inventoryLocation.findFirst({
      where: { id: locationId, tenantId },
      select: { id: true, type: true, stationId: true, branchId: true },
    });
    if (!location) return [];
    if (
      itemScope === 'STATION_RECIPES' &&
      location.type !== 'STATION_STORE'
    ) {
      // Branch/main: fall back to items that have stock at this location.
      return this.resolveCountIngredientIds({
        tenantId,
        location,
        scope: 'WITH_STOCK',
      });
    }
    return this.resolveCountIngredientIds({
      tenantId,
      location,
      scope: itemScope as 'WITH_STOCK' | 'STATION_RECIPES',
    });
  }

  async resolveCountIngredientIds(args: {
    tenantId: string;
    location: {
      id: string;
      type: string;
      stationId?: string | null;
      branchId?: string | null;
    };
    scope: 'ALL' | 'WITH_STOCK' | 'STATION_RECIPES' | 'SELECTED';
    selectedIds?: string[];
  }): Promise<string[]> {
    const { tenantId, location, scope, selectedIds } = args;

    if (scope === 'SELECTED') {
      const rows = await this.prisma.inventoryIngredient.findMany({
        where: {
          tenantId,
          status: 'ACTIVE',
          id: { in: selectedIds ?? [] },
        },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    }

    if (scope === 'ALL') {
      const rows = await this.prisma.inventoryIngredient.findMany({
        where: { tenantId, status: 'ACTIVE' },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    }

    const withStockIds = (
      await this.prisma.inventoryStockBalance.findMany({
        where: {
          locationId: location.id,
          onHandQty: { not: 0 },
        },
        select: { ingredientId: true },
      })
    ).map((b) => b.ingredientId);

    if (scope === 'WITH_STOCK') {
      return [...new Set(withStockIds)];
    }

    // STATION_RECIPES: menu recipes for this station (+ any stock already here)
    let stationId = location.stationId ?? null;
    if (!stationId && location.type === 'STATION_STORE') {
      const loc = await this.prisma.inventoryLocation.findFirst({
        where: { id: location.id },
        select: { stationId: true },
      });
      stationId = loc?.stationId ?? null;
    }
    if (!stationId) {
      throw new BadRequestException(
        'Station recipe filter only works on a station store. Pick a station store or another filter.',
      );
    }

    const recipeIds = (
      await this.prisma.menuItemRecipeLine.findMany({
        where: {
          tenantId,
          menuItem: {
            preparationStationId: stationId,
            status: 'ACTIVE',
          },
        },
        select: { ingredientId: true },
      })
    ).map((r) => r.ingredientId);

    const extra = (selectedIds ?? []).filter(Boolean);
    return [...new Set([...recipeIds, ...withStockIds, ...extra])];
  }

  pickBalance<
    T extends {
      locationId: string | null;
      onHandQty: Prisma.Decimal;
      updatedAt: Date;
    },
  >(balances: T[] | undefined, locationId: string | null | undefined) {
    if (!balances?.length) return null;
    if (locationId) {
      return balances.find((b) => b.locationId === locationId) ?? null;
    }
    return balances[0] ?? null;
  }

  toIngredientDto(
    row: {
      id: string;
      name: string;
      unit: string;
      unitCost: Prisma.Decimal;
      parLevel: Prisma.Decimal;
      status: string;
      imageUrl?: string | null;
      categoryId?: string | null;
      category?: {
        id: string;
        name: string;
        amharicName?: string | null;
        code: string;
      } | null;
      createdAt: Date;
      updatedAt: Date;
      itemKind?: string;
      standardYieldPercent?: Prisma.Decimal | null;
      balances?: Array<{
        locationId: string | null;
        onHandQty: Prisma.Decimal;
        updatedAt: Date;
      }>;
    },
    locationId?: string | null,
    openingQty?: number,
  ) {
    const bal = this.pickBalance(row.balances, locationId ?? null);
    const onHand = num(bal?.onHandQty);
    const par = num(row.parLevel);
    const unitCost = num(row.unitCost);
    const standardYieldPercent =
      row.standardYieldPercent == null ? null : num(row.standardYieldPercent);
    return {
      id: row.id,
      name: row.name,
      unit: row.unit,
      itemKind: row.itemKind ?? 'RAW',
      unitCost,
      standardYieldPercent,
      usableUnitCost: this.usableUnitCostFrom(unitCost, standardYieldPercent),
      stockValue: roundMoney(onHand * unitCost),
      parLevel: par,
      onHandQty: onHand,
      ...(openingQty !== undefined ? { openingQty } : {}),
      isLowStock: onHand <= par,
      isNegativeStock: onHand < 0,
      status: row.status,
      imageUrl: row.imageUrl ?? null,
      categoryId: row.categoryId ?? null,
      category: row.category ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: (bal?.updatedAt ?? row.updatedAt).toISOString(),
    };
  }

  /** EP cost = AP cost ÷ (yield%/100). e.g. 40 ÷ 0.8 = 50. */
  usableUnitCostFrom(
    apUnitCost: number,
    yieldPercent: number | null,
  ): number {
    if (yieldPercent == null || yieldPercent <= 0 || yieldPercent > 100) {
      return apUnitCost;
    }
    return roundMoney4(apUnitCost / (yieldPercent / 100));
  }
}
