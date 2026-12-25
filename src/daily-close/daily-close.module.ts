import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { InventoryModule } from '../inventory/inventory.module';
import {
  DailyCloseController,
  DailyClosePreviewController,
} from './daily-close.controller';
import { DailyCloseService } from './daily-close.service';
import { DailyCloseAccessService } from './access/daily-close-access.service';
import { DailyCloseMutationsService } from './mutations/daily-close-mutations.service';
import { DailyCloseReadsService } from './reads/daily-close-reads.service';
import { DailyCloseSnapshotService } from './snapshot/daily-close-snapshot.service';
import { DailyCloseIdempotencyService } from './shared/daily-close-idempotency.service';

@Module({
  imports: [IdentityModule, InventoryModule],
  controllers: [DailyClosePreviewController, DailyCloseController],
  providers: [
    DailyCloseService,
    DailyCloseAccessService,
    DailyCloseIdempotencyService,
    DailyCloseSnapshotService,
    DailyCloseReadsService,
    DailyCloseMutationsService,
  ],
  exports: [DailyCloseService],
})
export class DailyCloseModule {}
