import { Module } from '@nestjs/common';
import { DailyCloseModule } from '../daily-close/daily-close.module';
import { IdentityModule } from '../identity/identity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { CashCustodyService } from './cash-custody.service';
import {
  CashDropDisputesController,
  CashCustodyOverviewController,
  CashDropsController,
  CashierCashDropsController,
  WaiterCashController,
} from './cash-custody.controller';
import { CashCustodyAccessService } from './access/cash-custody-access.service';
import { CashCustodyDropsService } from './drops/cash-custody-drops.service';
import { CashCustodyReadsService } from './reads/cash-custody-reads.service';
import { CashCustodyIdempotencyService } from './shared/cash-custody-idempotency.service';

@Module({
  imports: [IdentityModule, RealtimeModule, DailyCloseModule],
  controllers: [
    WaiterCashController,
    CashDropsController,
    CashierCashDropsController,
    CashDropDisputesController,
  CashCustodyOverviewController,
  ],
  providers: [
    CashCustodyService,
    CashCustodyAccessService,
    CashCustodyIdempotencyService,
    CashCustodyReadsService,
    CashCustodyDropsService,
  ],
  exports: [CashCustodyService],
})
export class CashCustodyModule {}
