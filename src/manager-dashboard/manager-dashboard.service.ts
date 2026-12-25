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
}
