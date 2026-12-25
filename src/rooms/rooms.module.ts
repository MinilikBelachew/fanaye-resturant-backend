import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { PaymentBanksModule } from '../payment-banks/payment-banks.module';
import { RoomsController } from './rooms.controller';
import { RoomsService } from './rooms.service';
import { RoomsAccessService } from './access/rooms-access.service';
import { RoomsCatalogService } from './catalog/rooms-catalog.service';
import { RoomsReadsService } from './reads/rooms-reads.service';
import { RoomsStaysService } from './stays/rooms-stays.service';
import { RoomsFolioService } from './folio/rooms-folio.service';
import { RoomsOpsService } from './ops/rooms-ops.service';

@Module({
  imports: [IdentityModule, PaymentBanksModule],
  controllers: [RoomsController],
  providers: [
    RoomsService,
    RoomsAccessService,
    RoomsCatalogService,
    RoomsReadsService,
    RoomsStaysService,
    RoomsFolioService,
    RoomsOpsService,
  ],
  exports: [RoomsService],
})
export class RoomsModule {}
