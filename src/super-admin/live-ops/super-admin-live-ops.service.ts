import {
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  GetLiveOpsQueryDto,
  LiveOpsResponseDto,
} from '../dto/super-admin-dashboard.dto';

@Injectable()
export class SuperAdminLiveOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async getLiveOps(
    userId: string,
    query: GetLiveOpsQueryDto = {},
  ): Promise<LiveOpsResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const openSessionWhere = {
      closedAt: null,
      status: { not: 'CLOSED' as const },
    };
    const unpaidBillWhere = {
      paidAt: null,
      status: { notIn: ['SETTLED', 'CLOSED', 'CANCELLED'] },
    };

    const [
      activeBranches,
      openSessions,
      openOrders,
      unpaidBills,
      sessionTenants,
      orderTenants,
      branches,
    ] = await Promise.all([
      this.prisma.branch.count({ where: { status: 'ACTIVE' } }),
      this.prisma.tableSession.count({
        where: { ...openSessionWhere, branch: { status: 'ACTIVE' } },
      }),
      this.prisma.order.count({
        where: {
          tableSession: openSessionWhere,
          branch: { status: 'ACTIVE' },
        },
      }),
      this.prisma.bill.count({
        where: { ...unpaidBillWhere, branch: { status: 'ACTIVE' } },
      }),
      this.prisma.tableSession.findMany({
        where: { ...openSessionWhere, branch: { status: 'ACTIVE' } },
        distinct: ['tenantId'],
        select: { tenantId: true },
      }),
      this.prisma.order.findMany({
        where: {
          tableSession: openSessionWhere,
          branch: { status: 'ACTIVE' },
        },
        distinct: ['tenantId'],
        select: { tenantId: true },
      }),
      this.prisma.branch.findMany({
        where: { status: 'ACTIVE' },
        include: {
          tenant: true,
          _count: {
            select: {
              diningTables: true,
              tableSessions: { where: openSessionWhere },
              orders: { where: { tableSession: openSessionWhere } },
              bills: { where: unpaidBillWhere },
            },
          },
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const liveTenantIds = new Set([
      ...sessionTenants.map((row) => row.tenantId),
      ...orderTenants.map((row) => row.tenantId),
    ]);

    return {
      summary: {
        openSessions,
        openOrders,
        unpaidBills,
        activeBranches,
        liveTenants: liveTenantIds.size,
      },
      branches: branches.map((branch) => ({
        branchId: branch.id,
        branchName: branch.name,
        branchCode: branch.displayCode || 'MAIN',
        tenantId: branch.tenantId,
        tenantName:
          branch.tenant.displayName || branch.tenant.legalName || 'Tenant',
        status: branch.status,
        openSessions: branch._count.tableSessions,
        openOrders: branch._count.orders,
        unpaidBills: branch._count.bills,
        tableCount: branch._count.diningTables,
      })),
      pagination: {
        page,
        limit,
        total: activeBranches,
        totalPages: Math.max(1, Math.ceil(activeBranches / limit) || 1),
      },
    };
  }
}
