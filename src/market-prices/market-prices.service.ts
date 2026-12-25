import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { OpsGateway } from '../realtime/ops.gateway';
import { PublicFeedGateway } from '../realtime/public-feed.gateway';
import { MarketPricesAccessService } from './access/market-prices-access.service';
import { MarketPricesCatalogService } from './catalog/market-prices-catalog.service';
import {
  BulkUpdateMarketPricesDto,
  CreateMarketCategoryDto,
  CreateMarketItemDto,
  CreateMarketReporterDto,
  CreateMarketUnitDto,
  CreateMarketplaceDto,
  ListMarketItemsQueryDto,
  UpdateMarketCategoryDto,
  UpdateMarketItemDto,
  UpdateMarketReporterStatusDto,
  UpdateMarketUnitDto,
  UpdateMarketplaceDto,
  UpdatePlatformRolePermissionsDto,
  UpsertMarketPriceDto,
} from './dto/market-prices.dto';
import { MarketPricesPricesService } from './prices/market-prices-prices.service';
import { MarketPricesReadsService } from './reads/market-prices-reads.service';
import { MarketPricesReportersService } from './reporters/market-prices-reporters.service';

export { MARKET_REPORTER_PERMISSIONS_CATALOG } from './shared/market-prices.constants';

@Injectable()
export class MarketPricesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identityContext: IdentityContextService,
    private readonly caslService: CaslService,
    private readonly opsGateway: OpsGateway,
    private readonly publicFeedGateway: PublicFeedGateway,
    private readonly access: MarketPricesAccessService,
    private readonly reads: MarketPricesReadsService,
    private readonly prices: MarketPricesPricesService,
    private readonly catalog: MarketPricesCatalogService,
    private readonly reporters: MarketPricesReportersService,
  ) {}

  async getMyPlatformPermissions(userId: string) {
    return this.access.getMyPlatformPermissions(userId);
  }

  async assertTenantCanRead(userId: string) {
    return this.access.assertTenantCanRead(userId);
  }

  async listMetadata(includeInactive = false) {
    return this.reads.listMetadata(includeInactive);
  }

  async listItems(query: ListMarketItemsQueryDto, allowInactive = false) {
    return this.reads.listItems(query, allowInactive);
  }

  async getItemDetail(idOrSlug: string) {
    return this.reads.getItemDetail(idOrSlug);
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
    return this.reads.listPriceHistory(query);
  }

  async upsertPrice(userId: string, dto: UpsertMarketPriceDto) {
    return this.prices.upsertPrice(userId, dto);
  }

  async bulkUpsertPrices(userId: string, dto: BulkUpdateMarketPricesDto) {
    return this.prices.bulkUpsertPrices(userId, dto);
  }

  async createItem(userId: string, dto: CreateMarketItemDto) {
    return this.catalog.createItem(userId, dto);
  }

  async updateItem(userId: string, id: string, dto: UpdateMarketItemDto) {
    return this.catalog.updateItem(userId, id, dto);
  }

  async createCategory(userId: string, dto: CreateMarketCategoryDto) {
    return this.catalog.createCategory(userId, dto);
  }

  async updateCategory(
    userId: string,
    id: string,
    dto: UpdateMarketCategoryDto,
  ) {
    return this.catalog.updateCategory(userId, id, dto);
  }

  async createUnit(userId: string, dto: CreateMarketUnitDto) {
    return this.catalog.createUnit(userId, dto);
  }

  async updateUnit(userId: string, id: string, dto: UpdateMarketUnitDto) {
    return this.catalog.updateUnit(userId, id, dto);
  }

  async createMarketplace(userId: string, dto: CreateMarketplaceDto) {
    return this.catalog.createMarketplace(userId, dto);
  }

  async updateMarketplace(
    userId: string,
    id: string,
    dto: UpdateMarketplaceDto,
  ) {
    return this.catalog.updateMarketplace(userId, id, dto);
  }

  async listReporters(userId: string) {
    return this.reporters.listReporters(userId);
  }

  async createReporter(userId: string, dto: CreateMarketReporterDto) {
    return this.reporters.createReporter(userId, dto);
  }

  async updateReporterStatus(
    userId: string,
    roleId: string,
    dto: UpdateMarketReporterStatusDto,
  ) {
    return this.reporters.updateReporterStatus(userId, roleId, dto);
  }

  async getPlatformRolePermissions(userId: string, roleCode: string) {
    return this.reporters.getPlatformRolePermissions(userId, roleCode);
  }

  async updatePlatformRolePermissions(
    userId: string,
    roleCode: string,
    dto: UpdatePlatformRolePermissionsDto,
  ) {
    return this.reporters.updatePlatformRolePermissions(userId, roleCode, dto);
  }
}
