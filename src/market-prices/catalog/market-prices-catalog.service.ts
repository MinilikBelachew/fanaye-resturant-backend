import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { MarketPricesAccessService } from '../access/market-prices-access.service';
import {
  CreateMarketCategoryDto,
  CreateMarketItemDto,
  CreateMarketUnitDto,
  CreateMarketplaceDto,
  UpdateMarketCategoryDto,
  UpdateMarketItemDto,
  UpdateMarketUnitDto,
  UpdateMarketplaceDto,
} from '../dto/market-prices.dto';
import { MarketPricesPricesService } from '../prices/market-prices-prices.service';
import { slugify } from '../shared/market-prices.helpers';

@Injectable()
export class MarketPricesCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: MarketPricesAccessService,
    private readonly prices: MarketPricesPricesService,
  ) {}

  async createItem(userId: string, dto: CreateMarketItemDto) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canManageItems) {
      throw new ForbiddenException(
        'Your role does not have permission to create market items.',
      );
    }

    const baseSlug = slugify(dto.name);
    const existingSlug = await this.prisma.marketItem.findUnique({
      where: { slug: baseSlug },
    });
    const slug = existingSlug
      ? `${baseSlug}-${Date.now().toString(36).slice(-4)}`
      : baseSlug;

    const created = await this.prisma.marketItem.create({
      data: {
        name: dto.name.trim(),
        slug,
        categoryId: dto.categoryId,
        unitId: dto.unitId,
        photoUrl: dto.photoUrl?.trim() || null,
        description: dto.description?.trim() || null,
        isFeaturedOnLanding: dto.isFeaturedOnLanding ?? true,
        isActive: true,
      },
    });

    this.prices.broadcastPricesUpdated({ itemId: created.id });
    return created;
  }

  async updateItem(userId: string, id: string, dto: UpdateMarketItemDto) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canManageItems) {
      throw new ForbiddenException(
        'Your role does not have permission to edit market items.',
      );
    }

    const existing = await this.prisma.marketItem.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Market item not found.');

    const updated = await this.prisma.marketItem.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.categoryId !== undefined ? { categoryId: dto.categoryId } : {}),
        ...(dto.unitId !== undefined ? { unitId: dto.unitId } : {}),
        ...(dto.photoUrl !== undefined
          ? { photoUrl: dto.photoUrl?.trim() || null }
          : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.isFeaturedOnLanding !== undefined
          ? { isFeaturedOnLanding: dto.isFeaturedOnLanding }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });

    this.prices.broadcastPricesUpdated({ itemId: updated.id });
    return updated;
  }

  async createCategory(userId: string, dto: CreateMarketCategoryDto) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canManageLocations) {
      throw new ForbiddenException(
        'Your role does not have permission to manage categories.',
      );
    }
    const baseSlug = slugify(dto.name);
    const existing = await this.prisma.marketCategory.findUnique({
      where: { slug: baseSlug },
    });
    const slug = existing
      ? `${baseSlug}-${Date.now().toString(36).slice(-4)}`
      : baseSlug;

    return this.prisma.marketCategory.create({
      data: {
        name: dto.name.trim(),
        slug,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
  }

  async updateCategory(
    userId: string,
    id: string,
    dto: UpdateMarketCategoryDto,
  ) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canManageLocations) {
      throw new ForbiddenException(
        'Your role does not have permission to manage categories.',
      );
    }
    return this.prisma.marketCategory.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  async createUnit(userId: string, dto: CreateMarketUnitDto) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canManageLocations) {
      throw new ForbiddenException(
        'Your role does not have permission to manage units.',
      );
    }
    return this.prisma.marketUnit.create({
      data: {
        code: dto.code.trim(),
        label: dto.label.trim(),
        sortOrder: dto.sortOrder ?? 0,
      },
    });
  }

  async updateUnit(userId: string, id: string, dto: UpdateMarketUnitDto) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canManageLocations) {
      throw new ForbiddenException(
        'Your role does not have permission to manage units.',
      );
    }
    return this.prisma.marketUnit.update({
      where: { id },
      data: {
        ...(dto.code !== undefined ? { code: dto.code.trim() } : {}),
        ...(dto.label !== undefined ? { label: dto.label.trim() } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  async createMarketplace(userId: string, dto: CreateMarketplaceDto) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canManageLocations) {
      throw new ForbiddenException(
        'Your role does not have permission to manage marketplaces.',
      );
    }
    const baseSlug = slugify(dto.name);
    const existing = await this.prisma.marketplace.findUnique({
      where: { slug: baseSlug },
    });
    const slug = existing
      ? `${baseSlug}-${Date.now().toString(36).slice(-4)}`
      : baseSlug;

    return this.prisma.marketplace.create({
      data: {
        name: dto.name.trim(),
        slug,
        city: dto.city?.trim() || null,
        area: dto.area?.trim() || null,
      },
    });
  }

  async updateMarketplace(
    userId: string,
    id: string,
    dto: UpdateMarketplaceDto,
  ) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canManageLocations) {
      throw new ForbiddenException(
        'Your role does not have permission to manage marketplaces.',
      );
    }
    return this.prisma.marketplace.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.city !== undefined ? { city: dto.city?.trim() || null } : {}),
        ...(dto.area !== undefined ? { area: dto.area?.trim() || null } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }
}
