import type { Response } from 'express';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import {
  AcceptTransferDto,
  BranchAnalyticsQueryDto,
  CreateCategoryDto,
  CreateCustomUnitDto,
  CreateFoodLogDto,
  CreateDriverDto,
  CreateIngredientDto,
  CreateMainLocationDto,
  CreateMaterialDto,
  CreateProductionBatchDto,
  CreatePurchaseHandoverDto,
  CreatePushDropDto,
  CreateStationSupplyRequestDto,
  CreateSupplyRequestDto,
  CreateSupplyRequestV2Dto,
  CreateTransferDto,
  CreateUnitConversionDto,
  DecideSupplyRequestDto,
  DispatchTransferDto,
  InventoryListQueryDto,
  MaterialListQueryDto,
  PostYieldTestDto,
  ReceiveStockBatchDto,
  ReceiveStockDto,
  ResetStockDto,
  RejectPurchaseHandoverDto,
  RejectStationTransferDto,
  RejectTransferDto,
  SendStationRequestDto,
  SendStationTransferDto,
  StartCountDto,
  StoreSheetPdfQueryDto,
  StoreSheetQueryDto,
  UpdateCategoryDto,
  UpdateCountLinesDto,
  UpdateCustomUnitDto,
  UpdateDriverDto,
  UpdateIngredientDto,
  UpdateLocationDto,
  UpdateMaterialDto,
  UpdateUnitConversionDto,
  UpdateVendorDto,
  UpdateYieldTestDto,
  CreateVendorDto,
  UpsertMaterialBalanceDto,
  WasteStockDto,
} from './dto/inventory.dto';
import { InventoryAccessService } from './access/inventory-access.service';
import { InventoryUnitsService } from './catalog/inventory-units.service';
import { InventoryCategoriesService } from './catalog/inventory-categories.service';
import { InventoryIngredientsService } from './catalog/inventory-ingredients.service';
import { InventoryMaterialsService } from './catalog/inventory-materials.service';
import { InventoryLocationsService } from './locations/inventory-locations.service';
import { InventoryVendorsService } from './partners/inventory-vendors.service';
import { InventoryDriversService } from './partners/inventory-drivers.service';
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

@Injectable()
export class InventoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly opsNotify: OpsNotifyService,
    private readonly access: InventoryAccessService,
    private readonly units: InventoryUnitsService,
    private readonly categories: InventoryCategoriesService,
    private readonly vendors: InventoryVendorsService,
    private readonly drivers: InventoryDriversService,
    private readonly locations: InventoryLocationsService,
    private readonly ingredients: InventoryIngredientsService,
    private readonly materials: InventoryMaterialsService,
    private readonly stock: InventoryStockService,
    private readonly analytics: InventoryAnalyticsService,
    private readonly storeSheetPdf: InventoryStoreSheetPdfService,
    private readonly counts: InventoryCountsService,
    private readonly receiving: InventoryReceivingService,
    private readonly transfers: InventoryTransfersService,
    private readonly supply: InventorySupplyService,
    private readonly station: InventoryStationService,
    private readonly production: InventoryProductionService,
    private readonly recipes: InventoryRecipesService,
    private readonly foodLog: InventoryFoodLogService,
  ) {}

  async listUnits(userId: string) {
    return this.units.listUnits(userId);
  }

  async listCompatibleUnits(userId: string, baseUnit: string) {
    return this.units.listCompatibleUnits(userId, baseUnit);
  }

  async createCustomUnit(userId: string, dto: CreateCustomUnitDto) {
    return this.units.createCustomUnit(userId, dto);
  }

  async updateCustomUnit(userId: string, id: string, dto: UpdateCustomUnitDto) {
    return this.units.updateCustomUnit(userId, id, dto);
  }

  async deleteCustomUnit(userId: string, id: string) {
    return this.units.deleteCustomUnit(userId, id);
  }

  async listUnitConversions(userId: string) {
    return this.units.listUnitConversions(userId);
  }

  async createUnitConversion(userId: string, dto: CreateUnitConversionDto) {
    return this.units.createUnitConversion(userId, dto);
  }

  async updateUnitConversion(
    userId: string,
    id: string,
    dto: UpdateUnitConversionDto,
  ) {
    return this.units.updateUnitConversion(userId, id, dto);
  }

  async deleteUnitConversion(userId: string, id: string) {
    return this.units.deleteUnitConversion(userId, id);
  }

  async listCategories(userId: string) {
    return this.categories.listCategories(userId);
  }

  async createCategory(userId: string, dto: CreateCategoryDto) {
    return this.categories.createCategory(userId, dto);
  }

  async updateCategory(userId: string, id: string, dto: UpdateCategoryDto) {
    return this.categories.updateCategory(userId, id, dto);
  }

  async deleteCategory(userId: string, id: string) {
    return this.categories.deleteCategory(userId, id);
  }

  /** Default BRANCH_STORE for a branch; creates one if missing. */
  async ensureDefaultLocation(
    tenantId: string,
    branchId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    return this.locations.ensureDefaultLocation(tenantId, branchId, db);
  }

  /** Active MAIN_WAREHOUSE for the tenant, if any. */
  async findMainWarehouse(
    tenantId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    return this.access.findMainWarehouse(tenantId, db);
  }

  async getNetworkStatus(userId: string) {
    return this.locations.getNetworkStatus(userId);
  }

  async listLocations(userId: string) {
    return this.locations.listLocations(userId);
  }

  async createMainWarehouse(userId: string, dto: CreateMainLocationDto) {
    return this.locations.createMainWarehouse(userId, dto);
  }

  async disableMainWarehouse(userId: string) {
    return this.locations.disableMainWarehouse(userId);
  }

  async updateLocation(
    userId: string,
    locationId: string,
    dto: UpdateLocationDto,
  ) {
    return this.locations.updateLocation(userId, locationId, dto);
  }

  async listIngredients(userId: string, query: InventoryListQueryDto) {
    return this.ingredients.listIngredients(userId, query);
  }

  async createIngredient(userId: string, dto: CreateIngredientDto) {
    return this.ingredients.createIngredient(userId, dto);
  }

  async updateIngredient(userId: string, id: string, dto: UpdateIngredientDto) {
    return this.ingredients.updateIngredient(userId, id, dto);
  }

  async deleteIngredient(userId: string, id: string) {
    return this.ingredients.deleteIngredient(userId, id);
  }

  async listBalances(userId: string, query: InventoryListQueryDto) {
    return this.ingredients.listBalances(userId, query);
  }

  async listDrivers(userId: string, query: InventoryListQueryDto) {
    return this.drivers.listDrivers(userId, query);
  }

  async createDriver(userId: string, dto: CreateDriverDto) {
    return this.drivers.createDriver(userId, dto);
  }

  async updateDriver(userId: string, driverId: string, dto: UpdateDriverDto) {
    return this.drivers.updateDriver(userId, driverId, dto);
  }

  async deleteDriver(userId: string, driverId: string) {
    return this.drivers.deleteDriver(userId, driverId);
  }

  async listVendors(userId: string, query: InventoryListQueryDto) {
    return this.vendors.listVendors(userId, query);
  }

  async createVendor(userId: string, dto: CreateVendorDto) {
    return this.vendors.createVendor(userId, dto);
  }

  async updateVendor(userId: string, vendorId: string, dto: UpdateVendorDto) {
    return this.vendors.updateVendor(userId, vendorId, dto);
  }

  async deleteVendor(userId: string, vendorId: string) {
    return this.vendors.deleteVendor(userId, vendorId);
  }

  async listMaterials(userId: string, query: MaterialListQueryDto = {}) {
    return this.materials.listMaterials(userId, query);
  }

  async createMaterial(userId: string, dto: CreateMaterialDto) {
    return this.materials.createMaterial(userId, dto);
  }

  async updateMaterial(userId: string, id: string, dto: UpdateMaterialDto) {
    return this.materials.updateMaterial(userId, id, dto);
  }

  async deleteMaterial(userId: string, id: string) {
    return this.materials.deleteMaterial(userId, id);
  }

  async upsertMaterialBalance(userId: string, dto: UpsertMaterialBalanceDto) {
    return this.materials.upsertMaterialBalance(userId, dto);
  }

  async resetStock(userId: string, dto: ResetStockDto) {
    return this.stock.resetTenantStock(userId, dto);
  }

  async receive(userId: string, dto: ReceiveStockDto) {
    return this.receiving.receive(userId, dto);
  }

  async receiveBatch(userId: string, dto: ReceiveStockBatchDto) {
    return this.receiving.receiveBatch(userId, dto);
  }

  async listPurchaseHandovers(userId: string, query: InventoryListQueryDto) {
    return this.receiving.listPurchaseHandovers(userId, query);
  }

  async createPurchaseHandover(
    userId: string,
    dto: CreatePurchaseHandoverDto,
  ) {
    return this.receiving.createPurchaseHandover(userId, dto);
  }

  async acceptPurchaseHandover(userId: string, handoverId: string) {
    return this.receiving.acceptPurchaseHandover(userId, handoverId);
  }

  async rejectPurchaseHandover(
    userId: string,
    handoverId: string,
    dto: RejectPurchaseHandoverDto,
  ) {
    return this.receiving.rejectPurchaseHandover(userId, handoverId, dto);
  }

  async cancelPurchaseHandover(userId: string, handoverId: string) {
    return this.receiving.cancelPurchaseHandover(userId, handoverId);
  }

  async waste(userId: string, dto: WasteStockDto) {
    return this.receiving.waste(userId, dto);
  }

  async listFoodLogMenu(userId: string) {
    return this.foodLog.listMenu(userId);
  }

  async listFoodLogWorkers(userId: string) {
    return this.foodLog.listWorkers(userId);
  }

  async listFoodLogs(userId: string, query: InventoryListQueryDto) {
    return this.foodLog.listLogs(userId, query);
  }

  async createFoodLog(userId: string, dto: CreateFoodLogDto) {
    return this.foodLog.create(userId, dto);
  }

  async listYieldTests(userId: string, query: InventoryListQueryDto) {
    return this.receiving.listYieldTests(userId, query);
  }

  async postYieldTest(userId: string, dto: PostYieldTestDto) {
    return this.receiving.postYieldTest(userId, dto);
  }

  async updateYieldTest(userId: string, id: string, dto: UpdateYieldTestDto) {
    return this.receiving.updateYieldTest(userId, id, dto);
  }

  async deleteYieldTest(userId: string, id: string) {
    return this.receiving.deleteYieldTest(userId, id);
  }

  async listLedger(userId: string, query: InventoryListQueryDto) {
    return this.analytics.listLedger(userId, query);
  }

  async getMovementSeries(userId: string, query: InventoryListQueryDto) {
    return this.analytics.getMovementSeries(userId, query);
  }

  async getBranchAnalytics(userId: string, query: BranchAnalyticsQueryDto) {
    return this.analytics.getBranchAnalytics(userId, query);
  }

  async getCentralAnalytics(userId: string, query: BranchAnalyticsQueryDto) {
    return this.analytics.getCentralAnalytics(userId, query);
  }

  async getStoreSheet(userId: string, query: StoreSheetQueryDto) {
    return this.analytics.getStoreSheet(userId, query);
  }

  async streamStoreSheetPdf(
    userId: string,
    query: StoreSheetPdfQueryDto,
    res: Response,
  ) {
    return this.storeSheetPdf.streamStoreSheetPdf(userId, query, res);
  }

  async getLedgerEntry(userId: string, id: string) {
    return this.analytics.getLedgerEntry(userId, id);
  }

  async listCounts(userId: string, query: InventoryListQueryDto) {
    return this.counts.listCounts(userId, query);
  }

  async startCount(userId: string, dto: StartCountDto) {
    return this.counts.startCount(userId, dto);
  }

  async getCount(userId: string, sessionId: string) {
    return this.counts.getCount(userId, sessionId);
  }

  async updateCountLines(
    userId: string,
    sessionId: string,
    dto: UpdateCountLinesDto,
  ) {
    return this.counts.updateCountLines(userId, sessionId, dto);
  }

  async postCount(userId: string, sessionId: string) {
    return this.counts.postCount(userId, sessionId);
  }

  async deleteCount(userId: string, sessionId: string) {
    return this.counts.deleteCount(userId, sessionId);
  }

  async depleteForOrderItem(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
      menuItemId: string | null;
      quantity: number;
    },
    membershipId?: string | null,
  ): Promise<void> {
    return this.recipes.depleteForOrderItem(tx, orderItem, membershipId);
  }

  async reverseForOrderItem(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
    },
    membershipId?: string | null,
    note?: string,
  ): Promise<void> {
    return this.recipes.reverseForOrderItem(tx, orderItem, membershipId, note);
  }

  async reverseQuantityForOrderItem(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
    },
    opts: {
      previousQty: number;
      reduceQty: number;
      note?: string;
    },
    membershipId?: string | null,
  ) {
    return this.recipes.reverseQuantityForOrderItem(
      tx,
      orderItem,
      opts,
      membershipId,
    );
  }

  async recordWasteForOrderItemAdjustment(
    tx: Prisma.TransactionClient,
    orderItem: {
      id: string;
      tenantId: string;
      branchId: string;
    },
    wasteOrderItemId: string,
    opts: {
      previousQty: number;
      wasteQty: number;
      note?: string;
    },
    membershipId?: string | null,
  ): Promise<void> {
    return this.recipes.recordWasteForOrderItemAdjustment(
      tx,
      orderItem,
      wasteOrderItemId,
      opts,
      membershipId,
    );
  }

  async replaceRecipeLines(
    tx: Prisma.TransactionClient,
    tenantId: string,
    menuItemId: string,
    lines: {
      ingredientId: string;
      quantityPerServing: number;
      unit?: string;
    }[],
  ): Promise<void> {
    return this.recipes.replaceRecipeLines(tx, tenantId, menuItemId, lines);
  }

  async listTransfers(userId: string, query: InventoryListQueryDto) {
    return this.transfers.listTransfers(userId, query);
  }

  async createAndSendTransfer(
    userId: string,
    dto: CreateTransferDto & { _driverId?: string; _pushDropId?: string },
    notify = true,
  ) {
    return this.transfers.createAndSendTransfer(userId, dto, notify);
  }

  async acceptTransfer(
    userId: string,
    transferId: string,
    dto: AcceptTransferDto,
  ) {
    return this.transfers.acceptTransfer(userId, transferId, dto);
  }

  async rejectTransfer(
    userId: string,
    transferId: string,
    dto: RejectTransferDto,
  ) {
    return this.transfers.rejectTransfer(userId, transferId, dto);
  }

  async dispatchTransfer(
    userId: string,
    transferId: string,
    dto: DispatchTransferDto,
  ) {
    return this.transfers.dispatchTransfer(userId, transferId, dto);
  }

  async getMyDriverTransfers(userId: string) {
    return this.transfers.getMyDriverTransfers(userId);
  }

  async startDriverTrip(userId: string, transferId: string) {
    return this.transfers.startDriverTrip(userId, transferId);
  }

  async markDriverArrived(userId: string, transferId: string) {
    return this.transfers.markDriverArrived(userId, transferId);
  }

  async listSupplyRequests(userId: string, query: InventoryListQueryDto) {
    return this.supply.listSupplyRequests(userId, query);
  }

  async createSupplyRequest(userId: string, dto: CreateSupplyRequestDto) {
    return this.supply.createSupplyRequest(userId, dto);
  }

  async approveSupplyRequest(
    userId: string,
    requestId: string,
    dto: DecideSupplyRequestDto,
  ) {
    return this.supply.approveSupplyRequest(userId, requestId, dto);
  }

  async rejectSupplyRequest(
    userId: string,
    requestId: string,
    dto: DecideSupplyRequestDto,
  ) {
    return this.supply.rejectSupplyRequest(userId, requestId, dto);
  }

  async startPreparingSupplyRequest(userId: string, requestId: string) {
    return this.supply.startPreparingSupplyRequest(userId, requestId);
  }

  async dispatchSupplyRequest(
    userId: string,
    requestId: string,
    dto: DecideSupplyRequestDto,
  ) {
    return this.supply.dispatchSupplyRequest(userId, requestId, dto);
  }

  async listPushDrops(userId: string, query: InventoryListQueryDto) {
    return this.supply.listPushDrops(userId, query);
  }

  async createPushDrop(userId: string, dto: CreatePushDropDto) {
    return this.supply.createPushDrop(userId, dto);
  }

  async createSupplyRequestV2(userId: string, dto: CreateSupplyRequestV2Dto) {
    return this.supply.createSupplyRequestV2(userId, dto);
  }

  async listProductionBatches(userId: string, query: InventoryListQueryDto) {
    return this.production.listProductionBatches(userId, query);
  }

  async postProductionBatch(userId: string, dto: CreateProductionBatchDto) {
    return this.production.postProductionBatch(userId, dto);
  }

  async getMyStationStock(userId: string, requestedStationId?: string) {
    return this.station.getMyStationStock(userId, requestedStationId);
  }

  async createStationRequest(
    userId: string,
    dto: CreateStationSupplyRequestDto,
  ) {
    return this.station.createStationRequest(userId, dto);
  }

  async getStoreStationQueue(userId: string, locationId?: string) {
    return this.station.getStoreStationQueue(userId, locationId);
  }

  async sendStationRequest(
    userId: string,
    requestId: string,
    dto: SendStationRequestDto,
  ) {
    return this.station.sendStationRequest(userId, requestId, dto);
  }

  async rejectStationRequest(
    userId: string,
    requestId: string,
    dto: RejectStationTransferDto,
  ) {
    return this.station.rejectStationRequest(userId, requestId, dto);
  }

  async sendToStationStore(userId: string, dto: SendStationTransferDto) {
    return this.station.sendToStationStore(userId, dto);
  }

  async acceptStationTransfer(userId: string, transferId: string) {
    return this.station.acceptStationTransfer(userId, transferId);
  }

  async rejectStationTransfer(
    userId: string,
    transferId: string,
    dto: RejectStationTransferDto,
  ) {
    return this.station.rejectStationTransfer(userId, transferId, dto);
  }
}
