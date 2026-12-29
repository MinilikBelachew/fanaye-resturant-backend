import { Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { FloorModule } from '../floor/floor.module';
import { ManagerDashboardController } from './manager-dashboard.controller';
import { ManagerDashboardService } from './manager-dashboard.service';
import { ManagerReportsController } from './manager-reports.controller';
import { ManagerReportsService } from './manager-reports.service';
import { ManagerReportsAccessService } from './access/manager-reports-access.service';
import { ManagerReportsFbService } from './fb/manager-reports-fb.service';
import { ManagerReportsFbPdfService } from './fb/manager-reports-fb-pdf.service';
import { ManagerReportsOverviewService } from './overview/manager-reports-overview.service';
import { ManagerReportsPaymentsService } from './payments/manager-reports-payments.service';
import { ManagerDashboardAccessService } from './dashboard/access/manager-dashboard-access.service';
import { ManagerDashboardReadsService } from './dashboard/reads/manager-dashboard-reads.service';
import { ManagerDashboardRevenueService } from './dashboard/revenue/manager-dashboard-revenue.service';
import { ManagerDashboardExportService } from './dashboard/export/manager-dashboard-export.service';
import { ManagerDashboardPdfService } from './dashboard/export/manager-dashboard-pdf.service';

@Module({
  imports: [PrismaModule, IdentityModule, FloorModule],
  controllers: [ManagerDashboardController, ManagerReportsController],
  providers: [
    ManagerDashboardService,
    ManagerDashboardAccessService,
    ManagerDashboardReadsService,
    ManagerDashboardRevenueService,
    ManagerDashboardExportService,
    ManagerDashboardPdfService,
    ManagerReportsService,
    ManagerReportsAccessService,
    ManagerReportsOverviewService,
    ManagerReportsPaymentsService,
    ManagerReportsFbService,
    ManagerReportsFbPdfService,
  ],
  exports: [ManagerDashboardService, ManagerReportsService],
})
export class ManagerDashboardModule {}
