import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { OPS_NOTIFY_EVENT, OpsEventType } from '../../realtime/ops-events';
import { OpsGateway } from '../../realtime/ops.gateway';
import { PublicFeedGateway } from '../../realtime/public-feed.gateway';
import { MarketPricesAccessService } from '../access/market-prices-access.service';
import {
  BulkUpdateMarketPricesDto,
  UpsertMarketPriceDto,
} from '../dto/market-prices.dto';

@Injectable()
export class MarketPricesPricesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsGateway: OpsGateway,
    private readonly publicFeedGateway: PublicFeedGateway,
    private readonly access: MarketPricesAccessService,
  ) {}

  broadcastPricesUpdated(payload?: Record<string, unknown>) {
    try {
      this.opsGateway.server?.emit(OPS_NOTIFY_EVENT, {
        type: OpsEventType.MARKET_PRICES_UPDATED,
        severity: 'INFO',
        title: 'Market prices updated',
        payload: payload ?? {},
        createdAt: new Date().toISOString(),
      });
    } catch {
      // Best-effort real-time broadcast
    }
    this.publicFeedGateway.broadcast(
      OpsEventType.MARKET_PRICES_UPDATED,
      payload,
    );
  }

  async upsertPrice(userId: string, dto: UpsertMarketPriceDto) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canUpdatePrices) {
      throw new ForbiddenException(
        'Your role does not have permission to update market prices.',
      );
    }

    const [item, marketplace] = await Promise.all([
      this.prisma.marketItem.findUnique({ where: { id: dto.itemId } }),
      this.prisma.marketplace.findUnique({ where: { id: dto.marketplaceId } }),
    ]);

    if (!item) throw new NotFoundException('Market item not found.');
    if (!marketplace) throw new NotFoundException('Marketplace not found.');

    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.marketItemPrice.findUnique({
        where: {
          itemId_marketplaceId: {
            itemId: dto.itemId,
            marketplaceId: dto.marketplaceId,
          },
        },
      });

      const previousPrice = existing ? existing.price : null;
      const saved = await tx.marketItemPrice.upsert({
        where: {
          itemId_marketplaceId: {
            itemId: dto.itemId,
            marketplaceId: dto.marketplaceId,
          },
        },
        update: {
          price: dto.price,
          previousPrice,
          updatedById: actor.ctx.userId,
          updatedByName: actor.ctx.displayName,
        },
        create: {
          itemId: dto.itemId,
          marketplaceId: dto.marketplaceId,
          price: dto.price,
          previousPrice: null,
          updatedById: actor.ctx.userId,
          updatedByName: actor.ctx.displayName,
        },
      });

      await tx.marketPriceHistory.create({
        data: {
          itemId: dto.itemId,
          marketplaceId: dto.marketplaceId,
          price: dto.price,
          recordedById: actor.ctx.userId,
          recordedByName: actor.ctx.displayName,
        },
      });

      await tx.marketItem.update({
        where: { id: dto.itemId },
        data: { updatedAt: new Date() },
      });

      return saved;
    });

    this.broadcastPricesUpdated({
      itemId: dto.itemId,
      marketplaceId: dto.marketplaceId,
    });

    return {
      id: updated.id,
      itemId: updated.itemId,
      marketplaceId: updated.marketplaceId,
      price: Number(updated.price),
      previousPrice:
        updated.previousPrice !== null ? Number(updated.previousPrice) : null,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  async bulkUpsertPrices(userId: string, dto: BulkUpdateMarketPricesDto) {
    const actor = await this.access.getPlatformActor(userId);
    if (!actor.canUpdatePrices) {
      throw new ForbiddenException(
        'Your role does not have permission to update market prices.',
      );
    }
    if (!dto.entries.length) {
      throw new BadRequestException('At least one price entry is required.');
    }

    const results: Array<{
      id: string;
      itemId: string;
      marketplaceId: string;
      price: number;
      previousPrice: number | null;
      updatedAt: string;
    }> = [];
    for (const entry of dto.entries) {
      results.push(await this.upsertPrice(userId, entry));
    }
    return { updatedCount: results.length, entries: results };
  }
}
