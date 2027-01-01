import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { InventoryController } from './inventory.controller';
import { InventoryService } from './inventory.service';
import { InventoryAccessService } from './access/inventory-access.service';
import { InventoryUnitsService } from './catalog/inventory-units.service';
import { InventoryCategoriesService } from './catalog/inventory-categories.service';
import { InventoryVendorsService } from './partners/inventory-vendors.service';
import { InventoryDriversService } from './partners/inventory-drivers.service';
import { InventoryLocationsService } from './locations/inventory-locations.service';
import { InventoryIngredientsService } from './catalog/inventory-ingredients.service';
import { InventoryMaterialsService } from './catalog/inventory-materials.service';
import { InventoryStockService } from './stock/inventory-stock.service';
import { InventoryAnalyticsService } from './analytics/inventory-analytics.service';
import { InventoryStoreSheetPdfService } from './analytics/store-sheet-pdf.service';
import { InventoryCountsService } from './counts/inventory-counts.service';
import { InventoryReceivingService } from './stock/inventory-receiving.service';
import { InventoryTransfersService } from './transfers/inventory-transfers.service';
import { InventorySupplyService } from './supply/inventory-supply.service';
import { InventoryStationService } from './station/inventory-station.service';
import { InventoryProductionService } from './production/inventory-production.service';
import { InventoryRecipesService } from './recipes/inventory-recipes.service';
import { InventoryFoodLogService } from './food-log/inventory-food-log.service';

@Module({
  imports: [IdentityModule, RealtimeModule],
  controllers: [InventoryController],
  providers: [
    InventoryService,
    InventoryAccessService,
    InventoryUnitsService,
    InventoryCategoriesService,
    InventoryVendorsService,
    InventoryDriversService,
    InventoryLocationsService,
    InventoryIngredientsService,
    InventoryMaterialsService,
    InventoryStockService,
    InventoryAnalyticsService,
    InventoryStoreSheetPdfService,
    InventoryCountsService,
    InventoryReceivingService,
    InventoryTransfersService,
    InventorySupplyService,
    InventoryStationService,
    InventoryProductionService,
    InventoryRecipesService,
    InventoryFoodLogService,
  ],
  exports: [InventoryService],
})
export class InventoryModule {}
