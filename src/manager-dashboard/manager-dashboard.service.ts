import type { Response } from 'express';
import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import {
  BranchRevenueResponseDto,
  ManagerDashboardResponseDto,
} from './dto/manager-dashboard-response.dto';
import { ManagerDashboardReadsService } from './dashboard/reads/manager-dashboard-reads.service';
import { ManagerDashboardRevenueService } from './dashboard/revenue/manager-dashboard-revenue.service';
import { ManagerDashboardExportService } from './dashboard/export/manager-dashboard-export.service';
import {
  type DashboardPdfQueryOpts,
  ManagerDashboardPdfService,
} from './dashboard/export/manager-dashboard-pdf.service';

export type {
  BranchRevenuePeriod,
  DashboardPeriod,
} from './dashboard/shared/manager-dashboard.helpers';

@Injectable()
export class ManagerDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly reads: ManagerDashboardReadsService,
    private readonly revenue: ManagerDashboardRevenueService,
    private readonly exporter: ManagerDashboardExportService,
    private readonly pdfExporter: ManagerDashboardPdfService,
  ) {}

  async getDashboard(
    userId: string,
    opts?: {
      businessDate?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
      /** Owner-only: aggregate every active branch in the tenant. */
      scope?: string;
    },
  ): Promise<ManagerDashboardResponseDto> {
    return this.reads.getDashboard(userId, opts);
  }

  async getBranchRevenue(
    userId: string,
    periodRaw?: string,
  ): Promise<BranchRevenueResponseDto> {
    return this.revenue.getBranchRevenue(userId, periodRaw);
  }

  async exportReport(
    userId: string,
    opts?: {
      businessDate?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
      scope?: string;
      branchId?: string;
      waiterId?: string;
      source?: string;
      status?: string;
    },
  ) {
    return this.exporter.exportReport(userId, opts);
  }

  async streamDashboardPdf(
    userId: string,
    opts: DashboardPdfQueryOpts,
    res: Response,
  ) {
    return this.pdfExporter.streamDashboardPdf(userId, opts, res);
  }
}
