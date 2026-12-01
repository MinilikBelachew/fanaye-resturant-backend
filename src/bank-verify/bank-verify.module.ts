import { Module } from '@nestjs/common';
import { VerifyEtModule } from '../verify-et/verify-et.module';
import { BankVerifyService } from './bank-verify.service';
import { ChekiService } from './cheki.service';

@Module({
  imports: [VerifyEtModule],
  providers: [BankVerifyService, ChekiService],
  exports: [BankVerifyService, ChekiService],
})
export class BankVerifyModule {}
