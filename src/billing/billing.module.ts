import { Module } from '@nestjs/common';
import { DailyCloseModule } from '../daily-close/daily-close.module';
import { IdentityModule } from '../identity/identity.module';
import { InventoryModule } from '../inventory/inventory.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { BankVerifyModule } from '../bank-verify/bank-verify.module';
import { VerifyEtModule } from '../verify-et/verify-et.module';
import { PaymentBanksModule } from '../payment-banks/payment-banks.module';
import { BillingService } from './billing.service';
import {
  BillRequestsController,
  CashierBillingController,
} from './bill-requests.controller';
import { BillsController } from './bills.controller';
import {
  CashierPaymentsController,
  PaymentsChannelController,
  WaiterPaymentsController,
} from './payments.controller';
import { PublicReceiptsController } from './public-receipts.controller';
import { ReceiptExtractController } from './receipt-extract.controller';
import { ReceiptExtractService } from './receipt-extract.service';
import { OutsideOrderBillingController } from './outside-order-billing.controller';
import { RoomSessionBillingController } from './room-session-billing.controller';
import { TableSessionBillController } from './table-session-bill.controller';
import { TableSessionBillingController } from './table-session-billing.controller';
import { BillingAccessService } from './access/billing-access.service';
import { BillingIdempotencyService } from './shared/billing-idempotency.service';
import { BillingLinesService } from './lines/billing-lines.service';
import { BillingRequestsService } from './requests/billing-requests.service';
import { BillingReadsService } from './reads/billing-reads.service';
import { BillingGenerateService } from './generate/billing-generate.service';
import { BillingRoomsService } from './rooms/billing-rooms.service';
import { BillingPaymentsService } from './payments/billing-payments.service';

@Module({
  imports: [
    IdentityModule,
    InventoryModule,
    RealtimeModule,
    DailyCloseModule,
    VerifyEtModule,
    BankVerifyModule,
    PaymentBanksModule,
  ],
  controllers: [
    TableSessionBillingController,
    TableSessionBillController,
    RoomSessionBillingController,
    OutsideOrderBillingController,
    BillRequestsController,
    CashierBillingController,
    BillsController,
    CashierPaymentsController,
    PaymentsChannelController,
    WaiterPaymentsController,
    PublicReceiptsController,
    ReceiptExtractController,
  ],
  providers: [
    BillingService,
    ReceiptExtractService,
    BillingAccessService,
    BillingIdempotencyService,
    BillingLinesService,
    BillingRequestsService,
    BillingReadsService,
    BillingGenerateService,
    BillingRoomsService,
    BillingPaymentsService,
  ],
  exports: [BillingService],
})
export class BillingModule {}
