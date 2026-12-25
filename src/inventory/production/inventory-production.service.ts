import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateProductionBatchDto,
  InventoryListQueryDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { InventoryStockService } from '../stock/inventory-stock.service';
import { pageOf } from '../inventory-page';
import { roundMoney, roundMoney4 } from '../inventory-money';
import { mergeTransferLines } from '../inventory-lines';
import { roundQty, toBaseQty } from '../units';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryProductionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
    private readonly locations: InventoryLocationsService,
    private readonly stock: InventoryStockService,
  ) {}


  // ─── Production + yield test (main or restaurant store) ───────────────────

  async listProductionBatches(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const { page, limit, skip } = pageOf(query);
    const where: Prisma.InventoryProductionBatchWhereInput = {
      tenantId: ctx.tenantId!,
      ...(query.locationId ? { locationId: query.locationId } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.inventoryProductionBatch.count({ where }),
      this.prisma.inventoryProductionBatch.findMany({
        where,
        include: this.productionInclude(),
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    return {
      data: rows.map((r) => this.toProductionDto(r)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }


  /**
   * Consume inputs at a location and create output stock with a yield test.
   * Example: 10kg raw onion → 8kg peeled onion (80% yield) at restaurant store.
   * Or: flour + eggs → noodles at main. Output unit cost = input cost ÷ output qty.
   */
  async postProductionBatch(userId: string, dto: CreateProductionBatchDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'create',
      message: 'Not allowed to post production batches.',
    });

    const main = await this.access.findMainWarehouse(ctx.tenantId!);
    if (!main && !dto.locationId) {
      throw new BadRequestException(
        'Pick a store location, or enable a main warehouse.',
      );
    }

    const location = await this.prisma.inventoryLocation.findFirst({
      where: {
        id: dto.locationId ?? main!.id,
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
      },
    });
    if (!location) {
      throw new NotFoundException('Production location not found.');
    }
    if (
      location.type !== 'MAIN_WAREHOUSE' &&
      location.type !== 'BRANCH_STORE'
    ) {
      throw new BadRequestException(
        'Production is only allowed at main warehouse or a restaurant store.',
      );
    }
    if (location.type === 'MAIN_WAREHOUSE') {
      await this.access.assertCentralInventoryScope(
        ctx,
        'Only owners or central store managers can post production at the main warehouse.',
      );
    } else if (
      ctx.roleCode !== 'OWNER_ADMIN' &&
      ctx.branchId &&
      location.branchId &&
      location.branchId !== ctx.branchId
    ) {
      throw new ForbiddenException(
        'You can only post production at your restaurant store.',
      );
    }

    // Convert input lines to their base units before merging.
    const convertedInputs = await Promise.all(
      dto.inputs.map(async (line) => {
        const ingredient = await this.prisma.inventoryIngredient.findFirst({
          where: { id: line.ingredientId, tenantId: ctx.tenantId! },
        });
        if (!ingredient) {
          throw new NotFoundException(
            `Input ingredient ${line.ingredientId} not found.`,
          );
        }
        const quantity = roundQty(
          await toBaseQty(
            this.prisma,
            ctx.tenantId!,
            line.quantity,
            line.unit,
            ingredient.unit,
            ingredient.name,
          ),
        );
        return {
          ingredientId: line.ingredientId,
          quantity,
          unit: line.unit?.trim() || ingredient.unit,
        };
      }),
    );
    const mergedInputs = mergeTransferLines(
      convertedInputs.map((l) => ({
        ingredientId: l.ingredientId,
        quantity: l.quantity,
      })),
    );
    const inputUnitByIngredient = new Map<string, string | null>();
    for (const line of mergedInputs) {
      const units = convertedInputs
        .filter((l) => l.ingredientId === line.ingredientId)
        .map((l) => l.unit);
      const uniform = units.every((u) => u === units[0]);
      inputUnitByIngredient.set(line.ingredientId, uniform ? units[0] : null);
    }
    if (mergedInputs.some((i) => i.ingredientId === dto.outputIngredientId)) {
      throw new BadRequestException(
        'Output ingredient cannot also be an input in the same batch. Use a separate peeled/produced item (e.g. Raw onion → Peeled onion).',
      );
    }

    const outputKind = dto.outputItemKind ?? 'PRODUCED';
    const batch = await this.prisma.$transaction(async (tx) => {
      const output = await tx.inventoryIngredient.findFirst({
        where: { id: dto.outputIngredientId, tenantId: ctx.tenantId! },
      });
      if (!output) {
        throw new NotFoundException('Output ingredient not found.');
      }
      const outputQty = roundQty(
        await toBaseQty(
          tx,
          ctx.tenantId!,
          dto.outputQuantity,
          dto.outputUnit,
          output.unit,
          output.name,
        ),
      );
      const expectedOutputBase =
        dto.expectedOutputQuantity != null
          ? roundQty(
              await toBaseQty(
                tx,
                ctx.tenantId!,
                dto.expectedOutputQuantity,
                dto.outputUnit,
                output.unit,
                output.name,
              ),
            )
          : null;
      const outputUnitTyped = dto.outputUnit?.trim() || output.unit;

      let inputCostTotal = 0;
      const inputRows: Array<{
        ingredientId: string;
        quantity: number;
        unitCost: number;
        name: string;
      }> = [];

      for (const line of mergedInputs) {
        const ingredient = await tx.inventoryIngredient.findFirst({
          where: { id: line.ingredientId, tenantId: ctx.tenantId! },
        });
        if (!ingredient) {
          throw new NotFoundException(
            `Input ingredient ${line.ingredientId} not found.`,
          );
        }
        const bal = await tx.inventoryStockBalance.findUnique({
          where: {
            locationId_ingredientId: {
              locationId: location.id,
              ingredientId: line.ingredientId,
            },
          },
        });
        const onHand = num(bal?.onHandQty);
        if (onHand < line.quantity) {
          throw new BadRequestException(
            `Not enough "${ingredient.name}" at ${location.name} (have ${onHand}, need ${line.quantity}).`,
          );
        }
        const unitCost = num(ingredient.unitCost);
        inputCostTotal += line.quantity * unitCost;
        inputRows.push({
          ingredientId: line.ingredientId,
          quantity: line.quantity,
          unitCost,
          name: ingredient.name,
        });
      }

      inputCostTotal = roundMoney(inputCostTotal);
      const outputUnitCost =
        outputQty > 0 ? roundMoney4(inputCostTotal / outputQty) : 0;

      let yieldPercent: number | null = null;
      if (expectedOutputBase != null && expectedOutputBase > 0) {
        yieldPercent = roundMoney((outputQty / expectedOutputBase) * 100);
      } else if (mergedInputs.length === 1) {
        // Classic AP→EP: peeled onion out ÷ raw onion in
        yieldPercent = roundMoney((outputQty / mergedInputs[0].quantity) * 100);
      }

      const created = await tx.inventoryProductionBatch.create({
        data: {
          tenantId: ctx.tenantId!,
          locationId: location.id,
          outputIngredientId: dto.outputIngredientId,
          outputQuantity: dec(outputQty),
          outputUnit: outputUnitTyped,
          expectedOutputQuantity:
            expectedOutputBase != null ? dec(expectedOutputBase) : null,
          yieldPercent: yieldPercent != null ? dec(yieldPercent) : null,
          inputCostTotal: dec(inputCostTotal),
          outputUnitCost: dec(outputUnitCost),
          note: dto.note?.trim() || null,
          postedByMembershipId: ctx.staffMembershipId,
          inputs: {
            create: mergedInputs.map((line) => ({
              ingredientId: line.ingredientId,
              quantity: dec(line.quantity),
              unit: inputUnitByIngredient.get(line.ingredientId) ?? null,
            })),
          },
        },
        include: this.productionInclude(),
      });

      for (const line of inputRows) {
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: location.branchId,
            locationId: location.id,
            staffMembershipId: ctx.staffMembershipId,
          },
          line.ingredientId,
          dec(line.quantity).negated(),
          {
            entryType: 'PRODUCE_CONSUME',
            unitCost: line.unitCost,
            note: `Production ${created.id.slice(0, 8)} · ${line.name}`,
          },
        );
      }

      await this.stock.applyDelta(
        tx,
        {
          tenantId: ctx.tenantId!,
          branchId: location.branchId,
          locationId: location.id,
          staffMembershipId: ctx.staffMembershipId,
        },
        dto.outputIngredientId,
        dec(outputQty),
        {
          entryType: 'PRODUCE_OUTPUT',
          unitCost: outputUnitCost,
          note:
            dto.note?.trim() ||
            `Production ${created.id.slice(0, 8)} output` +
              (yieldPercent != null ? ` · yield ${yieldPercent}%` : ''),
        },
      );

      await tx.inventoryIngredient.update({
        where: { id: output.id },
        data: {
          unitCost: dec(outputUnitCost),
          ...(output.itemKind !== outputKind ? { itemKind: outputKind } : {}),
          ...(yieldPercent != null
            ? { standardYieldPercent: dec(yieldPercent) }
            : {}),
        },
      });

      return created;
    });

    return { data: this.toProductionDto(batch) };
  }


  private productionInclude() {
    return {
      location: {
        include: {
          branch: { select: { id: true, name: true, displayCode: true } },
        },
      },
      outputIngredient: {
        select: { id: true, name: true, unit: true, itemKind: true },
      },
      inputs: {
        include: {
          ingredient: {
            select: { id: true, name: true, unit: true, itemKind: true },
          },
        },
      },
    } as const;
  }


  private toProductionDto(row: {
    id: string;
    note: string | null;
    outputQuantity: Prisma.Decimal;
    expectedOutputQuantity?: Prisma.Decimal | null;
    yieldPercent?: Prisma.Decimal | null;
    inputCostTotal?: Prisma.Decimal | number;
    outputUnitCost?: Prisma.Decimal | number;
    createdAt: Date;
    location: {
      id: string;
      code: string;
      name: string;
      type: string;
      branchId: string | null;
      isDefault?: boolean;
      status?: string;
      createdAt?: Date;
      updatedAt?: Date;
      branch?: {
        id: string;
        name: string;
        displayCode: string | null;
      } | null;
    };
    outputIngredient: {
      id: string;
      name: string;
      unit: string;
      itemKind: string;
    };
    inputs: Array<{
      id: string;
      ingredientId: string;
      quantity: Prisma.Decimal;
      ingredient: {
        id: string;
        name: string;
        unit: string;
        itemKind: string;
      };
    }>;
  }) {
    return {
      id: row.id,
      note: row.note,
      outputQuantity: num(row.outputQuantity),
      expectedOutputQuantity:
        row.expectedOutputQuantity == null
          ? null
          : num(row.expectedOutputQuantity),
      yieldPercent: row.yieldPercent == null ? null : num(row.yieldPercent),
      inputCostTotal: num(row.inputCostTotal ?? 0),
      outputUnitCost: num(row.outputUnitCost ?? 0),
      createdAt: row.createdAt.toISOString(),
      location: this.locations.toLocationDto(row.location),
      output: {
        id: row.outputIngredient.id,
        name: row.outputIngredient.name,
        unit: row.outputIngredient.unit,
        itemKind: row.outputIngredient.itemKind,
      },
      inputs: row.inputs.map((input) => ({
        id: input.id,
        ingredientId: input.ingredientId,
        quantity: num(input.quantity),
        ingredient: {
          id: input.ingredient.id,
          name: input.ingredient.name,
          unit: input.ingredient.unit,
          itemKind: input.ingredient.itemKind,
        },
      })),
    };
  }
}
