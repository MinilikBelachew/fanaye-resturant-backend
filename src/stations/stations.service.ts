import { Injectable } from '@nestjs/common';
import { BillingService } from '../billing/billing.service';
import { CaslService } from '../casl/casl.service';
import { type RoleAccessGrants } from '../common/role-access-grants';
import { DailyCloseService } from '../daily-close/daily-close.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { InventoryService } from '../inventory/inventory.service';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import { OrderSlaQueueService } from '../orders/queues/order-sla.queue';
import { ExpectedVersionDto } from './dto/expected-version.dto';
import { ReportCannotPrepareDto } from './dto/report-cannot-prepare.dto';
import {
  StationQueueItemDto,
  StationQueueResponseDto,
} from './dto/station-queue-response.dto';
import { CreateStationDto } from './dto/create-station.dto';
import { UpdateStationDto } from './dto/update-station.dto';
import { StationManagementResponseDto } from './dto/station-response.dto';
import {
  SetStationItemLimitDto,
  StationMenuItemDto,
  StationMenuResponseDto,
} from './dto/station-menu.dto';
import {
  StationDetailResponseDto,
  StationHistoryResponseDto,
} from './dto/station-detail.dto';
import { CreateStationDirectOrderDto } from './dto/station-direct-order.dto';
import { StationsAccessService } from './access/stations-access.service';
import { StationsCatalogService } from './catalog/stations-catalog.service';
import { StationsDirectService } from './direct/stations-direct.service';
import { StationsMenuService } from './menu/stations-menu.service';
import { StationsReadsService } from './reads/stations-reads.service';
import { StationsSettingsService } from './settings/stations-settings.service';
import { StationsTicketsService } from './tickets/stations-tickets.service';

@Injectable()
export class StationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly orderSlaQueue: OrderSlaQueueService,
    private readonly casl: CaslService,
    private readonly dailyClose: DailyCloseService,
    private readonly inventory: InventoryService,
    private readonly billing: BillingService,
    private readonly access: StationsAccessService,
    private readonly catalog: StationsCatalogService,
    private readonly reads: StationsReadsService,
    private readonly settings: StationsSettingsService,
    private readonly menu: StationsMenuService,
    private readonly tickets: StationsTicketsService,
    private readonly direct: StationsDirectService,
  ) {}

  async listStations(userId: string): Promise<StationManagementResponseDto[]> {
    return this.catalog.listStations(userId);
  }

  async createStation(
    userId: string,
    dto: CreateStationDto,
  ): Promise<StationManagementResponseDto> {
    return this.catalog.createStation(userId, dto);
  }

  async updateStation(
    userId: string,
    stationId: string,
    dto: UpdateStationDto,
  ): Promise<StationManagementResponseDto> {
    return this.catalog.updateStation(userId, stationId, dto);
  }

  async deleteStation(
    userId: string,
    stationId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.catalog.deleteStation(userId, stationId);
  }

  async getStationDetail(
    userId: string,
    stationId: string,
  ): Promise<StationDetailResponseDto> {
    return this.reads.getStationDetail(userId, stationId);
  }

  async getStationHistory(
    userId: string,
    stationId: string,
    opts?: {
      q?: string;
      state?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<StationHistoryResponseDto> {
    return this.reads.getStationHistory(userId, stationId, opts);
  }

  async listQueue(
    userId: string,
    stationId: string,
    stateQuery?: string,
    pageRaw?: number,
    limitRaw?: number,
  ): Promise<StationQueueResponseDto> {
    return this.reads.listQueue(
      userId,
      stationId,
      stateQuery,
      pageRaw,
      limitRaw,
    );
  }

  async getChefSettings(userId: string, branchId?: string) {
    return this.settings.getChefSettings(userId, branchId);
  }

  async updateChefSettings(
    userId: string,
    dto: {
      branchId?: string;
      chefAssignmentEnabled?: boolean;
      stationInventoryEnabled?: boolean;
      blockOrdersOnZeroStock?: boolean;
      allowMultipleSessionsPerTable?: boolean;
      kitchenOrderSoundEnabled?: boolean;
      kitchenOrderSoundPreset?: string;
      kitchenOrderVoiceAnnounceEnabled?: boolean;
      waiterDetailHistoryEnabled?: boolean;
      waiterCanGenerateBill?: boolean;
      dispatcherCanGenerateBill?: boolean;
      customerCreditEnabled?: boolean;
      waiterFloorMode?: 'SHIFT' | 'ROSTER';
      businessDayCutoffHour?: number;
    } & Partial<RoleAccessGrants>,
  ) {
    return this.settings.updateChefSettings(userId, dto);
  }

  async listBranchChefs(userId: string, branchId?: string) {
    return this.settings.listBranchChefs(userId, branchId);
  }

  async assignChef(
    userId: string,
    orderItemId: string,
    chefMembershipId: string | null,
  ): Promise<StationQueueItemDto> {
    return this.tickets.assignChef(userId, orderItemId, chefMembershipId);
  }

  async getChefReport(
    userId: string,
    filters: {
      fromDate?: string;
      toDate?: string;
      chefId?: string;
      stationId?: string;
    },
  ) {
    return this.settings.getChefReport(userId, filters);
  }

  async getItem(
    userId: string,
    orderItemId: string,
  ): Promise<StationQueueItemDto> {
    return this.reads.getItem(userId, orderItemId);
  }

  async acknowledge(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    return this.tickets.acknowledge(userId, orderItemId, dto);
  }

  async startPreparation(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    return this.tickets.startPreparation(userId, orderItemId, dto);
  }

  async markReady(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    return this.tickets.markReady(userId, orderItemId, dto);
  }

  async listStationMenu(
    userId: string,
    stationId: string,
  ): Promise<StationMenuResponseDto> {
    return this.menu.listStationMenu(userId, stationId);
  }

  async markStationItemSoldOut(
    userId: string,
    stationId: string,
    menuItemId: string,
    soldOut: boolean,
    reason?: string,
  ): Promise<StationMenuItemDto> {
    return this.menu.markStationItemSoldOut(
      userId,
      stationId,
      menuItemId,
      soldOut,
      reason,
    );
  }

  async setStationItemLimit(
    userId: string,
    stationId: string,
    menuItemId: string,
    dto: SetStationItemLimitDto,
  ): Promise<StationMenuItemDto> {
    return this.menu.setStationItemLimit(userId, stationId, menuItemId, dto);
  }

  async clearStationItemLimit(
    userId: string,
    stationId: string,
    menuItemId: string,
  ): Promise<StationMenuItemDto> {
    return this.menu.clearStationItemLimit(userId, stationId, menuItemId);
  }

  async reportCannotPrepare(
    userId: string,
    orderItemId: string,
    dto: ReportCannotPrepareDto,
  ): Promise<StationQueueItemDto> {
    return this.tickets.reportCannotPrepare(userId, orderItemId, dto);
  }

  async revertCannotPrepare(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    return this.tickets.revertCannotPrepare(userId, orderItemId, dto);
  }

  async getDirectOrderContext(userId: string, stationId: string) {
    return this.direct.getDirectOrderContext(userId, stationId);
  }

  async createDirectOrder(
    userId: string,
    stationId: string,
    dto: CreateStationDirectOrderDto,
  ) {
    return this.direct.createDirectOrder(userId, stationId, dto);
  }

  async assignDirectOrderToWaiter(
    userId: string,
    stationId: string,
    outsideOrderId: string,
    waiterMembershipId: string,
  ) {
    return this.direct.assignDirectOrderToWaiter(
      userId,
      stationId,
      outsideOrderId,
      waiterMembershipId,
    );
  }

  ensureDirectOrderBill(
    userId: string,
    stationId: string,
    outsideOrderId: string,
  ) {
    return this.direct.ensureDirectOrderBill(userId, stationId, outsideOrderId);
  }
}
