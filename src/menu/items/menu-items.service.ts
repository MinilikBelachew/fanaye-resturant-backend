import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { InventoryService } from '../../inventory/inventory.service';
import {
  CreateMenuItemDto,
  UpdateMenuItemDto,
} from '../dto/menu-item.dto';
import { AdminMenuItemResponseDto } from '../dto/menu-item-response.dto';
import { MenuAccessService } from '../access/menu-access.service';
import { MenuModifiersService } from '../modifiers/menu-modifiers.service';
import { MenuReadsService } from '../reads/menu-reads.service';

@Injectable()
export class MenuItemsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly access: MenuAccessService,
    private readonly modifiers: MenuModifiersService,
    private readonly reads: MenuReadsService,
  ) {}

  async create(
    userId: string,
    dto: CreateMenuItemDto,
  ): Promise<AdminMenuItemResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const menu = await this.access.resolveMenu(context, dto.menuId);
    const requiresPreparation = dto.requiresPreparation !== false;
    const station = requiresPreparation
      ? await this.access.requireStation(context, dto.preparationStationId!)
      : null;
    const categoryId = await this.resolveCategoryId(
      context,
      menu.id,
      dto.categoryId,
      dto.categoryName ?? station?.name ?? 'Packaging',
    );
    const periodIds =
      dto.periodIds && dto.periodIds.length > 0
        ? dto.periodIds
        : await this.defaultPeriodIds(menu.id);

    const soldOut = dto.available === false;
    const sortOrder = await this.prisma.menuItem.count({
      where: { menuId: menu.id },
    });

    if (dto.imageFileId) {
      await this.access.requireFile(dto.imageFileId);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await this.access.requireModifierGroupIds(
        tx,
        context,
        menu.id,
        dto.modifierGroupIds ?? [],
      );
      const groupIds = [
        ...(dto.modifierGroupIds ?? []),
        ...(await this.modifiers.createInlineGroups(
          tx,
          context,
          menu.id,
          dto.modifierGroups ?? [],
        )),
      ];

      const item = await tx.menuItem.create({
        data: {
          tenantId: context.tenantId!,
          menuId: menu.id,
          menuCategoryId: categoryId,
          name: dto.name.trim(),
          description:
            dto.description?.trim() ||
            (requiresPreparation
              ? `${dto.name.trim()} prepared fresh to order.`
              : dto.name.trim()),
          currentPrice: new Prisma.Decimal(dto.price),
          currencyCode: dto.currencyCode ?? 'ETB',
          requiresPreparation,
          preparationStationId: station?.id ?? null,
          expectedPrepMinutes: requiresPreparation
            ? (dto.expectedPrepMinutes ?? null)
            : null,
          status: 'ACTIVE',
          soldOut,
          showOnQrMenu: requiresPreparation,
          sortOrder,
          imageKey: dto.imageFileId ? null : (dto.imageKey ?? null),
          imageFileId: dto.imageFileId ?? null,
          badge: dto.badge?.trim() ? dto.badge.trim().slice(0, 40) : null,
          periods: {
            create: periodIds.map((menuPeriodId) => ({
              menuPeriodId,
            })),
          },
          modifiers: {
            create: groupIds.map((modifierGroupId, sortOrder) => ({
              tenantId: context.tenantId!,
              modifierGroupId,
              sortOrder,
            })),
          },
        },
        include: this.access.itemInclude(),
      });
      if (dto.recipeLines !== undefined) {
        await this.inventory.replaceRecipeLines(
          tx,
          context.tenantId!,
          item.id,
          dto.recipeLines.map((l) => ({
            ingredientId: l.ingredientId,
            quantityPerServing: l.quantityPerServing,
            unit: l.unit,
          })),
        );
      }
      return tx.menuItem.findUniqueOrThrow({
        where: { id: item.id },
        include: this.access.itemInclude(),
      });
    });

    return { data: this.reads.toDto(created) };
  }

  async update(
    userId: string,
    menuItemId: string,
    dto: UpdateMenuItemDto,
  ): Promise<AdminMenuItemResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const existing = await this.access.findItem(context, menuItemId);
    if (
      dto.expectedVersion !== undefined &&
      existing.version !== dto.expectedVersion
    ) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: existing.version,
      });
    }

    const nextRequiresPreparation =
      dto.requiresPreparation ?? existing.requiresPreparation;
    if (nextRequiresPreparation) {
      const nextStationId =
        dto.preparationStationId ?? existing.preparationStationId;
      if (!nextStationId) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { preparationStationId: 'required' },
        });
      }
      await this.access.requireStation(context, nextStationId);
    }

    if (dto.imageFileId) {
      await this.access.requireFile(dto.imageFileId);
    }

    const categoryId =
      dto.categoryId || dto.categoryName
        ? await this.resolveCategoryId(
            context,
            existing.menuId,
            dto.categoryId,
            dto.categoryName,
          )
        : undefined;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (
        dto.modifierGroups !== undefined ||
        dto.modifierGroupIds !== undefined
      ) {
        await this.access.requireModifierGroupIds(
          tx,
          context,
          existing.menuId,
          dto.modifierGroupIds ?? [],
        );
        await tx.menuItemModifierAssignment.deleteMany({
          where: { menuItemId: existing.id },
        });
        const groupIds = [
          ...(dto.modifierGroupIds ?? []),
          ...(await this.modifiers.createInlineGroups(
            tx,
            context,
            existing.menuId,
            dto.modifierGroups ?? [],
          )),
        ];
        if (groupIds.length > 0) {
          await tx.menuItemModifierAssignment.createMany({
            data: groupIds.map((modifierGroupId, sortOrder) => ({
              tenantId: context.tenantId!,
              menuItemId: existing.id,
              modifierGroupId,
              sortOrder,
            })),
          });
        }
      }

      const imagePatch =
        dto.imageFileId !== undefined
          ? {
              imageFileId: dto.imageFileId,
              imageKey: dto.imageFileId ? null : (dto.imageKey ?? null),
            }
          : dto.imageKey !== undefined
            ? {
                imageKey: dto.imageKey,
                imageFileId: null,
              }
            : {};

      const item = await tx.menuItem.update({
        where: { id: existing.id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description.trim() || null }
            : {}),
          ...(dto.price !== undefined
            ? { currentPrice: new Prisma.Decimal(dto.price) }
            : {}),
          ...(dto.requiresPreparation !== undefined
            ? { requiresPreparation: dto.requiresPreparation }
            : {}),
          ...(!nextRequiresPreparation
            ? { preparationStationId: null, expectedPrepMinutes: null }
            : dto.preparationStationId
              ? { preparationStationId: dto.preparationStationId }
              : {}),
          ...(categoryId !== undefined ? { menuCategoryId: categoryId } : {}),
          ...(nextRequiresPreparation && dto.expectedPrepMinutes !== undefined
            ? { expectedPrepMinutes: dto.expectedPrepMinutes }
            : {}),
          ...(dto.available !== undefined ? { soldOut: !dto.available } : {}),
          ...(dto.badge !== undefined
            ? {
                badge: dto.badge?.trim() ? dto.badge.trim().slice(0, 40) : null,
              }
            : {}),
          ...(dto.vipPercent !== undefined
            ? {
                vipPercent:
                  dto.vipPercent === null
                    ? null
                    : new Prisma.Decimal(dto.vipPercent),
              }
            : {}),
          ...imagePatch,
          version: { increment: 1 },
        },
        include: this.access.itemInclude(),
      });
      if (dto.recipeLines !== undefined) {
        await this.inventory.replaceRecipeLines(
          tx,
          context.tenantId!,
          item.id,
          dto.recipeLines.map((l) => ({
            ingredientId: l.ingredientId,
            quantityPerServing: l.quantityPerServing,
            unit: l.unit,
          })),
        );
      }
      return tx.menuItem.findUniqueOrThrow({
        where: { id: item.id },
        include: this.access.itemInclude(),
      });
    });

    return { data: this.reads.toDto(updated) };
  }

  async markSoldOut(
    userId: string,
    menuItemId: string,
    soldOut: boolean,
  ): Promise<AdminMenuItemResponseDto> {
    const context = await this.access.requireAdmin(userId);
    await this.access.findItem(context, menuItemId);
    const updated = await this.prisma.menuItem.update({
      where: { id: menuItemId },
      data: {
        soldOut,
        version: { increment: 1 },
      },
      include: this.access.itemInclude(),
    });
    return { data: this.reads.toDto(updated) };
  }

  async delete(
    userId: string,
    menuItemId: string,
  ): Promise<{ success: boolean }> {
    const context = await this.access.requireAdmin(userId);
    await this.access.findItem(context, menuItemId);

    await this.prisma.menuItem.update({
      where: { id: menuItemId },
      data: {
        status: 'INACTIVE',
        version: { increment: 1 },
      },
    });

    return { success: true };
  }

  private async resolveCategoryId(
    context: AuthContextDto,
    menuId: string,
    categoryId?: string,
    categoryName?: string,
  ): Promise<string | null> {
    if (categoryId) {
      const existing = await this.prisma.menuCategory.findFirst({
        where: { id: categoryId, menuId },
      });
      if (!existing) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { categoryId: 'invalid' },
        });
      }
      return existing.id;
    }
    const name = categoryName?.trim();
    if (!name) return null;

    const found = await this.prisma.menuCategory.findFirst({
      where: {
        menuId,
        name: { equals: name, mode: 'insensitive' },
      },
    });
    if (found) return found.id;

    const sortOrder = await this.prisma.menuCategory.count({
      where: { menuId },
    });
    const created = await this.prisma.menuCategory.create({
      data: {
        tenantId: context.tenantId!,
        menuId,
        name,
        sortOrder,
        status: 'ACTIVE',
      },
    });
    return created.id;
  }

  private async defaultPeriodIds(menuId: string): Promise<string[]> {
    const periods = await this.prisma.menuPeriod.findMany({
      where: { menuId, status: 'ACTIVE' },
      orderBy: { sortOrder: 'asc' },
      take: 1,
    });
    return periods.map((period) => period.id);
  }
}
