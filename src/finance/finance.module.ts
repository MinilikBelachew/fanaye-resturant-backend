import { Module } from '@nestjs/common';
import { CaslModule } from '../casl/casl.module';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { FinanceController } from './finance.controller';
import { FinanceService } from './finance.service';
import { OwnerFinanceController } from './owner-finance.controller';
import { FinanceAccessService } from './access/finance-access.service';
import { FinanceCategoriesService } from './categories/finance-categories.service';
import { FinanceEntriesService } from './entries/finance-entries.service';
import { FinanceReadsService } from './reads/finance-reads.service';
import { FinanceHelpersService } from './shared/finance-helpers.service';

@Module({
  imports: [PrismaModule, IdentityModule, CaslModule],
  controllers: [FinanceController, OwnerFinanceController],
  providers: [
    FinanceService,
    FinanceAccessService,
    FinanceReadsService,
    FinanceEntriesService,
    FinanceCategoriesService,
    FinanceHelpersService,
  ],
  exports: [FinanceService],
})
export class FinanceModule {}
