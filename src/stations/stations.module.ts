import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { DailyCloseModule } from '../daily-close/daily-close.module';
import { IdentityModule } from '../identity/identity.module';
import { InventoryModule } from '../inventory/inventory.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { OrderSlaQueueModule } from '../orders/queues/order-sla-queue.module';
import { OrderItemsController } from './order-items.controller';
import { StaleTicketSweeperService } from './stale-ticket-sweeper.service';
import { StationsController } from './stations.controller';
import { StationsService } from './stations.service';
import { StationsAccessService } from './access/stations-access.service';
import { StationsCatalogService } from './catalog/stations-catalog.service';
import { StationsReadsService } from './reads/stations-reads.service';
import { StationsSettingsService } from './settings/stations-settings.service';
import { StationsMenuService } from './menu/stations-menu.service';
import { StationsTicketsService } from './tickets/stations-tickets.service';
import { StationsDirectService } from './direct/stations-direct.service';

@Module({
  imports: [
    IdentityModule,
    RealtimeModule,
    OrderSlaQueueModule,
    DailyCloseModule,
    InventoryModule,
    BillingModule,
  ],
  controllers: [StationsController, OrderItemsController],
  providers: [
    StationsService,
    StaleTicketSweeperService,
    StationsAccessService,
    StationsCatalogService,
    StationsReadsService,
    StationsSettingsService,
    StationsMenuService,
    StationsTicketsService,
    StationsDirectService,
  ],
  exports: [StationsService],
})
export class StationsModule {}
