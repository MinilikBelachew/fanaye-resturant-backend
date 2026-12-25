import { Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { MenuEngineeringController } from './menu-engineering.controller';
import { MenuEngineeringService } from './menu-engineering.service';
import { MenuEngineeringAccessService } from './access/menu-engineering-access.service';
import { MenuEngineeringAnalyticsService } from './analytics/menu-engineering-analytics.service';
import { MenuEngineeringTargetsService } from './targets/menu-engineering-targets.service';

@Module({
  imports: [PrismaModule, IdentityModule],
  controllers: [MenuEngineeringController],
  providers: [
    MenuEngineeringService,
    MenuEngineeringAccessService,
    MenuEngineeringTargetsService,
    MenuEngineeringAnalyticsService,
  ],
  exports: [MenuEngineeringService],
})
export class MenuEngineeringModule {}
