import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { PLATFORM_ROLE_CODE } from '../identity/identity.constants';
import { SuperAdminAccessService } from '../super-admin/access/super-admin-access.service';
import {
  CreateSupplierDto,
  CreateSupplierProductDto,
  ListSuppliersQueryDto,
  RateSupplierDto,
  UpdateSupplierDto,
  UpdateSupplierProductDto,
} from './dto/suppliers.dto';
import { DEFAULT_SUPPLIER_SEEDS } from './suppliers.seed-data';
import {
  computeEffectiveSupplierRating,
  computeOfferPricing,
  marketAveragePrice,
  slugifySupplier,
} from './suppliers.util';

const TENANT_SUPPLIER_ROLES = new Set([
  'OWNER_ADMIN',
  'MANAGER',
  'STORE_MANAGER',
]);

const PLATFORM_ROLES = new Set([
  PLATFORM_ROLE_CODE,
  'SUPER_ADMIN',
  'PLATFORM_ADMIN',
]);

function decOrNull(val: number | null | undefined): Prisma.Decimal | null {
  if (val === undefined || val === null) return null;
  return new Prisma.Decimal(val);
}

const SUPPLIER_INCLUDE = {
  products: {
    orderBy: [{ sortOrder: 'asc' as const }, { createdAt: 'asc' as const }],
    include: {
      marketItem: {
        select: {
          id: true,
          name: true,
          slug: true,
          photoUrl: true,
          unit: { select: { code: true, label: true } },
          category: { select: { id: true, name: true } },
          prices: {
            select: {
              price: true,
              marketplace: { select: { isActive: true } },
            },
          },
        },
      },
      marketUnit: {
        select: { id: true, code: true, label: true },
      },
    },
  },
  ratings: {
    orderBy: { updatedAt: 'desc' as const },
    take: 25,
    select: {
      id: true,
      tenantId: true,
      tenantName: true,
      ratedByName: true,
      rating: true,
      comment: true,
      updatedAt: true,
    },
  },
};

type SupplierWithRelations = Prisma.SupplierGetPayload<{
  include: typeof SUPPLIER_INCLUDE;
}>;

@Injectable()
export class SuppliersService implements OnModuleInit {
  private readonly logger = new Logger(SuppliersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly identityContext: IdentityContextService,
    private readonly superAdminAccess: SuperAdminAccessService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.seedIfEmpty();
    } catch (err) {
      this.logger.warn(
        `Skipped Supplier bootstrap seed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async verifyTenantReader(userId: string) {
    const ctx = await this.identityContext.getByUserId(userId);
    const isPlatform = PLATFORM_ROLES.has(ctx.roleCode);
    if (isPlatform) return { ctx, isPlatform: true };
    if (!ctx.tenantId || !TENANT_SUPPLIER_ROLES.has(ctx.roleCode)) {
      throw new ForbiddenException(
        'Suppliers directory is restricted to Owners, Managers, Store Managers, and Super Admins.',
      );
    }
    return { ctx, isPlatform: false };
  }

  async seedIfEmpty(): Promise<{ insertedSuppliers: number; insertedProducts: number }> {
    const existingCount = await this.prisma.supplier.count();
    if (existingCount > 0) {
      return { insertedSuppliers: 0, insertedProducts: 0 };
    }
    return this.insertMissingDefaultSuppliers();
  }

  async seedDefaultsForAdmin(userId: string) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    return this.insertMissingDefaultSuppliers();
  }

  private async insertMissingDefaultSuppliers(): Promise<{
    insertedSuppliers: number;
    insertedProducts: number;
  }> {
    const [existingSlugs, marketItems, marketUnits] = await Promise.all([
      this.prisma.supplier.findMany({ select: { slug: true } }),
      this.prisma.marketItem.findMany({ select: { id: true, slug: true } }),
      this.prisma.marketUnit.findMany({ select: { id: true, code: true } }),
    ]);

    const seenSlugs = new Set(existingSlugs.map((s) => s.slug));
    const itemBySlug = new Map(marketItems.map((i) => [i.slug, i.id]));
    const unitByCode = new Map(marketUnits.map((u) => [u.code, u.id]));

    let insertedSuppliers = 0;
    let insertedProducts = 0;

    for (const seed of DEFAULT_SUPPLIER_SEEDS) {
      if (seenSlugs.has(seed.slug)) continue;
      const supplier = await this.prisma.supplier.create({
        data: {
          name: seed.name,
          slug: seed.slug,
          logoUrl: seed.logoUrl,
          contactPerson: seed.contactPerson,
          phone: seed.phone,
          altPhone: seed.altPhone,
          whatsapp: seed.whatsapp,
          email: seed.email,
          website: seed.website,
          city: seed.city,
          area: seed.area,
          address: seed.address,
          deliveryIncluded: seed.deliveryIncluded,
          deliveryNote: seed.deliveryNote,
          adminRating: new Prisma.Decimal(seed.adminRating),
          averageRating: new Prisma.Decimal(seed.adminRating),
          ratingCount: 0,
          description: seed.description,
          isVerified: true,
          isActive: true,
          sortOrder: 0,
        },
      });
      insertedSuppliers += 1;

      for (const prod of seed.products) {
        const pricing = computeOfferPricing({
          price: prod.price,
          discountPercent: prod.discountPercent,
          discountPrice: prod.discountPrice,
        });
        await this.prisma.supplierProduct.create({
          data: {
            supplierId: supplier.id,
            marketItemId: prod.marketItemSlug
              ? (itemBySlug.get(prod.marketItemSlug) ?? null)
              : null,
            marketUnitId: prod.marketUnitCode
              ? (unitByCode.get(prod.marketUnitCode) ?? null)
              : null,
            name: prod.name,
            photoUrl: prod.photoUrl,
            unitLabel: prod.unitLabel,
            price: new Prisma.Decimal(pricing.price),
            discountPercent: decOrNull(pricing.discountPercent),
            discountPrice: decOrNull(pricing.discountPrice),
            deliveryIncluded: prod.deliveryIncluded,
            minOrderNote: prod.minOrderNote ?? null,
            description: prod.description ?? null,
            inStock: true,
            isActive: true,
            sortOrder: prod.sortOrder,
          },
        });
        insertedProducts += 1;
      }
    }

    return { insertedSuppliers, insertedProducts };
  }

  private mapSupplier(
    row: SupplierWithRelations,
    opts: { tenantId?: string | null; includeInactiveProducts?: boolean },
  ) {
    const products = row.products
      .filter((p) => (opts.includeInactiveProducts ? true : p.isActive))
      .map((p) => {
        const pricing = computeOfferPricing({
          price: Number(p.price),
          discountPercent:
            p.discountPercent != null ? Number(p.discountPercent) : null,
          discountPrice:
            p.discountPrice != null ? Number(p.discountPrice) : null,
        });
        const marketAvg = p.marketItem
          ? marketAveragePrice(p.marketItem.prices)
          : null;
        return {
          id: p.id,
          supplierId: p.supplierId,
          marketItemId: p.marketItemId,
          marketItem: p.marketItem
            ? {
                id: p.marketItem.id,
                name: p.marketItem.name,
                slug: p.marketItem.slug,
                categoryName: p.marketItem.category.name,
                unitCode: p.marketItem.unit.code,
                averagePrice: marketAvg,
              }
            : null,
          marketUnitId: p.marketUnitId,
          marketUnit: p.marketUnit,
          name: p.name,
          photoUrl: p.photoUrl ?? p.marketItem?.photoUrl ?? null,
          unitLabel: p.unitLabel,
          price: pricing.price,
          discountPercent: pricing.discountPercent,
          discountPrice: pricing.discountPrice,
          effectivePrice: pricing.effectivePrice,
          savingsAmount: pricing.savingsAmount,
          hasDiscount: pricing.hasDiscount,
          isQuoteOnly: pricing.isQuoteOnly,
          deliveryIncluded:
            p.deliveryIncluded !== null
              ? p.deliveryIncluded
              : row.deliveryIncluded,
          deliveryOverride: p.deliveryIncluded,
          minOrderNote: p.minOrderNote,
          description: p.description,
          inStock: p.inStock,
          isActive: p.isActive,
          sortOrder: p.sortOrder,
          createdAt: p.createdAt.toISOString(),
          updatedAt: p.updatedAt.toISOString(),
        };
      });

    const myRatingRow = opts.tenantId
      ? row.ratings.find((r) => r.tenantId === opts.tenantId)
      : undefined;

    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      logoUrl: row.logoUrl,
      contactPerson: row.contactPerson,
      phone: row.phone,
      altPhone: row.altPhone,
      whatsapp: row.whatsapp,
      email: row.email,
      website: row.website,
      city: row.city,
      area: row.area,
      address: row.address,
      deliveryIncluded: row.deliveryIncluded,
      deliveryNote: row.deliveryNote,
      adminRating: row.adminRating != null ? Number(row.adminRating) : null,
      averageRating: Number(row.averageRating),
      ratingCount: row.ratingCount,
      myRating: myRatingRow
        ? {
            rating: myRatingRow.rating,
            comment: myRatingRow.comment,
            updatedAt: myRatingRow.updatedAt.toISOString(),
          }
        : null,
      recentRatings: row.ratings.slice(0, 6).map((r) => ({
        id: r.id,
        tenantName: r.tenantName,
        ratedByName: r.ratedByName,
        rating: r.rating,
        comment: r.comment,
        updatedAt: r.updatedAt.toISOString(),
      })),
      description: row.description,
      isVerified: row.isVerified,
      isActive: row.isActive,
      sortOrder: row.sortOrder,
      products,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listCatalogOptions(userId: string) {
    await this.verifyTenantReader(userId);
    const [items, units] = await Promise.all([
      this.prisma.marketItem.findMany({
        where: { isActive: true },
        orderBy: [{ name: 'asc' }],
        select: {
          id: true,
          name: true,
          slug: true,
          photoUrl: true,
          category: { select: { name: true } },
          unit: { select: { id: true, code: true, label: true } },
          prices: {
            select: {
              price: true,
              marketplace: { select: { isActive: true } },
            },
          },
        },
      }),
      this.prisma.marketUnit.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
        select: { id: true, code: true, label: true },
      }),
    ]);

    return {
      marketItems: items.map((i) => ({
        id: i.id,
        name: i.name,
        slug: i.slug,
        photoUrl: i.photoUrl,
        categoryName: i.category.name,
        unitId: i.unit.id,
        unitCode: i.unit.code,
        unitLabel: i.unit.label,
        averagePrice: marketAveragePrice(i.prices),
      })),
      units,
    };
  }

  async listForTenant(userId: string, query: ListSuppliersQueryDto) {
    const { ctx } = await this.verifyTenantReader(userId);
    const rows = await this.prisma.supplier.findMany({
      where: { isActive: true },
      orderBy: [
        { sortOrder: 'asc' },
        { averageRating: 'desc' },
        { name: 'asc' },
      ],
      include: SUPPLIER_INCLUDE,
    });

    const q = query.search?.trim().toLowerCase() ?? '';
    const mapped = rows
      .map((r) =>
        this.mapSupplier(r, {
          tenantId: ctx.tenantId,
          includeInactiveProducts: false,
        }),
      )
      .filter((sup) => {
        if (
          query.deliveryIncluded !== undefined &&
          sup.deliveryIncluded !== query.deliveryIncluded &&
          !sup.products.some(
            (p) => p.deliveryIncluded === query.deliveryIncluded,
          )
        ) {
          return false;
        }
        if (
          query.hasDiscountOnly &&
          !sup.products.some((p) => p.hasDiscount)
        ) {
          return false;
        }
        if (query.inStockOnly && !sup.products.some((p) => p.inStock)) {
          return false;
        }
        if (
          query.marketItemId &&
          !sup.products.some((p) => p.marketItemId === query.marketItemId)
        ) {
          return false;
        }
        if (q) {
          const supplierMatch =
            sup.name.toLowerCase().includes(q) ||
            (sup.city ?? '').toLowerCase().includes(q) ||
            (sup.area ?? '').toLowerCase().includes(q) ||
            (sup.description ?? '').toLowerCase().includes(q);
          const productMatch = sup.products.some(
            (p) =>
              p.name.toLowerCase().includes(q) ||
              (p.marketItem?.name ?? '').toLowerCase().includes(q) ||
              (p.description ?? '').toLowerCase().includes(q),
          );
          if (!supplierMatch && !productMatch) return false;
        }
        return true;
      });

    return { items: mapped, total: mapped.length };
  }

  async getDetailForTenant(userId: string, idOrSlug: string) {
    const { ctx, isPlatform } = await this.verifyTenantReader(userId);
    const row = await this.prisma.supplier.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }],
        ...(isPlatform ? {} : { isActive: true }),
      },
      include: SUPPLIER_INCLUDE,
    });
    if (!row) {
      throw new NotFoundException('Supplier not found.');
    }
    return this.mapSupplier(row, {
      tenantId: ctx.tenantId,
      includeInactiveProducts: isPlatform,
    });
  }

  async rateSupplier(
    userId: string,
    supplierId: string,
    dto: RateSupplierDto,
  ) {
    const { ctx } = await this.verifyTenantReader(userId);
    if (!ctx.tenantId) {
      throw new ForbiddenException(
        'Only restaurant Owners, Managers, or Store Managers can submit supplier ratings.',
      );
    }

    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, adminRating: true, isActive: true },
    });
    if (!supplier || !supplier.isActive) {
      throw new NotFoundException('Supplier not found.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.supplierRating.upsert({
        where: {
          supplierId_tenantId: {
            supplierId,
            tenantId: ctx.tenantId!,
          },
        },
        update: {
          ratedByUserId: userId,
          ratedByName: ctx.displayName ?? null,
          tenantName: ctx.tenantName ?? null,
          rating: dto.rating,
          comment: dto.comment?.trim() || null,
        },
        create: {
          supplierId,
          tenantId: ctx.tenantId!,
          ratedByUserId: userId,
          ratedByName: ctx.displayName ?? null,
          tenantName: ctx.tenantName ?? null,
          rating: dto.rating,
          comment: dto.comment?.trim() || null,
        },
      });

      const allRatings = await tx.supplierRating.findMany({
        where: { supplierId },
        select: { rating: true },
      });
      const stats = computeEffectiveSupplierRating({
        ratings: allRatings.map((r) => r.rating),
        adminRating:
          supplier.adminRating != null ? Number(supplier.adminRating) : null,
      });

      return tx.supplier.update({
        where: { id: supplierId },
        data: {
          averageRating: new Prisma.Decimal(stats.averageRating),
          ratingCount: stats.ratingCount,
        },
        include: SUPPLIER_INCLUDE,
      });
    });

    return this.mapSupplier(updated, {
      tenantId: ctx.tenantId,
      includeInactiveProducts: false,
    });
  }

  async listForAdmin(userId: string, query: ListSuppliersQueryDto) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const search = query.search?.trim();
    const rows = await this.prisma.supplier.findMany({
      where: search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { city: { contains: search, mode: 'insensitive' } },
              { area: { contains: search, mode: 'insensitive' } },
              {
                products: {
                  some: { name: { contains: search, mode: 'insensitive' } },
                },
              },
            ],
          }
        : undefined,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      include: SUPPLIER_INCLUDE,
    });
    return {
      items: rows.map((r) =>
        this.mapSupplier(r, { includeInactiveProducts: true }),
      ),
      total: rows.length,
    };
  }

  async createSupplier(userId: string, dto: CreateSupplierDto) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const baseSlug = slugifySupplier(dto.name);
    const clash = await this.prisma.supplier.findUnique({
      where: { slug: baseSlug },
      select: { id: true },
    });
    const slug = clash
      ? `${baseSlug}-${Date.now().toString(36).slice(-4)}`
      : baseSlug;

    const ratingStats = computeEffectiveSupplierRating({
      ratings: [],
      adminRating: dto.adminRating ?? null,
    });

    const created = await this.prisma.supplier.create({
      data: {
        name: dto.name.trim(),
        slug,
        logoUrl: dto.logoUrl?.trim() || null,
        contactPerson: dto.contactPerson?.trim() || null,
        phone: dto.phone?.trim() || null,
        altPhone: dto.altPhone?.trim() || null,
        whatsapp: dto.whatsapp?.trim() || null,
        email: dto.email?.trim() || null,
        website: dto.website?.trim() || null,
        city: dto.city?.trim() || null,
        area: dto.area?.trim() || null,
        address: dto.address?.trim() || null,
        deliveryIncluded: dto.deliveryIncluded ?? false,
        deliveryNote: dto.deliveryNote?.trim() || null,
        adminRating: decOrNull(dto.adminRating),
        averageRating: new Prisma.Decimal(ratingStats.averageRating),
        ratingCount: 0,
        description: dto.description?.trim() || null,
        isVerified: dto.isVerified ?? true,
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
        createdById: userId,
      },
      include: SUPPLIER_INCLUDE,
    });
    return this.mapSupplier(created, { includeInactiveProducts: true });
  }

  async updateSupplier(userId: string, id: string, dto: UpdateSupplierDto) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const existing = await this.prisma.supplier.findUnique({
      where: { id },
      include: { ratings: { select: { rating: true } } },
    });
    if (!existing) throw new NotFoundException('Supplier not found.');

    const nextAdminRating =
      dto.adminRating !== undefined
        ? dto.adminRating
        : existing.adminRating != null
          ? Number(existing.adminRating)
          : null;
    const stats = computeEffectiveSupplierRating({
      ratings: existing.ratings.map((r) => r.rating),
      adminRating: nextAdminRating,
    });

    const updated = await this.prisma.supplier.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.logoUrl !== undefined
          ? { logoUrl: dto.logoUrl?.trim() || null }
          : {}),
        ...(dto.contactPerson !== undefined
          ? { contactPerson: dto.contactPerson?.trim() || null }
          : {}),
        ...(dto.phone !== undefined
          ? { phone: dto.phone?.trim() || null }
          : {}),
        ...(dto.altPhone !== undefined
          ? { altPhone: dto.altPhone?.trim() || null }
          : {}),
        ...(dto.whatsapp !== undefined
          ? { whatsapp: dto.whatsapp?.trim() || null }
          : {}),
        ...(dto.email !== undefined
          ? { email: dto.email?.trim() || null }
          : {}),
        ...(dto.website !== undefined
          ? { website: dto.website?.trim() || null }
          : {}),
        ...(dto.city !== undefined ? { city: dto.city?.trim() || null } : {}),
        ...(dto.area !== undefined ? { area: dto.area?.trim() || null } : {}),
        ...(dto.address !== undefined
          ? { address: dto.address?.trim() || null }
          : {}),
        ...(dto.deliveryIncluded !== undefined
          ? { deliveryIncluded: dto.deliveryIncluded }
          : {}),
        ...(dto.deliveryNote !== undefined
          ? { deliveryNote: dto.deliveryNote?.trim() || null }
          : {}),
        ...(dto.adminRating !== undefined
          ? { adminRating: decOrNull(dto.adminRating) }
          : {}),
        averageRating: new Prisma.Decimal(stats.averageRating),
        ratingCount: stats.ratingCount,
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.isVerified !== undefined ? { isVerified: dto.isVerified } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
      },
      include: SUPPLIER_INCLUDE,
    });
    return this.mapSupplier(updated, { includeInactiveProducts: true });
  }

  async deleteSupplier(userId: string, id: string) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const existing = await this.prisma.supplier.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Supplier not found.');
    await this.prisma.supplier.delete({ where: { id } });
    return { deleted: true, id };
  }

  private async resolveLinkedCatalogRefs(input: {
    marketItemId?: string | null;
    marketUnitId?: string | null;
  }) {
    let marketItem: { id: string; photoUrl: string | null } | null = null;
    if (input.marketItemId) {
      marketItem = await this.prisma.marketItem.findUnique({
        where: { id: input.marketItemId },
        select: { id: true, photoUrl: true },
      });
      if (!marketItem) {
        throw new BadRequestException('Selected Market Item was not found.');
      }
    }
    if (input.marketUnitId) {
      const unit = await this.prisma.marketUnit.findUnique({
        where: { id: input.marketUnitId },
        select: { id: true },
      });
      if (!unit) {
        throw new BadRequestException('Selected Market Unit was not found.');
      }
    }
    return { marketItem };
  }

  async createProduct(
    userId: string,
    supplierId: string,
    dto: CreateSupplierProductDto,
  ) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true },
    });
    if (!supplier) throw new NotFoundException('Supplier not found.');

    const { marketItem } = await this.resolveLinkedCatalogRefs({
      marketItemId: dto.marketItemId,
      marketUnitId: dto.marketUnitId,
    });
    const pricing = computeOfferPricing({
      price: dto.price,
      discountPercent: dto.discountPercent,
      discountPrice: dto.discountPrice,
    });

    await this.prisma.supplierProduct.create({
      data: {
        supplierId,
        marketItemId: dto.marketItemId ?? null,
        marketUnitId: dto.marketUnitId ?? null,
        name: dto.name.trim(),
        photoUrl: dto.photoUrl?.trim() || marketItem?.photoUrl || null,
        unitLabel: dto.unitLabel.trim(),
        price: new Prisma.Decimal(pricing.price),
        discountPercent: decOrNull(pricing.discountPercent),
        discountPrice: decOrNull(pricing.discountPrice),
        deliveryIncluded:
          dto.deliveryIncluded !== undefined ? dto.deliveryIncluded : null,
        minOrderNote: dto.minOrderNote?.trim() || null,
        description: dto.description?.trim() || null,
        inStock: dto.inStock ?? true,
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });

    return this.getDetailForTenant(userId, supplierId);
  }

  async updateProduct(
    userId: string,
    productId: string,
    dto: UpdateSupplierProductDto,
  ) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const existing = await this.prisma.supplierProduct.findUnique({
      where: { id: productId },
    });
    if (!existing) throw new NotFoundException('Supplier product not found.');

    const nextMarketItemId =
      dto.marketItemId !== undefined ? dto.marketItemId : existing.marketItemId;
    const nextMarketUnitId =
      dto.marketUnitId !== undefined ? dto.marketUnitId : existing.marketUnitId;
    await this.resolveLinkedCatalogRefs({
      marketItemId: nextMarketItemId,
      marketUnitId: nextMarketUnitId,
    });

    const nextPrice = dto.price !== undefined ? dto.price : Number(existing.price);
    const nextDiscountPercent =
      dto.discountPercent !== undefined
        ? dto.discountPercent
        : dto.discountPrice !== undefined
          ? null
          : existing.discountPercent != null
            ? Number(existing.discountPercent)
            : null;
    const nextDiscountPrice =
      dto.discountPrice !== undefined
        ? dto.discountPrice
        : dto.discountPercent !== undefined
          ? null
          : existing.discountPrice != null
            ? Number(existing.discountPrice)
            : null;

    const pricing = computeOfferPricing({
      price: nextPrice,
      discountPercent: nextDiscountPercent,
      discountPrice: nextDiscountPrice,
    });

    await this.prisma.supplierProduct.update({
      where: { id: productId },
      data: {
        ...(dto.marketItemId !== undefined
          ? { marketItemId: dto.marketItemId || null }
          : {}),
        ...(dto.marketUnitId !== undefined
          ? { marketUnitId: dto.marketUnitId || null }
          : {}),
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.photoUrl !== undefined
          ? { photoUrl: dto.photoUrl?.trim() || null }
          : {}),
        ...(dto.unitLabel !== undefined
          ? { unitLabel: dto.unitLabel.trim() }
          : {}),
        price: new Prisma.Decimal(pricing.price),
        discountPercent: decOrNull(pricing.discountPercent),
        discountPrice: decOrNull(pricing.discountPrice),
        ...(dto.deliveryIncluded !== undefined
          ? { deliveryIncluded: dto.deliveryIncluded }
          : {}),
        ...(dto.minOrderNote !== undefined
          ? { minOrderNote: dto.minOrderNote?.trim() || null }
          : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.inStock !== undefined ? { inStock: dto.inStock } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
      },
    });

    return this.getDetailForTenant(userId, existing.supplierId);
  }

  async deleteProduct(userId: string, productId: string) {
    await this.superAdminAccess.verifySuperAdminAccess(userId);
    const existing = await this.prisma.supplierProduct.findUnique({
      where: { id: productId },
    });
    if (!existing) throw new NotFoundException('Supplier product not found.');
    await this.prisma.supplierProduct.delete({ where: { id: productId } });
    return this.getDetailForTenant(userId, existing.supplierId);
  }
}
