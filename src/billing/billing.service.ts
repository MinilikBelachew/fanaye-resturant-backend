import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { DailyCloseService } from '../daily-close/daily-close.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import { BankVerifyService } from '../bank-verify/bank-verify.service';
import { InventoryService } from '../inventory/inventory.service';
import { PaymentBanksService } from '../payment-banks/payment-banks.service';
import {
  ExpectedOutsideOrderVersionDto,
  ExpectedRoomSessionVersionDto,
  ExpectedSessionVersionDto,
  ExpectedTableSessionVersionDto,
} from './dto/expected-table-session-version.dto';
import {
  CashPaymentDto,
  CorrectPaymentChannelDto,
  TransferPaymentDto,
} from './dto/payment.dto';
import { CounterSaleDto } from './dto/counter-sale.dto';
import {
  BillDto,
  BillRequestCreatedDto,
  CashierBillRequestsResponseDto,
  CashierActiveBillsResponseDto,
  CashPaymentResponseDto,
  PaymentDto,
  PublicReceiptDto,
  SessionBillResponseDto,
  TransferPaymentResponseDto,
} from './dto/billing-response.dto';
import { PaymentRange } from './payment-pages';
import { BillingAccessService } from './access/billing-access.service';
import { BillingGenerateService } from './generate/billing-generate.service';
import { BillingLinesService } from './lines/billing-lines.service';
import { BillingPaymentsService } from './payments/billing-payments.service';
import { BillingReadsService } from './reads/billing-reads.service';
import { BillingRequestsService } from './requests/billing-requests.service';
import { BillingRoomsService } from './rooms/billing-rooms.service';
import { BillingIdempotencyService } from './shared/billing-idempotency.service';

@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly dailyClose: DailyCloseService,
    private readonly verifyEt: BankVerifyService,
    private readonly casl: CaslService,
    private readonly inventory: InventoryService,
    private readonly paymentBanks: PaymentBanksService,
    private readonly access: BillingAccessService,
    private readonly idempotency: BillingIdempotencyService,
    private readonly lines: BillingLinesService,
    private readonly requests: BillingRequestsService,
    private readonly reads: BillingReadsService,
    private readonly generate: BillingGenerateService,
    private readonly rooms: BillingRoomsService,
    private readonly payments: BillingPaymentsService,
  ) {}

  async requestBill(
    userId: string,
    tableSessionId: string,
    dto: ExpectedTableSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillRequestCreatedDto> {
    return this.requests.requestBill(userId, tableSessionId, dto, idempotencyKey);
  }

  async requestBillForRoom(
    userId: string,
    roomSessionId: string,
    dto: ExpectedRoomSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillRequestCreatedDto> {
    return this.requests.requestBillForRoom(userId, roomSessionId, dto, idempotencyKey);
  }

  async requestBillForOutsideOrder(
    userId: string,
    outsideOrderId: string,
    dto: ExpectedOutsideOrderVersionDto,
    idempotencyKey?: string,
  ): Promise<BillRequestCreatedDto> {
    return this.requests.requestBillForOutsideOrder(userId, outsideOrderId, dto, idempotencyKey);
  }

  async cancelBillRequest(
    userId: string,
    billRequestId: string,
  ): Promise<BillRequestCreatedDto> {
    return this.requests.cancelBillRequest(userId, billRequestId);
  }

  async listCashierBillRequests(
    userId: string,
  ): Promise<CashierBillRequestsResponseDto> {
    return this.reads.listCashierBillRequests(userId);
  }

  async listCashierActiveBills(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
  ): Promise<CashierActiveBillsResponseDto> {
    return this.reads.listCashierActiveBills(userId, pageRaw, limitRaw);
  }

  async listCashierLiveTables(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
    search?: string,
    filter?: string,
  ) {
    return this.reads.listCashierLiveTables(userId, pageRaw, limitRaw, search, filter);
  }

  async createCounterSale(
    userId: string,
    dto: CounterSaleDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    return this.generate.createCounterSale(userId, dto, idempotencyKey);
  }

  async generateBill(
    userId: string,
    billRequestId: string,
    dto: ExpectedSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    return this.generate.generateBill(userId, billRequestId, dto, idempotencyKey);
  }

  async generateTableBillForWaiter(
    userId: string,
    tableSessionId: string,
    dto: ExpectedTableSessionVersionDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    return this.generate.generateTableBillForWaiter(userId, tableSessionId, dto, idempotencyKey);
  }

  async generateOutsideOrderBillForWaiter(
    userId: string,
    outsideOrderId: string,
    dto: ExpectedOutsideOrderVersionDto,
    idempotencyKey?: string,
  ): Promise<BillDto> {
    return this.generate.generateOutsideOrderBillForWaiter(userId, outsideOrderId, dto, idempotencyKey);
  }

  async ensureDirectStationBill(
    userId: string,
    stationId: string,
    outsideOrderId: string,
  ): Promise<BillDto> {
    return this.generate.ensureDirectStationBill(userId, stationId, outsideOrderId);
  }

  async getSessionBill(
    userId: string,
    tableSessionId: string,
  ): Promise<SessionBillResponseDto> {
    return this.reads.getSessionBill(userId, tableSessionId);
  }

  async getRoomSessionBill(
    userId: string,
    roomSessionId: string,
  ): Promise<SessionBillResponseDto> {
    return this.reads.getRoomSessionBill(userId, roomSessionId);
  }

  async getOutsideOrderBill(
    userId: string,
    outsideOrderId: string,
  ): Promise<SessionBillResponseDto> {
    return this.reads.getOutsideOrderBill(userId, outsideOrderId);
  }

  async getBill(userId: string, billId: string): Promise<BillDto> {
    return this.reads.getBill(userId, billId);
  }

  async getPublicReceipt(billId: string): Promise<PublicReceiptDto> {
    return this.reads.getPublicReceipt(billId);
  }

  async sendBillToWaiter(
    userId: string,
    billId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.reads.sendBillToWaiter(userId, billId);
  }

  async closeRoomSession(userId: string, roomSessionId: string) {
    return this.rooms.closeRoomSession(userId, roomSessionId);
  }

  async postBillToRoomFolio(userId: string, billId: string) {
    return this.rooms.postBillToRoomFolio(userId, billId);
  }

  async postRoomSessionToFolio(userId: string, roomSessionId: string) {
    return this.rooms.postRoomSessionToFolio(userId, roomSessionId);
  }

  async payCash(
    userId: string,
    billId: string,
    dto: CashPaymentDto,
    idempotencyKey?: string,
  ): Promise<CashPaymentResponseDto> {
    return this.payments.payCash(userId, billId, dto, idempotencyKey);
  }

  async payTransfer(
    userId: string,
    billId: string,
    dto: TransferPaymentDto,
    idempotencyKey?: string,
  ): Promise<TransferPaymentResponseDto> {
    return this.payments.payTransfer(userId, billId, dto, idempotencyKey);
  }

  async paymentStats(userId: string, from: string, to: string) {
    return this.payments.paymentStats(userId, from, to);
  }

  async listPayments(
    userId: string,
    range?: PaymentRange,
    options?: { scope?: 'branch' | 'mine' },
  ): Promise<{
    data: Array<
      PaymentDto & {
        businessDate: string;
        billId: string;
        billNumber: string;
        tableSessionId: string | null;
        tableDisplayName: string;
        seatingKind: 'table' | 'room' | 'outside' | 'unknown';
        waiterName: string;
        sessionStatus: string;
        tableClosed: boolean;
        hasTransferReceipt: boolean;
        receiptImagePath: string | null;
        bankProvider: string | null;
        verifiedAmount: string | null;
        extraGap: string;
      }
    >;
    totalCollected: string;
    totalCash: string;
    totalTransfer: string;
    totalExtraGap: string;
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    };
  }> {
    return this.payments.listPayments(userId, range, options);
  }

  async listMyPayments(
    userId: string,
    range?: { from?: string; to?: string; page?: number; limit?: number },
  ) {
    return this.payments.listMyPayments(userId, range);
  }

  async setPaymentVerifiedAmount(
    userId: string,
    paymentId: string,
    verifiedAmountRaw: number,
  ) {
    return this.payments.setPaymentVerifiedAmount(userId, paymentId, verifiedAmountRaw);
  }

  async getPaymentDetail(userId: string, paymentId: string) {
    return this.payments.getPaymentDetail(userId, paymentId);
  }

  async listSettledBillsForAdjustment(
    userId: string,
    query: {
      from?: string;
      to?: string;
      tableId?: string;
      status?: string;
      q?: string;
      page?: number;
      limit?: number;
    },
  ) {
    return this.reads.listSettledBillsForAdjustment(userId, query);
  }

  async getBillAdjustmentDetail(userId: string, billId: string) {
    return this.reads.getBillAdjustmentDetail(userId, billId);
  }

  async voidBillPaymentsAndReopen(
    userId: string,
    billId: string,
    reason: string,
    refundMethod?: 'CASH' | 'TRANSFER',
  ) {
    return this.payments.voidBillPaymentsAndReopen(
      userId,
      billId,
      reason,
      refundMethod,
    );
  }

  async correctPaymentChannel(
    userId: string,
    paymentId: string,
    dto: CorrectPaymentChannelDto,
  ) {
    return this.payments.correctPaymentChannel(userId, paymentId, dto);
  }
}
