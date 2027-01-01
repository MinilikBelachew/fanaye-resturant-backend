import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { CatalogCreateMenuItemDto } from './dto/create-menu-item.dto';
import { CatalogUpdateMenuItemDto } from './dto/update-menu-item.dto';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import {
  MenuItemDto,
  MenuItemSingleResponseDto,
  MenuListResponseDto,
  MenuCategoryDto,
} from './dto/menu-item-response.dto';

@Injectable()
export class CatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  private async getContextAndMenu(
    userId: string,
    options?: { mutate?: boolean },
  ) {
    const context = await this.identity.getByUserId(userId);
    const tenantId = context.tenantId;
    const branchId = context.branchId;

    if (!tenantId) {
      throw new ForbiddenException(
        'No tenant membership. Cannot access catalog.',
      );
    }

    if (options?.mutate) {
      this.casl.assertCan(
        context,
        'manage',
        'Catalog',
        'Menu management requires owner or manager access.',
      );
    }

    let menu = await this.prisma.menu.findFirst({
      where: {
        tenantId,
        status: 'ACTIVE',
      },
      orderBy: [{ items: { _count: 'desc' } }, { createdAt: 'asc' }],
    });

    if (!menu) {
      if (!options?.mutate) {
        throw new NotFoundException('No active menu found for this tenant.');
      }
      menu = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1));`,
          `menu:${tenantId}`,
        );
        const existing = await tx.menu.findFirst({
          where: { tenantId, status: 'ACTIVE' },
          orderBy: [{ items: { _count: 'desc' } }, { createdAt: 'asc' }],
        });
        if (existing) return existing;
        return tx.menu.create({
          data: {
            tenantId,
            name: 'Main House Menu',
            status: 'ACTIVE',
          },
        });
      });
    }

    return { context, tenantId, branchId, menu };
  }

  private async resolveStation(
    tenantId: string,
    branchId: string | null,
    stationIdOrCode: string,
  ) {
    let station = await this.prisma.preparationStation.findFirst({
      where: {
        OR: [
          { id: stationIdOrCode.length === 36 ? stationIdOrCode : undefined },
          { code: stationIdOrCode.toUpperCase() },
          { name: { equals: stationIdOrCode, mode: 'insensitive' } },
        ],
        ...(branchId ? { branchId } : {}),
      },
    });

    if (!station && branchId) {
      const stationCode = stationIdOrCode
        .replace(/^station-/, '')
        .toUpperCase();
      const stationName =
        stationCode.charAt(0) + stationCode.slice(1).toLowerCase();
      station = await this.prisma.preparationStation.create({
        data: {
          tenantId,
          branchId,
          code: stationCode.slice(0, 30),
          name: stationName,
          status: 'ACTIVE',
        },
      });
    }

    if (!station) {
      station = await this.prisma.preparationStation.findFirst({
        where: { tenantId },
      });
    }

    if (!station && branchId) {
      station = await this.prisma.preparationStation.create({
        data: {
          tenantId,
          branchId,
          code: 'KITCHEN',
          name: 'Kitchen',
          status: 'ACTIVE',
        },
      });
    }

    if (!station) {
      throw new UnprocessableEntityException(
        'Unable to resolve preparation station.',
      );
    }

    return station;
  }

  async list(userId: string): Promise<MenuListResponseDto> {
    const { tenantId } = await this.getContextAndMenu(userId);

    const [items, categories] = await Promise.all([
      this.prisma.menuItem.findMany({
        where: {
          tenantId,
          menu: {
            tenantId,
            status: 'ACTIVE',
          },
          status: 'ACTIVE',
        },
        include: {
          category: true,
          station: true,
          modifiers: {
            include: {
              group: {
                include: {
                  options: {
                    where: { status: 'ACTIVE' },
                  },
                },
              },
            },
          },
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.menuCategory.findMany({
        where: {
          tenantId,
          menu: {
            tenantId,
            status: 'ACTIVE',
          },
          status: 'ACTIVE',
        },
        orderBy: { sortOrder: 'asc' },
      }),
    ]);

    const formattedItems: MenuItemDto[] = items.map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description ?? '',
      price: Number(item.currentPrice),
      currencyCode: item.currencyCode,
      category: item.category?.name ?? item.station?.name ?? 'Packaging',
      categoryId: item.menuCategoryId ?? undefined,
      stationId: item.preparationStationId ?? '',
      stationName: item.station?.name ?? 'Packaging',
      expectedPreparationMinutes: item.expectedPrepMinutes ?? 10,
      image: undefined,
      available: !item.soldOut,
      modifierGroups: item.modifiers.map((m) => ({
        id: m.group.id,
        name: m.group.name,
        kind: m.group.requiredDefault ? 'choice' : 'included',
        min: m.minSelectionsOverride ?? m.group.minSelections,
        max: m.maxSelectionsOverride ?? m.group.maxSelections,
        options: m.group.options.map((opt) => ({
          id: opt.id,
          name: opt.name,
          ticketLabel: opt.name,
          priceDelta: Number(opt.priceDelta),
        })),
      })),
    }));

    const formattedCats: MenuCategoryDto[] = categories.map((c) => ({
      id: c.id,
      name: c.name,
      sortOrder: c.sortOrder,
    }));

    return {
      items: formattedItems,
      categories: formattedCats,
    };
  }

  async create(
    userId: string,
    dto: CatalogCreateMenuItemDto,
  ): Promise<MenuItemSingleResponseDto> {
    const { tenantId, branchId, menu } = await this.getContextAndMenu(userId, {
      mutate: true,
    });
    const station = await this.resolveStation(
      tenantId,
      branchId,
      dto.stationId,
    );

    let categoryId = dto.menuCategoryId;
    if (!categoryId && dto.category) {
      let cat = await this.prisma.menuCategory.findFirst({
        where: {
          tenantId,
          menuId: menu.id,
          name: { equals: dto.category.trim(), mode: 'insensitive' },
        },
      });
      if (!cat) {
        cat = await this.prisma.menuCategory.create({
          data: {
            tenantId,
            menuId: menu.id,
            name: dto.category.trim(),
            status: 'ACTIVE',
          },
        });
      }
      categoryId = cat.id;
    }

    const created = await this.prisma.menuItem.create({
      data: {
        tenantId,
        menuId: menu.id,
        menuCategoryId: categoryId,
        name: dto.name.trim(),
        description: dto.description?.trim() ?? '',
        currentPrice: new Prisma.Decimal(dto.price),
        currencyCode: dto.currencyCode ?? 'ETB',
        preparationStationId: station.id,
        expectedPrepMinutes: dto.expectedPreparationMinutes ?? 10,
        status: 'ACTIVE',
        soldOut: dto.available === false,
      },
      include: {
        category: true,
        station: true,
      },
    });

    // Handle modifier groups if provided
    if (dto.modifierGroups && dto.modifierGroups.length > 0) {
      for (let i = 0; i < dto.modifierGroups.length; i++) {
        const mg = dto.modifierGroups[i];
        const group = await this.prisma.modifierGroup.create({
          data: {
            tenantId,
            menuId: menu.id,
            name: mg.name.trim(),
            minSelections: mg.min ?? 0,
            maxSelections: mg.max ?? (mg.kind === 'choice' ? 1 : 5),
            requiredDefault: mg.kind === 'choice',
            status: 'ACTIVE',
          },
        });

        if (mg.options && mg.options.length > 0) {
          for (let j = 0; j < mg.options.length; j++) {
            const opt = mg.options[j];
            await this.prisma.modifierOption.create({
              data: {
                tenantId,
                modifierGroupId: group.id,
                name: opt.name.trim(),
                priceDelta: new Prisma.Decimal(opt.priceDelta ?? 0),
                currencyCode: 'ETB',
                sortOrder: j,
                status: 'ACTIVE',
              },
            });
          }
        }

        await this.prisma.menuItemModifierAssignment.create({
          data: {
            tenantId,
            menuItemId: created.id,
            modifierGroupId: group.id,
            sortOrder: i,
          },
        });
      }
    }

    return {
      data: {
        id: created.id,
        name: created.name,
        description: created.description ?? '',
        price: Number(created.currentPrice),
        currencyCode: created.currencyCode,
        category: created.category?.name ?? created.station?.name ?? 'Packaging',
        categoryId: created.menuCategoryId ?? undefined,
        stationId: created.preparationStationId ?? '',
        stationName: created.station?.name ?? 'Packaging',
        expectedPreparationMinutes: created.expectedPrepMinutes ?? 10,
        image: dto.image,
        available: !created.soldOut,
        modifierGroups: [],
      },
    };
  }

  async update(
    userId: string,
    id: string,
    dto: CatalogUpdateMenuItemDto,
  ): Promise<MenuItemSingleResponseDto> {
    const { tenantId, branchId } = await this.getContextAndMenu(userId, {
      mutate: true,
    });

    const existing = await this.prisma.menuItem.findFirst({
      where: { id, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('Menu item not found.');
    }

    let stationId = existing.preparationStationId;
    if (dto.stationId) {
      const station = await this.resolveStation(
        tenantId,
        branchId,
        dto.stationId,
      );
      stationId = station.id;
    }

    const updated = await this.prisma.menuItem.update({
      where: { id },
      data: {
        name: dto.name ? dto.name.trim() : undefined,
        description:
          dto.description !== undefined ? dto.description.trim() : undefined,
        currentPrice:
          dto.price !== undefined ? new Prisma.Decimal(dto.price) : undefined,
        preparationStationId: stationId,
        menuCategoryId:
          dto.menuCategoryId !== undefined ? dto.menuCategoryId : undefined,
        expectedPrepMinutes: dto.expectedPreparationMinutes,
        soldOut: dto.available !== undefined ? !dto.available : undefined,
      },
      include: {
        category: true,
        station: true,
      },
    });

    return {
      data: {
        id: updated.id,
        name: updated.name,
        description: updated.description ?? '',
        price: Number(updated.currentPrice),
        currencyCode: updated.currencyCode,
        category: updated.category?.name ?? updated.station?.name ?? 'Packaging',
        categoryId: updated.menuCategoryId ?? undefined,
        stationId: updated.preparationStationId ?? '',
        stationName: updated.station?.name ?? 'Packaging',
        expectedPreparationMinutes: updated.expectedPrepMinutes ?? 10,
        image: dto.image,
        available: !updated.soldOut,
        modifierGroups: [],
      },
    };
  }

  async toggle86(
    userId: string,
    id: string,
  ): Promise<MenuItemSingleResponseDto> {
    const { tenantId } = await this.getContextAndMenu(userId, {
      mutate: true,
    });
    const existing = await this.prisma.menuItem.findFirst({
      where: { id, tenantId },
      include: { category: true, station: true },
    });
    if (!existing) {
      throw new NotFoundException('Menu item not found.');
    }

    const updated = await this.prisma.menuItem.update({
      where: { id },
      data: {
        soldOut: !existing.soldOut,
      },
      include: {
        category: true,
        station: true,
      },
    });

    return {
      data: {
        id: updated.id,
        name: updated.name,
        description: updated.description ?? '',
        price: Number(updated.currentPrice),
        currencyCode: updated.currencyCode,
        category: updated.category?.name ?? updated.station?.name ?? 'Packaging',
        categoryId: updated.menuCategoryId ?? undefined,
        stationId: updated.preparationStationId ?? '',
        stationName: updated.station?.name ?? 'Packaging',
        expectedPreparationMinutes: updated.expectedPrepMinutes ?? 10,
        available: !updated.soldOut,
        modifierGroups: [],
      },
    };
  }

  async delete(userId: string, id: string): Promise<{ success: boolean }> {
    const { tenantId } = await this.getContextAndMenu(userId, {
      mutate: true,
    });
    const existing = await this.prisma.menuItem.findFirst({
      where: { id, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('Menu item not found.');
    }

    await this.prisma.menuItem.update({
      where: { id },
      data: { status: 'INACTIVE' },
    });

    return { success: true };
  }

  async createCategory(
    userId: string,
    dto: CreateCategoryDto,
  ): Promise<MenuCategoryDto> {
    const { tenantId, menu } = await this.getContextAndMenu(userId, {
      mutate: true,
    });

    const created = await this.prisma.menuCategory.create({
      data: {
        tenantId,
        menuId: menu.id,
        name: dto.name.trim(),
        sortOrder: dto.sortOrder ?? 0,
        status: 'ACTIVE',
      },
    });

    return {
      id: created.id,
      name: created.name,
      sortOrder: created.sortOrder,
    };
  }

  async updateCategory(
    userId: string,
    id: string,
    dto: UpdateCategoryDto,
  ): Promise<MenuCategoryDto> {
    const { menu } = await this.getContextAndMenu(userId, {
      mutate: true,
    });

    const existing = await this.prisma.menuCategory.findFirst({
      where: { id, menuId: menu.id },
    });
    if (!existing) {
      throw new NotFoundException('Category not found.');
    }

    const updated = await this.prisma.menuCategory.update({
      where: { id },
      data: {
        ...(dto.name ? { name: dto.name.trim() } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
      },
    });

    return {
      id: updated.id,
      name: updated.name,
      sortOrder: updated.sortOrder,
    };
  }

  async deleteCategory(
    userId: string,
    id: string,
  ): Promise<{ success: boolean }> {
    const { menu } = await this.getContextAndMenu(userId, {
      mutate: true,
    });

    await this.prisma.menuCategory.delete({
      where: { id, menuId: menu.id },
    });

    return { success: true };
  }

  async updateModifierGroup(
    userId: string,
    id: string,
    dto: any,
  ): Promise<any> {
    const { tenantId, menu } = await this.getContextAndMenu(userId, {
      mutate: true,
    });

    const existing = await this.prisma.modifierGroup.findFirst({
      where: { id, tenantId, menuId: menu.id },
    });

    if (!existing) {
      throw new NotFoundException('Modifier group not found.');
    }

    // Update the group and its options
    const updated = await this.prisma.$transaction(async (tx) => {
      const group = await tx.modifierGroup.update({
        where: { id },
        data: {
          name: dto.name?.trim(),
          minSelections: dto.min,
          maxSelections: dto.max,
          requiredDefault: dto.kind === 'choice',
        },
      });

      if (dto.options) {
        // Soft delete existing options
        await tx.modifierOption.updateMany({
          where: { modifierGroupId: id },
          data: { status: 'INACTIVE' },
        });

        // Create new ones or reactivate/update existing ones
        // For simplicity in this S/R, we'll just create new ones
        for (let i = 0; i < dto.options.length; i++) {
          const opt = dto.options[i];
          await tx.modifierOption.create({
            data: {
              tenantId,
              modifierGroupId: id,
              name: opt.name.trim(),
              priceDelta: new Prisma.Decimal(opt.priceDelta ?? 0),
              currencyCode: 'ETB',
              sortOrder: i,
              status: 'ACTIVE',
            },
          });
        }
      }

      return group;
    });

    return updated;
  }

  async deleteModifierGroup(
    userId: string,
    id: string,
  ): Promise<{ success: boolean }> {
    const { tenantId, menu } = await this.getContextAndMenu(userId, {
      mutate: true,
    });

    const existing = await this.prisma.modifierGroup.findFirst({
      where: { id, tenantId, menuId: menu.id },
    });

    if (!existing) {
      throw new NotFoundException('Modifier group not found.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.modifierGroup.update({
        where: { id },
        data: { status: 'INACTIVE' },
      });
      await tx.modifierOption.updateMany({
        where: { modifierGroupId: id },
        data: { status: 'INACTIVE' },
      });
    });

    return { success: true };
  }
}
