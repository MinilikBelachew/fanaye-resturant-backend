import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { PaymentBanksModule } from '../payment-banks/payment-banks.module';
import { RoomsController } from './rooms.controller';
import { RoomsService } from './rooms.service';

@Module({
  imports: [IdentityModule, PaymentBanksModule],
  controllers: [RoomsController],
  providers: [RoomsService],
  exports: [RoomsService],
})
export class RoomsModule {}
