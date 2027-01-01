import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { SessionOrdersResponseDto } from '../dto/order-response.dto';
import { WaiterMenuResponseDto } from '../dto/waiter-menu-response.dto';
import { isEffectiveVip, resolveVipUnitPrice } from '../vip-pricing.util';
import {
  loadBranchPriceRules,
  loadBranchTimezone,
} from '../timed-pricing.loader';
import { resolveUnitPrice } from '../timed-pricing.util';
import { OrdersAccessService } from '../access/orders-access.service';
import { money, toItemDto } from '../shared/orders.helpers';
import {
  PACKAGING_STATION_NAME,
  menuItemAvailableOnBranch,
} from '../../menu/shared/menu-item-prep';

@Injectable()
export class OrdersReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrdersAccessService,
  ) {}

  async waiterMenu(
    userId: string,
    query: {
      tableSessionId?: string;
      search?: string;
      categoryId?: string;
      periodId?: string;
    },
  ): Promise<WaiterMenuResponseDto> {
    const context = await this.access.requireWaiter(userId);
    let seatingVip = false;
    let defaultVipPercent: Prisma.Decimal | number = 0;
    if (query.tableSessionId) {
      const session = await this.prisma.tableSession.findFirst({
        where: {
          id: query.tableSessionId,
          branchId: context.branchId!,
        },
        include: {
          table: { include: { location: true } },
        },
      });
      if (!session) {
        throw new NotFoundException('Table session not found.');
      }
      seatingVip = isEffectiveVip(session.table);
    }
    const tenantSettings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: context.tenantId! },
      select: { defaultVipPercent: true },
    });
    defaultVipPercent = tenantSettings?.defaultVipPercent ?? 0;
    const [priceRules, timeZone] = await Promise.all([
      loadBranchPriceRules(
        this.prisma,
        context.tenantId!,
        context.branchId!,
      ),
      loadBranchTimezone(this.prisma, context.branchId!),
    ]);

    let menu = await this.prisma.menu.findFirst({
      where: {
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchId: context.branchId!,
      },
      include: {
        periods: {
          where: { status: 'ACTIVE' },
          orderBy: { sortOrder: 'asc' },
        },
        categories: {
          where: { status: 'ACTIVE' },
          orderBy: { sortOrder: 'asc' },
        },
      },
      orderBy: [{ items: { _count: 'desc' } }, { createdAt: 'asc' }],
    });
    if (!menu) {
      menu = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1));`,
          `menu:${context.tenantId!}:${context.branchId!}`,
        );
        const existing = await tx.menu.findFirst({
          where: {
            tenantId: context.tenantId!,
            status: 'ACTIVE',
            branchId: context.branchId!,
          },
          include: {
            periods: {
              where: { status: 'ACTIVE' },
              orderBy: { sortOrder: 'asc' },
            },
            categories: {
              where: { status: 'ACTIVE' },
              orderBy: { sortOrder: 'asc' },
            },
          },
          orderBy: [{ items: { _count: 'desc' } }, { createdAt: 'asc' }],
        });
        if (existing) return existing;

        return tx.menu.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            name: 'Main Menu',
            status: 'ACTIVE',
            periods: {
              create: [
                {
                  tenantId: context.tenantId!,
                  name: 'All day',
                  startLocalTime: new Date('1970-01-01T07:00:00.000Z'),
                  endLocalTime: new Date('1970-01-01T23:00:00.000Z'),
                  daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
                  status: 'ACTIVE',
                  sortOrder: 0,
                },
              ],
            },
            categories: {
              create: [
                {
                  tenantId: context.tenantId!,
                  name: 'Kitchen',
                  sortOrder: 0,
                  status: 'ACTIVE',
                },
                {
                  tenantId: context.tenantId!,
                  name: 'Barista',
                  sortOrder: 1,
                  status: 'ACTIVE',
                },
                {
                  tenantId: context.tenantId!,
                  name: 'Cakes',
                  sortOrder: 2,
                  status: 'ACTIVE',
                },
                {
                  tenantId: context.tenantId!,
                  name: 'Soft Drinks',
                  sortOrder: 3,
                  status: 'ACTIVE',
                },
              ],
            },
          },
          include: {
            periods: {
              where: { status: 'ACTIVE' },
              orderBy: { sortOrder: 'asc' },
            },
            categories: {
              where: { status: 'ACTIVE' },
              orderBy: { sortOrder: 'asc' },
            },
          },
        });
      });
    }

    const activePeriod =
      menu.periods.find((period) => period.id === query.periodId) ??
      menu.periods[0] ??
      null;

    const items = await this.prisma.menuItem.findMany({
      where: {
        tenantId: context.tenantId!,
        menuId: menu.id,
        status: 'ACTIVE',
        ...menuItemAvailableOnBranch(context.branchId!),
        ...(query.categoryId ? { menuCategoryId: query.categoryId } : {}),
        ...(query.search
          ? {
              OR: [
                {
                  name: { contains: query.search, mode: 'insensitive' },
                },
                {
                  description: {
                    contains: query.search,
                    mode: 'insensitive',
                  },
                },
              ],
            }
          : {}),
      },
      include: {
        category: true,
        station: true,
        periods: true,
        imageFile: true,
        overrides: {
          where: {
            branchId: context.branchId!,
            OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        modifiers: {
          orderBy: { sortOrder: 'asc' },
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
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    const visible = items.filter((item) => {
      if (!activePeriod) return true;
      if (item.periods.length === 0) return true;
      return item.periods.some(
        (assignment) => assignment.menuPeriodId === activePeriod.id,
      );
    });

    return {
      menuId: menu.id,
      isVip: seatingVip,
      activePeriod: activePeriod
        ? { id: activePeriod.id, name: activePeriod.name }
        : null,
      categories: menu.categories.map((category) => ({
        id: category.id,
        name: category.name,
        sortOrder: category.sortOrder,
      })),
      items: visible.map((item) => {
        const override = item.overrides[0] ?? null;
        const remainingQty =
          override?.state === 'LIMITED' && override.remainingQty != null
            ? override.remainingQty
            : null;
        const soldOut =
          item.soldOut || remainingQty === 0 || override?.state === 'SOLD_OUT';
        const resolved = resolveUnitPrice({
          currentPrice: item.currentPrice,
          isVip: seatingVip,
          itemVipPercent: item.vipPercent,
          defaultVipPercent,
          rules: priceRules,
          menuItemId: item.id,
          menuCategoryId: item.menuCategoryId,
          timeZone,
          resolveVip: resolveVipUnitPrice,
        });
        const base = money(item.currentPrice);
        const price = money(resolved.unitPrice);
        return {
          id: item.id,
          name: item.name,
          description: item.description,
          price,
          basePrice:
            !seatingVip && resolved.priceRuleId && price !== base
              ? base
              : null,
          priceRuleName: seatingVip ? null : resolved.priceRuleName,
          currencyCode: item.currencyCode,
          soldOut,
          remainingQty,
          categoryId: item.menuCategoryId,
          categoryName:
            item.category?.name ?? item.station?.name ?? PACKAGING_STATION_NAME,
          requiresPreparation: item.requiresPreparation,
          station: item.station
            ? { id: item.station.id, name: item.station.name }
            : null,
          expectedPrepMinutes: item.expectedPrepMinutes,
          imageKey: item.imageKey,
          imageFileId: item.imageFileId,
          imageUrl: item.imageFile?.path
            ? item.imageFile.path.replace(/\\/g, '/')
            : null,
          modifierGroups: item.modifiers
            .filter((assignment) => assignment.group.status === 'ACTIVE')
            .map((assignment) => {
              const min =
                assignment.minSelectionsOverride ??
                assignment.group.minSelections;
              const required =
                assignment.requiredOverride ?? assignment.group.requiredDefault;
              return {
                id: assignment.group.id,
                name: assignment.group.name,
                required,
                minSelections: min,
                maxSelections:
                  assignment.maxSelectionsOverride ??
                  assignment.group.maxSelections,
                options: assignment.group.options.map((option) => ({
                  id: option.id,
                  name: option.name,
                  priceDelta: money(option.priceDelta),
                  currencyCode: option.currencyCode,
                })),
              };
            }),
        };
      }),
    };
  }

  async listSessionOrders(
    userId: string,
    tableSessionId: string,
  ): Promise<SessionOrdersResponseDto> {
    const context = await this.access.requireBranch(userId);
    const session = await this.prisma.tableSession.findFirst({
      where: {
        id: tableSessionId,
        branchId: context.branchId!,
      },
      include: {
        orders: {
          orderBy: { confirmedAt: 'asc' },
          include: {
            items: {
              orderBy: { confirmedAt: 'asc' },
              include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
            },
          },
        },
      },
    });
    if (!session) {
      throw new NotFoundException('Table session not found.');
    }

    return {
      tableSessionId: session.id,
      roomSessionId: null,
      sessionStatus: session.status,
      version: session.version,
      data: session.orders.map((order) => ({
        orderId: order.id,
        status: order.status,
        confirmedAt: order.confirmedAt,
        items: order.items.map(toItemDto),
      })),
    };
  }

  async listRoomSessionOrders(
    userId: string,
    roomSessionId: string,
  ): Promise<SessionOrdersResponseDto> {
    const context = await this.access.requireBranch(userId);
    const session = await this.prisma.roomSession.findFirst({
      where: {
        id: roomSessionId,
        branchId: context.branchId!,
      },
      include: {
        orders: {
          orderBy: { confirmedAt: 'asc' },
          include: {
            items: {
              orderBy: { confirmedAt: 'asc' },
              include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
            },
          },
        },
      },
    });
    if (!session) {
      throw new NotFoundException('Room session not found.');
    }

    return {
      tableSessionId: null,
      roomSessionId: session.id,
      sessionStatus: session.status,
      version: session.version,
      data: session.orders.map((order) => ({
        orderId: order.id,
        status: order.status,
        confirmedAt: order.confirmedAt,
        items: order.items.map(toItemDto),
      })),
    };
  }
}
