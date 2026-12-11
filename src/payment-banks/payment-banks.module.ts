import { Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { PaymentBanksController } from './payment-banks.controller';
import { PaymentBanksService } from './payment-banks.service';

@Module({
  imports: [PrismaModule, IdentityModule],
  controllers: [PaymentBanksController],
  providers: [PaymentBanksService],
  exports: [PaymentBanksService],
})
export class PaymentBanksModule {}
