import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { SuperAdminController } from './super-admin.controller';
import { SuperAdminService } from './super-admin.service';
import {
  ClientMonitoringController,
  SystemMonitoringController,
} from './system-monitoring.controller';
import { SuperAdminAiController } from './ai/super-admin-ai.controller';
import { SuperAdminAiExecutors } from './ai/super-admin-ai-executors';
import { SuperAdminAiService } from './ai/super-admin-ai.service';
import { SystemMonitoringService } from './system-monitoring.service';
import { SuperAdminAccessService } from './access/super-admin-access.service';
import { SuperAdminPlansService } from './plans/super-admin-plans.service';
import { SuperAdminRolesService } from './roles/super-admin-roles.service';
import { SuperAdminAuditService } from './audit/super-admin-audit.service';
import { SuperAdminLiveOpsService } from './live-ops/super-admin-live-ops.service';
import { SuperAdminStaffService } from './staff/super-admin-staff.service';
import { SuperAdminLicensesService } from './licenses/super-admin-licenses.service';
import { SuperAdminDashboardService } from './dashboard/super-admin-dashboard.service';
import { SuperAdminTransactionsService } from './finance/super-admin-transactions.service';
import { SuperAdminActivityService } from './finance/super-admin-activity.service';
import { SuperAdminFinancialAuditService } from './finance/super-admin-financial-audit.service';
import { SuperAdminTenantsService } from './tenants/super-admin-tenants.service';
import { SuperAdminTenantResetService } from './reset/super-admin-tenant-reset.service';
import { SuperAdminImpersonationService } from './impersonation/super-admin-impersonation.service';

@Module({
  imports: [
    PrismaModule,
    IdentityModule,
    RealtimeModule,
    JwtModule.register({}),
  ],
  controllers: [
    SuperAdminController,
    SystemMonitoringController,
    ClientMonitoringController,
    SuperAdminAiController,
  ],
  providers: [
    SuperAdminService,
    SystemMonitoringService,
    SuperAdminAccessService,
    SuperAdminAiService,
    SuperAdminAiExecutors,
    SuperAdminPlansService,
    SuperAdminRolesService,
    SuperAdminAuditService,
    SuperAdminLiveOpsService,
    SuperAdminStaffService,
    SuperAdminLicensesService,
    SuperAdminDashboardService,
    SuperAdminTransactionsService,
    SuperAdminActivityService,
    SuperAdminFinancialAuditService,
    SuperAdminTenantsService,
    SuperAdminTenantResetService,
    SuperAdminImpersonationService,
  ],
  exports: [SuperAdminService, SystemMonitoringService, SuperAdminAccessService],
})
export class SuperAdminModule {}
