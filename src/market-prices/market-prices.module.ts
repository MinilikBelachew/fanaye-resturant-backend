import { Module } from '@nestjs/common';
import { CaslModule } from '../casl/casl.module';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { MarketPricesController } from './market-prices.controller';
import { MarketPricesService } from './market-prices.service';
import { MarketPricesAccessService } from './access/market-prices-access.service';
import { MarketPricesCatalogService } from './catalog/market-prices-catalog.service';
import { MarketPricesPricesService } from './prices/market-prices-prices.service';
import { MarketPricesReadsService } from './reads/market-prices-reads.service';
import { MarketPricesReportersService } from './reporters/market-prices-reporters.service';

@Module({
  imports: [PrismaModule, IdentityModule, CaslModule, RealtimeModule],
  controllers: [MarketPricesController],
  providers: [
    MarketPricesService,
    MarketPricesAccessService,
    MarketPricesReadsService,
    MarketPricesPricesService,
    MarketPricesCatalogService,
    MarketPricesReportersService,
  ],
  exports: [MarketPricesService],
})
export class MarketPricesModule {}
