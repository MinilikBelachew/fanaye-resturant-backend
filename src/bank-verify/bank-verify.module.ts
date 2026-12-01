import { Module } from '@nestjs/common';
import { VerifyEtModule } from '../verify-et/verify-et.module';
import { BankVerifyService } from './bank-verify.service';

@Module({
  imports: [VerifyEtModule],
  providers: [BankVerifyService],
  exports: [BankVerifyService],
})
export class BankVerifyModule {}
