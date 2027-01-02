import { InventoryAccessService } from './access/inventory-access.service';
import { InventoryAnalyticsService } from './analytics/inventory-analytics.service';
import { InventoryStoreSheetPdfService } from './analytics/store-sheet-pdf.service';
import { InventoryCategoriesService } from './catalog/inventory-categories.service';
import { InventoryIngredientsService } from './catalog/inventory-ingredients.service';
import { InventoryMaterialsService } from './catalog/inventory-materials.service';
import { InventoryUnitsService } from './catalog/inventory-units.service';
import { InventoryCountsService } from './counts/inventory-counts.service';
import { InventoryLocationsService } from './locations/inventory-locations.service';
import { InventoryDriversService } from './partners/inventory-drivers.service';
import { InventoryVendorsService } from './partners/inventory-vendors.service';
import { InventoryProductionService } from './production/inventory-production.service';
import { InventoryRecipesService } from './recipes/inventory-recipes.service';
import { InventoryFoodLogService } from './food-log/inventory-food-log.service';
import { InventoryStationService } from './station/inventory-station.service';
import { InventoryReceivingService } from './stock/inventory-receiving.service';
import { InventoryStockService } from './stock/inventory-stock.service';
import { InventorySupplyService } from './supply/inventory-supply.service';
import { InventoryTransfersService } from './transfers/inventory-transfers.service';
import { InventoryService } from './inventory.service';

export function createInventoryServiceForTests(
  prisma: unknown,
  identity: unknown,
  casl: unknown,
  opsNotify: unknown,
) {
  const access = new InventoryAccessService(
    prisma as never,
    identity as never,
    casl as never,
  );
  const locations = new InventoryLocationsService(
    prisma as never,
    access,
  );
  const ingredients = new InventoryIngredientsService(
    prisma as never,
    access,
    casl as never,
    locations,
  );
  const stock = new InventoryStockService(
    prisma as never,
    locations,
    access,
  );
  const transfers = new InventoryTransfersService(
    prisma as never,
    identity as never,
    access,
    locations,
    stock,
    opsNotify as never,
  );
  const supply = new InventorySupplyService(
    prisma as never,
    access,
    locations,
    transfers,
    opsNotify as never,
  );
  const analytics = new InventoryAnalyticsService(
    prisma as never,
    access,
    locations,
    supply,
  );
  return new InventoryService(
    prisma as never,
    identity as never,
    casl as never,
    opsNotify as never,
    access,
    new InventoryUnitsService(prisma as never, identity as never, access),
    new InventoryCategoriesService(prisma as never, access),
    new InventoryVendorsService(prisma as never, access),
    new InventoryDriversService(prisma as never, access),
    locations,
    ingredients,
    new InventoryMaterialsService(
      prisma as never,
      access,
      locations,
      opsNotify as never,
    ),
    stock,
    analytics,
    new InventoryStoreSheetPdfService(analytics),
    new InventoryCountsService(
      prisma as never,
      access,
      locations,
      ingredients,
      stock,
    ),
    new InventoryReceivingService(
      prisma as never,
      access,
      locations,
      ingredients,
      stock,
      opsNotify as never,
    ),
    transfers,
    supply,
    new InventoryStationService(
      prisma as never,
      identity as never,
      access,
      locations,
      stock,
      transfers,
      supply,
      opsNotify as never,
    ),
    new InventoryProductionService(
      prisma as never,
      access,
      locations,
      stock,
    ),
    new InventoryRecipesService(prisma as never, locations, stock),
    new InventoryFoodLogService(
      prisma as never,
      access,
      new InventoryRecipesService(prisma as never, locations, stock),
    ),
  );
}
