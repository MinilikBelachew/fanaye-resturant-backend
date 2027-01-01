import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  AdminMenuItemDto,
  AdminMenuItemListResponseDto,
  AdminMenuItemResponseDto,
  AdminMenuMetaResponseDto,
  AdminModifierGroupListResponseDto,
  VipPricingResponseDto,
} from '../dto/menu-item-response.dto';
import { effectiveVipPercentNumber } from '../../orders/vip-pricing.util';
import { MenuAccessService } from '../access/menu-access.service';
import { money, toModifierGroupDto } from '../shared/menu.helpers';

@Injectable()
export class MenuReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: MenuAccessService,
  ) {}

  async meta(userId: string): Promise<AdminMenuMetaResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const menu = await this.access.resolveMenu(context);
    const [stations, rawCategories, periods] = await Promise.all([
      this.prisma.preparationStation.findMany({
        where: { branchId: context.branchId!, status: 'ACTIVE' },
        orderBy: { sortOrder: 'asc' },
      }),
      this.prisma.menuCategory.findMany({
        where: {
          tenantId: context.tenantId!,
          menu: {
            tenantId: context.tenantId!,
            status: 'ACTIVE',
            branchId: context.branchId!,
          },
          status: 'ACTIVE',
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.menuPeriod.findMany({
        where: { menuId: menu.id, status: 'ACTIVE' },
        orderBy: { sortOrder: 'asc' },
      }),
    ]);

    const seenCategoryNames = new Set<string>();
    const categories = rawCategories
      .sort((a, b) => (a.menuId === menu.id ? -1 : b.menuId === menu.id ? 1 : 0))
      .filter((c) => {
        const key = c.name.trim().toLowerCase();
        if (seenCategoryNames.has(key)) return false;
        seenCategoryNames.add(key);
        return true;
      });

    return {
      data: {
        menuId: menu.id,
        defaultPeriodId: periods[0]?.id ?? null,
        stations: stations.map((station) => ({
          id: station.id,
          name: station.name,
          code: station.code,
          status: station.status,
        })),
        categories: categories.map((category) => ({
          id: category.id,
          name: category.name,
          sortOrder: category.sortOrder,
        })),
      },
    };
  }

  async list(
    userId: string,
    opts?: { q?: string; stationId?: string; page?: number; limit?: number },
  ): Promise<AdminMenuItemListResponseDto> {
    const context = await this.access.requireAdmin(userId);
    await this.access.resolveMenu(context);
    const q = opts?.q?.trim();
    const stationId = opts?.stationId?.trim();
    const where: Prisma.MenuItemWhereInput = {
      tenantId: context.tenantId!,
      menu: {
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchId: context.branchId!,
      },
      status: { in: ['ACTIVE', 'DRAFT'] },
      ...(stationId && stationId !== 'all'
        ? { preparationStationId: stationId }
        : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { description: { contains: q, mode: 'insensitive' } },
              {
                category: {
                  name: { contains: q, mode: 'insensitive' },
                },
              },
              {
                station: {
                  name: { contains: q, mode: 'insensitive' },
                },
              },
            ],
          }
        : {}),
    };
    const page = Math.max(Number(opts?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(opts?.limit) || 10, 1), 100);
    const [items, total, available] = await Promise.all([
      this.prisma.menuItem.findMany({
        where,
        include: this.access.itemInclude(),
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.menuItem.count({ where }),
      this.prisma.menuItem.count({ where: { ...where, soldOut: false } }),
    ]);
    return {
      data: items.map((item) => this.toDto(item)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit) || 1),
      },
      counts: {
        total,
        available,
        soldOut: Math.max(0, total - available),
      },
    };
  }

  async listModifierGroups(
    userId: string,
  ): Promise<AdminModifierGroupListResponseDto> {
    const context = await this.access.requireAdmin(userId);
    await this.access.resolveMenu(context);
    const groups = await this.prisma.modifierGroup.findMany({
      where: {
        tenantId: context.tenantId!,
        menu: {
          tenantId: context.tenantId!,
          status: 'ACTIVE',
          branchId: context.branchId!,
        },
        status: 'ACTIVE',
      },
      include: {
        options: {
          where: { status: 'ACTIVE' },
          orderBy: { sortOrder: 'asc' },
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return {
      data: groups.map((group) =>
        toModifierGroupDto({
          minSelectionsOverride: null,
          maxSelectionsOverride: null,
          requiredOverride: null,
          group,
        }),
      ),
    };
  }

  async getOne(
    userId: string,
    menuItemId: string,
  ): Promise<AdminMenuItemResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const item = await this.access.findItem(context, menuItemId);
    return { data: this.toDto(item) };
  }

  async getVipPricing(userId: string): Promise<VipPricingResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const [settings, items] = await Promise.all([
      this.prisma.tenantSettings.upsert({
        where: { tenantId: context.tenantId! },
        create: { tenantId: context.tenantId! },
        update: {},
        select: { defaultVipPercent: true },
      }),
      this.prisma.menuItem.findMany({
        where: {
          tenantId: context.tenantId!,
          status: 'ACTIVE',
          menu: {
            branchId: context.branchId!,
          },
        },
        include: {
          category: true,
          station: true,
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
    ]);
    const defaultVip = settings.defaultVipPercent;
    return {
      defaultVipPercent: money(defaultVip),
      items: items.map((item) => {
        const effective = effectiveVipPercentNumber(
          item.vipPercent,
          defaultVip,
        );
        return {
          id: item.id,
          name: item.name,
          price: money(item.currentPrice),
          currencyCode: item.currencyCode,
          categoryName: item.category?.name ?? item.station?.name ?? 'Packaging',
          vipPercent: item.vipPercent != null ? money(item.vipPercent) : null,
          effectiveVipPercent: money(effective),
        };
      }),
    };
  }

  toDto(item: {
    id: string;
    menuId: string;
    name: string;
    description: string | null;
    currentPrice: Prisma.Decimal;
    vipPercent?: Prisma.Decimal | null;
    currencyCode: string;
    soldOut: boolean;
    menuCategoryId: string | null;
    requiresPreparation: boolean;
    preparationStationId: string | null;
    expectedPrepMinutes: number | null;
    status: string;
    version: number;
    imageFileId: string | null;
    imageKey: string | null;
    badge?: string | null;
    imageFile?: { path: string } | null;
    category: { name: string } | null;
    station: { name: string } | null;
    modifiers: Array<{
      minSelectionsOverride: number | null;
      maxSelectionsOverride: number | null;
      requiredOverride: boolean | null;
      group: {
        id: string;
        name: string;
        status: string;
        requiredDefault: boolean;
        minSelections: number;
        maxSelections: number;
        options: Array<{
          id: string;
          name: string;
          priceDelta: Prisma.Decimal;
          currencyCode: string;
        }>;
      };
    }>;
    recipeLines?: Array<{
      ingredientId: string;
      quantityPerServing: Prisma.Decimal;
      unit: string | null;
      ingredient?: { name: string; unit: string };
    }>;
  }): AdminMenuItemDto {
    const recipeLines = (item.recipeLines ?? []).map((line) => ({
      ingredientId: line.ingredientId,
      ingredientName: line.ingredient?.name,
      unit: line.unit ?? line.ingredient?.unit,
      ingredientUnit: line.ingredient?.unit,
      quantityPerServing: Number(line.quantityPerServing),
    }));
    return {
      id: item.id,
      menuId: item.menuId,
      name: item.name,
      description: item.description,
      price: money(item.currentPrice),
      currencyCode: item.currencyCode,
      soldOut: item.soldOut,
      available: !item.soldOut,
      categoryId: item.menuCategoryId,
      categoryName: item.category?.name ?? item.station?.name ?? 'Packaging',
      requiresPreparation: item.requiresPreparation,
      preparationStationId: item.preparationStationId,
      stationName: item.station?.name ?? 'Packaging',
      expectedPrepMinutes: item.expectedPrepMinutes,
      status: item.status,
      version: item.version,
      imageKey: item.imageKey,
      imageFileId: item.imageFileId,
      imageUrl: item.imageFile?.path
        ? item.imageFile.path.replace(/\\/g, '/')
        : null,
      badge: item.badge ?? null,
      vipPercent: item.vipPercent != null ? money(item.vipPercent) : null,
      modifierGroups: item.modifiers
        .filter((assignment) => assignment.group.status === 'ACTIVE')
        .map((assignment) => toModifierGroupDto(assignment)),
      recipeLines,
      hasRecipe: recipeLines.length > 0,
    };
  }
}
