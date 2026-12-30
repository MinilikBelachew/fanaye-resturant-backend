import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { computeOfferPricing } from '../../suppliers/suppliers.util';
import { ListMarketItemsQueryDto } from '../dto/market-prices.dto';
import { isUuid } from '../shared/market-prices.helpers';

@Injectable()
export class MarketPricesReadsService {
  constructor(private readonly prisma: PrismaService) {}

  mapMarketItem(row: {
    id: string;
    name: string;
    slug: string;
    categoryId: string;
    unitId: string;
    photoUrl: string | null;
    description: string | null;
    isFeaturedOnLanding: boolean;
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
    category: { id: string; name: string; slug: string };
    unit: { id: string; code: string; label: string };
    prices: Array<{
      id: string;
      marketplaceId: string;
      price: Prisma.Decimal;
      previousPrice: Prisma.Decimal | null;
      updatedByName: string | null;
      updatedAt: Date;
      marketplace: {
        id: string;
        name: string;
        slug: string;
        city: string | null;
        area: string | null;
        isActive: boolean;
      };
    }>;
  }) {
    const activePrices = row.prices
      .filter((p) => p.marketplace.isActive)
      .map((p) => {
        const priceNum = Number(p.price);
        const prevNum = p.previousPrice !== null ? Number(p.previousPrice) : null;
        const changePercent =
          prevNum && prevNum > 0
            ? Number((((priceNum - prevNum) / prevNum) * 100).toFixed(1))
            : null;
        return {
          id: p.id,
          marketplaceId: p.marketplaceId,
          marketplaceName: p.marketplace.name,
          marketplaceSlug: p.marketplace.slug,
          city: p.marketplace.city,
          area: p.marketplace.area,
          price: priceNum,
          previousPrice: prevNum,
          changePercent,
          updatedByName: p.updatedByName,
          updatedAt: p.updatedAt.toISOString(),
        };
      })
      .sort((a, b) => a.price - b.price);

    const priceValues = activePrices.map((p) => p.price);
    const averagePrice =
      priceValues.length > 0
        ? Number(
            (
              priceValues.reduce((sum, val) => sum + val, 0) /
              priceValues.length
            ).toFixed(2),
          )
        : null;

    const prevValues = activePrices
      .map((p) => p.previousPrice ?? p.price)
      .filter((v) => v > 0);
    const previousAveragePrice =
      prevValues.length > 0
        ? Number(
            (
              prevValues.reduce((sum, val) => sum + val, 0) / prevValues.length
            ).toFixed(2),
          )
        : null;

    const changePercent =
      averagePrice !== null &&
      previousAveragePrice !== null &&
      previousAveragePrice > 0
        ? Number(
            (
              ((averagePrice - previousAveragePrice) / previousAveragePrice) *
              100
            ).toFixed(1),
          )
        : null;

    const minPrice = priceValues.length > 0 ? Math.min(...priceValues) : null;
    const maxPrice = priceValues.length > 0 ? Math.max(...priceValues) : null;
    const sortedDates = activePrices.map((p) => p.updatedAt).sort();
    const lastUpdatedAt =
      sortedDates.length > 0
        ? sortedDates[sortedDates.length - 1]
        : row.updatedAt.toISOString();

    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      categoryId: row.categoryId,
      category: row.category,
      unitId: row.unitId,
      unit: row.unit,
      photoUrl: row.photoUrl,
      description: row.description,
      isFeaturedOnLanding: row.isFeaturedOnLanding,
      isActive: row.isActive,
      averagePrice,
      previousAveragePrice,
      changePercent,
      minPrice,
      maxPrice,
      marketplaceCount: activePrices.length,
      marketPrices: activePrices,
      lastUpdatedAt,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listMetadata(includeInactive = false) {
    const whereActive = includeInactive ? {} : { isActive: true };
    const [categories, units, marketplaces] = await Promise.all([
      this.prisma.marketCategory.findMany({
        where: whereActive,
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.marketUnit.findMany({
        where: whereActive,
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      }),
      this.prisma.marketplace.findMany({
        where: whereActive,
        orderBy: [{ name: 'asc' }],
      }),
    ]);

    return { categories, units, marketplaces };
  }

  async listItems(query: ListMarketItemsQueryDto, allowInactive = false) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 24));
    const search = query.search?.trim();

    const where: Prisma.MarketItemWhereInput = {
      ...(allowInactive && query.includeInactive ? {} : { isActive: true }),
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.featuredOnly ? { isFeaturedOnLanding: true } : {}),
      ...(query.marketplaceId
        ? { prices: { some: { marketplaceId: query.marketplaceId } } }
        : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { description: { contains: search, mode: 'insensitive' } },
              {
                category: { name: { contains: search, mode: 'insensitive' } },
              },
            ],
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.marketItem.findMany({
        where,
        include: {
          category: { select: { id: true, name: true, slug: true } },
          unit: { select: { id: true, code: true, label: true } },
          prices: {
            include: {
              marketplace: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  city: true,
                  area: true,
                  isActive: true,
                },
              },
            },
          },
        },
        orderBy: [
          { isFeaturedOnLanding: 'desc' },
          { updatedAt: 'desc' },
          { name: 'asc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.marketItem.count({ where }),
    ]);

    return {
      items: rows.map((r) => this.mapMarketItem(r)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getItemDetail(idOrSlug: string) {
    const where: Prisma.MarketItemWhereInput = isUuid(idOrSlug)
      ? { id: idOrSlug }
      : { slug: idOrSlug };

    const row = await this.prisma.marketItem.findFirst({
      where: { ...where, isActive: true },
      include: {
        category: { select: { id: true, name: true, slug: true } },
        unit: { select: { id: true, code: true, label: true } },
        prices: {
          include: {
            marketplace: {
              select: {
                id: true,
                name: true,
                slug: true,
                city: true,
                area: true,
                isActive: true,
              },
            },
          },
        },
      },
    });

    if (!row) {
      throw new NotFoundException('Market item not found.');
    }

    const [historyRows, supplierOfferRows] = await Promise.all([
      this.prisma.marketPriceHistory.findMany({
        where: { itemId: row.id },
        include: {
          marketplace: { select: { id: true, name: true, slug: true } },
        },
        orderBy: { recordedAt: 'desc' },
        take: 60,
      }),
      typeof this.prisma.supplierProduct?.findMany === 'function'
        ? this.prisma.supplierProduct.findMany({
            where: {
              marketItemId: row.id,
              isActive: true,
              supplier: { isActive: true },
            },
            include: {
              supplier: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  logoUrl: true,
                  phone: true,
                  whatsapp: true,
                  city: true,
                  area: true,
                  deliveryIncluded: true,
                  deliveryNote: true,
                  averageRating: true,
                  ratingCount: true,
                  isVerified: true,
                },
              },
            },
            orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }],
            take: 25,
          })
        : Promise.resolve([]),
    ]);

    return {
      ...this.mapMarketItem(row),
      supplierOffers: supplierOfferRows.map((o) => {
        const pricing = computeOfferPricing({
          price: Number(o.price),
          discountPercent:
            o.discountPercent != null ? Number(o.discountPercent) : null,
          discountPrice:
            o.discountPrice != null ? Number(o.discountPrice) : null,
        });
        return {
          id: o.id,
          name: o.name,
          photoUrl: o.photoUrl ?? row.photoUrl,
          unitLabel: o.unitLabel,
          price: pricing.price,
          discountPercent: pricing.discountPercent,
          effectivePrice: pricing.effectivePrice,
          hasDiscount: pricing.hasDiscount,
          isQuoteOnly: pricing.isQuoteOnly,
          inStock: o.inStock,
          deliveryIncluded:
            o.deliveryIncluded !== null
              ? o.deliveryIncluded
              : o.supplier.deliveryIncluded,
          minOrderNote: o.minOrderNote,
          supplier: {
            id: o.supplier.id,
            name: o.supplier.name,
            slug: o.supplier.slug,
            logoUrl: o.supplier.logoUrl,
            phone: o.supplier.phone,
            whatsapp: o.supplier.whatsapp,
            city: o.supplier.city,
            area: o.supplier.area,
            deliveryNote: o.supplier.deliveryNote,
            averageRating: Number(o.supplier.averageRating),
            ratingCount: o.supplier.ratingCount,
            isVerified: o.supplier.isVerified,
          },
        };
      }),
      history: historyRows
        .reverse()
        .map((h) => ({
          id: h.id,
          marketplaceId: h.marketplaceId,
          marketplaceName: h.marketplace.name,
          price: Number(h.price),
          recordedByName: h.recordedByName,
          recordedAt: h.recordedAt.toISOString(),
        })),
    };
  }

  async listPriceHistory(query: {
    page?: number;
    dateFrom?: string;
    dateTo?: string;
    itemId?: string;
    marketplaceId?: string;
    categoryId?: string;
    limit?: number;
  }) {
    const where: Prisma.MarketPriceHistoryWhereInput = {};
    if (query.itemId) where.itemId = query.itemId;
    if (query.marketplaceId) where.marketplaceId = query.marketplaceId;
    if (query.categoryId) {
      where.item = { categoryId: query.categoryId };
    }
    if (query.dateFrom || query.dateTo) {
      where.recordedAt = {};
      if (query.dateFrom) {
        const from = new Date(query.dateFrom);
        if (!Number.isNaN(from.getTime())) {
          where.recordedAt.gte = from;
        }
      }
      if (query.dateTo) {
        const to = new Date(query.dateTo);
        if (!Number.isNaN(to.getTime())) {
          // Include the entire end day if a YYYY-MM-DD string was passed
          if (query.dateTo.length <= 10) {
            to.setHours(23, 59, 59, 999);
          }
          where.recordedAt.lte = to;
        }
      }
    }

    const take = Math.min(Math.max(Number(query.limit) || 150, 1), 500);

    const page =
      Number.isSafeInteger(query.page) && query.page! > 0 ? query.page! : 1;
    const [stats, rows] = await this.prisma.$transaction([
      this.prisma.marketPriceHistory.aggregate({
        where,
        _count: true,
        _min: { price: true },
        _max: { price: true },
        _avg: { price: true },
      }),
      this.prisma.marketPriceHistory.findMany({
        where,
        include: {
          item: {
            select: {
              id: true,
              name: true,
              slug: true,
              category: { select: { id: true, name: true } },
              unit: { select: { code: true, label: true } },
            },
          },
          marketplace: { select: { id: true, name: true, slug: true } },
        },
        orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * take,
        take,
      }),
    ]);
    return {
      page,
      totalPages: Math.max(1, Math.ceil(stats._count / take)),
      entries: rows.map((r) => ({
        id: r.id,
        itemId: r.itemId,
        itemName: r.item.name,
        itemSlug: r.item.slug,
        categoryName: r.item.category.name,
        unitCode: r.item.unit.code,
        marketplaceId: r.marketplaceId,
        marketplaceName: r.marketplace.name,
        price: Number(r.price),
        recordedByName: r.recordedByName,
        recordedAt: r.recordedAt.toISOString(),
      })),
      summary: {
        count: stats._count,
        avgPrice:
          stats._avg.price == null ? null : Number(stats._avg.price.toFixed(2)),
        minPrice: stats._min.price == null ? null : Number(stats._min.price),
        maxPrice: stats._max.price == null ? null : Number(stats._max.price),
      },
    };
  }
}
