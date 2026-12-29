import type { Response } from 'express';
import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { WaiterPerformanceService } from '../floor/waiter-performance.service';
import { FbReportResponseDto } from './dto/fb-report.dto';
import { ManagerReportsResponseDto } from './dto/manager-reports-response.dto';
import { ManagerReportsAccessService } from './access/manager-reports-access.service';
import { ManagerReportsFbService } from './fb/manager-reports-fb.service';
import {
  type FbReportPdfQueryOpts,
  ManagerReportsFbPdfService,
} from './fb/manager-reports-fb-pdf.service';
import { ManagerReportsOverviewService } from './overview/manager-reports-overview.service';
import { ManagerReportsPaymentsService } from './payments/manager-reports-payments.service';

@Injectable()
export class ManagerReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly waiters: WaiterPerformanceService,
    private readonly casl: CaslService,
    private readonly overview: ManagerReportsOverviewService,
    private readonly payments: ManagerReportsPaymentsService,
    private readonly fb: ManagerReportsFbService,
    private readonly fbPdf: ManagerReportsFbPdfService,
    private readonly access: ManagerReportsAccessService,
  ) {}

  async getReports(
    userId: string,
    periodRaw?: string,
    sectionRaw?: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<ManagerReportsResponseDto> {
    return this.overview.getReports(
      userId,
      periodRaw,
      sectionRaw,
      fromDate,
      toDate,
    );
  }

  async getPaymentDetails(
    userId: string,
    query: {
      period?: string;
      from?: string;
      to?: string;
      channel?: string;
      waiterId?: string;
      onlyExtra?: boolean;
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    return this.payments.getPaymentDetails(userId, query);
  }

  async getFbReport(
    userId: string,
    periodRaw?: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<FbReportResponseDto> {
    return this.fb.getFbReport(userId, periodRaw, fromDate, toDate);
  }

  async streamFbPdf(
    userId: string,
    opts: FbReportPdfQueryOpts,
    res: Response,
  ): Promise<void> {
    return this.fbPdf.streamFbPdf(userId, opts, res);
  }
}
