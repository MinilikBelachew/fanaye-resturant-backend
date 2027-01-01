import {
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  QrMenuConfigDto,
} from '../dto/qr-menu-config.dto';
import {
  PublicActiveOrderItemDto,
  PublicActiveSessionDto,
  PublicMenuCategoryDto,
  PublicMenuItemDto,
  PublicModifierGroupDto,
  PublicTableInfoDto,
  PublicTableMenuResponseDto,
  PublicTenantInfoDto,
} from '../dto/public-table-menu-response.dto';
import { DEFAULT_CONFIG } from '../shared/qr-menu.constants';
import { money } from '../shared/qr-menu.helpers';
import {
  PACKAGING_STATION_NAME,
  menuItemAvailableOnBranch,
} from '../../menu/shared/menu-item-prep';

@Injectable()
export class QrMenuReadsService {
  constructor(private readonly prisma: PrismaService) {}

  async getPublicTableMenu(
    slug: string,
    tableId: string,
  ): Promise<PublicTableMenuResponseDto> {
    const site = await this.prisma.tenantSite.findUnique({
      where: { slug },
      include: {
        tenant: true,
      },
    });

    if (!site) {
      throw new NotFoundException(`Restaurant site '${slug}' not found.`);
    }

    const tenant = site.tenant;

    // Table must belong to this site's branch when the site is branch-scoped.
    const siteBranchFilter = site.branchId
      ? { branchId: site.branchId }
      : {};

    // Try finding table by UUID or displayNumber
    let table = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        tenantId: tenant.id,
        ...siteBranchFilter,
      },
      include: {
        location: true,
        branch: true,
      },
    });

    if (!table) {
      table = await this.prisma.diningTable.findFirst({
        where: {
          displayNumber: tableId,
          tenantId: tenant.id,
          ...siteBranchFilter,
        },
        include: {
          location: true,
          branch: true,
        },
      });
    }

    if (!table) {
      throw new NotFoundException(`Dining table '${tableId}' was not found.`);
    }

    const branchId = table.branchId;

    const rawConfig = (site.qrMenuConfigJson as Record<string, unknown>) || {};
    const fullConfig: QrMenuConfigDto = {
      ...DEFAULT_CONFIG,
      ...rawConfig,
    };
    // Never expose Wi-Fi password on the public guest menu API.
    const config: QrMenuConfigDto = {
      ...fullConfig,
      wifiRequiresPassword: Boolean(
        typeof fullConfig.wifiPassword === 'string' &&
        fullConfig.wifiPassword.trim().length > 0,
      ),
      wifiPassword: undefined,
    };

    // Load active menu items for THIS branch only (no tenant-global menu).
    const menuItems = await this.prisma.menuItem.findMany({
      where: {
        tenantId: tenant.id,
        status: 'ACTIVE',
        showOnQrMenu: true,
        soldOut: false,
        menu: { branchId, status: 'ACTIVE' },
        ...menuItemAvailableOnBranch(branchId),
      },
      include: {
        category: true,
        station: true,
        imageFile: true,
        modifiers: {
          include: {
            group: {
              include: {
                options: {
                  where: { status: 'ACTIVE' },
                  orderBy: { sortOrder: 'asc' },
                },
              },
            },
          },
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });

    const categoryCounts = new Map<string, number>();
    for (const item of menuItems) {
      const catId = item.menuCategoryId ?? 'other';
      categoryCounts.set(catId, (categoryCounts.get(catId) ?? 0) + 1);
    }

    // Load active categories for this branch's menu only (no tenant-global menu).
    const categories = await this.prisma.menuCategory.findMany({
      where: {
        menu: {
          tenantId: tenant.id,
          branchId,
          status: 'ACTIVE',
        },
        status: 'ACTIVE',
      },
      orderBy: { sortOrder: 'asc' },
    });

    // Only include categories that actually have items at this branch.
    // Deduplicate categories by lowercase name to ensure clean tabs.
    const seenCategoryNames = new Set<string>();
    const publicCategories: PublicMenuCategoryDto[] = [];

    for (const cat of categories) {
      const count = categoryCounts.get(cat.id) ?? 0;
      const normalizedName = cat.name.trim().toLowerCase();
      if (count > 0 && !seenCategoryNames.has(normalizedName)) {
        seenCategoryNames.add(normalizedName);
        publicCategories.push({
          id: cat.id,
          name: cat.name,
          sortOrder: cat.sortOrder,
          itemsCount: count,
        });
      }
    }

    // Also include any categories present on the items themselves
    for (const item of menuItems) {
      if (item.category) {
        const normalizedName = item.category.name.trim().toLowerCase();
        if (!seenCategoryNames.has(normalizedName)) {
          const count = categoryCounts.get(item.category.id) ?? 0;
          if (count > 0) {
            seenCategoryNames.add(normalizedName);
            publicCategories.push({
              id: item.category.id,
              name: item.category.name,
              sortOrder: item.category.sortOrder ?? 0,
              itemsCount: count,
            });
          }
        }
      }
    }

    // Fallback category if items exist without a category
    const otherCount = categoryCounts.get('other') ?? 0;
    if (otherCount > 0 && !seenCategoryNames.has('other')) {
      publicCategories.push({
        id: 'other',
        name: 'Other',
        sortOrder: 999,
        itemsCount: otherCount,
      });
    }

    publicCategories.sort((a, b) => a.sortOrder - b.sortOrder);

    const mapItem = (item: (typeof menuItems)[number]): PublicMenuItemDto => {
      const modifierGroups: PublicModifierGroupDto[] = item.modifiers
        .filter((assignment) => assignment.group.status === 'ACTIVE')
        .map((assignment) => ({
          id: assignment.group.id,
          name: assignment.group.name,
          required:
            assignment.requiredOverride ?? assignment.group.requiredDefault,
          minSelections:
            assignment.minSelectionsOverride ?? assignment.group.minSelections,
          maxSelections:
            assignment.maxSelectionsOverride ?? assignment.group.maxSelections,
          options: assignment.group.options.map((option) => ({
            id: option.id,
            name: option.name,
            priceDelta: money(option.priceDelta),
            currencyCode: option.currencyCode,
          })),
        }));

      return {
        id: item.id,
        name: item.name,
        description: item.description,
        price: money(item.currentPrice),
        currencyCode: item.currencyCode,
        badge: item.badge,
        categoryId: item.menuCategoryId ?? 'other',
        categoryName:
          item.category?.name ?? item.station?.name ?? PACKAGING_STATION_NAME,
        stationName: item.station?.name ?? PACKAGING_STATION_NAME,
        imageUrl: item.imageFile?.path
          ? item.imageFile.path.replace(/\\/g, '/')
          : null,
        modifierGroups,
      };
    };

    const publicItems = menuItems.map(mapItem);

    // Featured items
    const featuredIds = new Set(config.featuredItemIds ?? []);
    const featuredItems =
      featuredIds.size > 0
        ? publicItems.filter((i) => featuredIds.has(i.id))
        : publicItems.slice(0, 4);

    const { session, activeSession } = await this.loadPublicActiveSession(
      table.id,
    );

    const publicTable: PublicTableInfoDto = {
      id: table.id,
      displayName: table.displayName,
      displayNumber: table.displayNumber,
      locationName: table.location.name,
      status: table.status,
      currentSessionId: session?.id ?? null,
    };

    const theme = (site.themeJson as Record<string, unknown>) || {};
    const publicTenant: PublicTenantInfoDto = {
      id: tenant.id,
      name: tenant.displayName,
      slug: site.slug,
      logoUrl: (theme.logoUrl as string) || null,
      phone: null,
      city: null,
      address: null,
      currencyCode: tenant.currencyCode || 'ETB',
    };

    return {
      tenant: publicTenant,
      table: publicTable,
      config,
      categories: publicCategories,
      featuredItems,
      items: publicItems,
      activeSession,
    };
  }

  /**
   * Lightweight poll target for guest tables — session/order status only.
   * Avoids re-downloading the full menu every few seconds.
   */
  async getPublicTableSession(
    slug: string,
    tableId: string,
  ): Promise<{ activeSession: PublicActiveSessionDto | null }> {
    const site = await this.prisma.tenantSite.findUnique({
      where: { slug },
      include: { tenant: true },
    });
    if (!site) throw new NotFoundException('Restaurant not found.');

    const siteBranchFilter = site.branchId
      ? { branchId: site.branchId }
      : {};

    let table = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        tenantId: site.tenantId,
        ...siteBranchFilter,
      },
    });
    if (!table) {
      table = await this.prisma.diningTable.findFirst({
        where: {
          displayNumber: tableId,
          tenantId: site.tenantId,
          ...siteBranchFilter,
        },
      });
    }
    if (!table) throw new NotFoundException('Table not found.');

    const { activeSession } = await this.loadPublicActiveSession(table.id);
    return { activeSession };
  }

  async loadPublicActiveSession(tableId: string): Promise<{
    session: { id: string } | null;
    activeSession: PublicActiveSessionDto | null;
  }> {
    const session = await this.prisma.tableSession.findFirst({
      where: {
        tableId,
        status: { in: ['OPEN', 'ACTIVE_ORDER', 'BILL_REQUESTED'] },
        closedAt: null,
      },
      include: {
        orders: {
          include: {
            items: true,
          },
        },
      },
      orderBy: { openedAt: 'desc' },
    });

    if (!session) {
      return { session: null, activeSession: null };
    }

    const orderItems = session.orders.flatMap((o) => o.items);
    const activeLines: PublicActiveOrderItemDto[] = orderItems.map((oi) => ({
      id: oi.id,
      name: oi.itemNameSnapshot,
      quantity: oi.quantity,
      state: oi.state,
      price: money(new Prisma.Decimal(oi.unitPriceSnapshot).mul(oi.quantity)),
      comment: oi.specialInstruction,
      createdAt: oi.createdAt.toISOString(),
    }));

    const total = orderItems.reduce(
      (sum, oi) =>
        sum.plus(new Prisma.Decimal(oi.unitPriceSnapshot).mul(oi.quantity)),
      new Prisma.Decimal(0),
    );

    return {
      session: { id: session.id },
      activeSession: {
        sessionId: session.id,
        status: session.status,
        customerCount: session.guestCount ?? 2,
        openedAt: session.openedAt.toISOString(),
        items: activeLines,
        totalAmount: money(total),
      },
    };
  }
}
