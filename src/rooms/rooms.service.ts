import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { PaymentBanksService } from '../payment-banks/payment-banks.service';
import {
  AddFolioChargeDto,
  CancelStayDto,
  CheckInReservationDto,
  CheckInRoomStayDto,
  CheckOutStayDto,
  CreateHotelRoomDto,
  CreateReservationDto,
  CreateRoomCashHandoverDto,
  ForceCloseRoomSessionDto,
  OpenRoomSessionDto,
  RecordStayPaymentDto,
  RedeemBreakfastDto,
  UpdateHotelRoomDto,
  UpdateRoomServiceSettingsDto,
  UpdateRoomStayDto,
  UpsertRoomFloorCoverageDto,
  VoidFolioItemDto,
} from './dto/rooms.dto';
import { RoomsAccessService } from './access/rooms-access.service';
import { RoomsCatalogService } from './catalog/rooms-catalog.service';
import { RoomsFolioService } from './folio/rooms-folio.service';
import { RoomsOpsService } from './ops/rooms-ops.service';
import { RoomsReadsService } from './reads/rooms-reads.service';
import { RoomsStaysService } from './stays/rooms-stays.service';

export { computeFolioTotals } from './shared/rooms-format';

@Injectable()
export class RoomsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly paymentBanks: PaymentBanksService,
    private readonly access: RoomsAccessService,
    private readonly catalog: RoomsCatalogService,
    private readonly reads: RoomsReadsService,
    private readonly stays: RoomsStaysService,
    private readonly folio: RoomsFolioService,
    private readonly ops: RoomsOpsService,
  ) {}

  async getSettings(userId: string) {
    return this.catalog.getSettings(userId);
  }

  async updateSettings(userId: string, dto: UpdateRoomServiceSettingsDto) {
    return this.catalog.updateSettings(userId, dto);
  }

  async listBranchWaiters(userId: string) {
    return this.catalog.listBranchWaiters(userId);
  }

  async listRooms(userId: string) {
    return this.catalog.listRooms(userId);
  }

  async createRoom(userId: string, dto: CreateHotelRoomDto) {
    return this.catalog.createRoom(userId, dto);
  }

  async updateRoom(userId: string, roomId: string, dto: UpdateHotelRoomDto) {
    return this.catalog.updateRoom(userId, roomId, dto);
  }

  async markRoomClean(userId: string, roomId: string) {
    return this.catalog.markRoomClean(userId, roomId);
  }

  async archiveRoom(userId: string, roomId: string) {
    return this.catalog.archiveRoom(userId, roomId);
  }

  async listInHouseStays(userId: string) {
    return this.reads.listInHouseStays(userId);
  }

  async listStays(
    userId: string,
    filters: {
      status?: string;
      from?: string;
      to?: string;
      search?: string;
      roomId?: string;
      page?: number;
      limit?: number;
    },
  ) {
    return this.reads.listStays(userId, filters);
  }

  async checkAvailability(
    userId: string,
    fromRaw: string,
    toRaw: string,
    excludeStayId?: string,
  ) {
    return this.reads.checkAvailability(userId, fromRaw, toRaw, excludeStayId);
  }

  async createReservation(userId: string, dto: CreateReservationDto) {
    return this.stays.createReservation(userId, dto);
  }

  async checkIn(userId: string, dto: CheckInRoomStayDto) {
    return this.stays.checkIn(userId, dto);
  }

  async checkInReservation(
    userId: string,
    stayId: string,
    dto?: CheckInReservationDto,
  ) {
    return this.stays.checkInReservation(userId, stayId, dto);
  }

  async updateStay(userId: string, stayId: string, dto: UpdateRoomStayDto) {
    return this.stays.updateStay(userId, stayId, dto);
  }

  async cancelStay(userId: string, stayId: string, dto?: CancelStayDto) {
    return this.stays.cancelStay(userId, stayId, dto);
  }

  async checkOut(userId: string, stayId: string, dto?: CheckOutStayDto) {
    return this.folio.checkOut(userId, stayId, dto);
  }

  async getStayFolio(userId: string, stayId: string) {
    return this.reads.getStayFolio(userId, stayId);
  }

  async addFolioCharge(userId: string, stayId: string, dto: AddFolioChargeDto) {
    return this.folio.addFolioCharge(userId, stayId, dto);
  }

  async voidFolioCharge(
    userId: string,
    stayId: string,
    chargeId: string,
    dto: VoidFolioItemDto,
  ) {
    return this.folio.voidFolioCharge(userId, stayId, chargeId, dto);
  }

  async recordStayPayment(
    userId: string,
    stayId: string,
    dto: RecordStayPaymentDto,
  ) {
    return this.folio.recordStayPayment(userId, stayId, dto);
  }

  async voidStayPayment(
    userId: string,
    stayId: string,
    paymentId: string,
    dto: VoidFolioItemDto,
  ) {
    return this.folio.voidStayPayment(userId, stayId, paymentId, dto);
  }

  async getSummary(userId: string, fromRaw?: string, toRaw?: string) {
    return this.reads.getSummary(userId, fromRaw, toRaw);
  }

  async createCashHandover(userId: string, dto: CreateRoomCashHandoverDto) {
    return this.ops.createCashHandover(userId, dto);
  }

  async confirmCashHandover(userId: string, handoverId: string) {
    return this.ops.confirmCashHandover(userId, handoverId);
  }

  async listCoverages(userId: string) {
    return this.reads.listCoverages(userId);
  }

  async upsertCoverage(userId: string, dto: UpsertRoomFloorCoverageDto) {
    return this.ops.upsertCoverage(userId, dto);
  }

  async deleteCoverage(userId: string, coverageId: string) {
    return this.ops.deleteCoverage(userId, coverageId);
  }

  async listMyRooms(userId: string) {
    return this.reads.listMyRooms(userId);
  }

  async forceCloseSession(
    userId: string,
    sessionId: string,
    dto: ForceCloseRoomSessionDto,
  ) {
    return this.ops.forceCloseSession(userId, sessionId, dto);
  }

  async openSession(userId: string, dto: OpenRoomSessionDto) {
    return this.ops.openSession(userId, dto);
  }

  async listEntitlements(userId: string, stayId: string) {
    return this.reads.listEntitlements(userId, stayId);
  }

  async redeemBreakfast(userId: string, dto: RedeemBreakfastDto) {
    return this.ops.redeemBreakfast(userId, dto);
  }
}
