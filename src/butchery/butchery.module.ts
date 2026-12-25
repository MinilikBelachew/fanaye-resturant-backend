import { InventoryModule } from '../inventory/inventory.module';
import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { ButcheryController } from './butchery.controller';
import { ButcheryService } from './butchery.service';
import { ButcheryAccessService } from './access/butchery-access.service';
import { ButcheryCashService } from './cash/butchery-cash.service';
import { ButcheryReadsService } from './reads/butchery-reads.service';
import { ButcherySalesService } from './sales/butchery-sales.service';
import { ButcherySettingsService } from './settings/butchery-settings.service';
import { ButcheryTicketsService } from './tickets/butchery-tickets.service';

@Module({
  imports: [InventoryModule, IdentityModule, RealtimeModule],
  controllers: [ButcheryController],
  providers: [
    ButcheryService,
    ButcheryAccessService,
    ButcheryReadsService,
    ButcherySettingsService,
    ButcherySalesService,
    ButcheryTicketsService,
    ButcheryCashService,
  ],
  exports: [ButcheryService],
})
export class ButcheryModule {}
