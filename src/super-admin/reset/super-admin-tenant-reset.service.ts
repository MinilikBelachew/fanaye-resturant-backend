import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  DeleteTenantResponseDto,
} from '../dto/super-admin-dashboard.dto';

@Injectable()
export class SuperAdminTenantResetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async deleteTenant(
    userId: string,
    tenantId: string,
  ): Promise<DeleteTenantResponseDto> {
    await this.access.verifySuperAdminAccess(userId);

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, displayName: true },
    });
    if (!tenant) {
      throw new NotFoundException(`Tenant ${tenantId} not found`);
    }

    const tenantName = tenant.displayName;

    await this.prisma.$transaction(
      async (tx) => {
        const memberships = await tx.tenantStaffMembership.findMany({
          where: { tenantId },
          select: { userId: true },
        });
        const staffUserIds = [...new Set(memberships.map((m) => m.userId))];

        await tx.appUser.updateMany({
          where: {
            preferredBranch: { tenantId },
          },
          data: { preferredBranchId: null },
        });

        const byTenant = { tenantId };

        await tx.orderItemModifier.deleteMany({ where: byTenant });
        await tx.productionException.deleteMany({ where: byTenant });
        await tx.orderChangeRequest.deleteMany({ where: byTenant });
        await tx.cancellationRequest.deleteMany({ where: byTenant });
        await tx.orderItem.deleteMany({ where: byTenant });
        await tx.order.deleteMany({ where: byTenant });
        await tx.billLine.deleteMany({ where: byTenant });
        await tx.billReopenRequest.deleteMany({ where: byTenant });
        await tx.payment.deleteMany({ where: byTenant });
        await tx.transferReceipt.deleteMany({ where: byTenant });
        await tx.bill.deleteMany({ where: byTenant });
        await tx.billRequest.deleteMany({ where: byTenant });
        await tx.cashDropDispute.deleteMany({ where: byTenant });
        await tx.cashLedgerEntry.deleteMany({ where: byTenant });
        await tx.cashDrop.deleteMany({ where: byTenant });
        await tx.cashierReconciliation.deleteMany({ where: byTenant });
        await tx.cashierFinancialSession.deleteMany({ where: byTenant });
        await tx.tableAssignment.deleteMany({ where: byTenant });
        await tx.tableSession.deleteMany({ where: byTenant });
        await tx.diningTableShiftCoverage.deleteMany({ where: byTenant });
        await tx.diningTable.deleteMany({ where: byTenant });
        await tx.tableLocation.deleteMany({ where: byTenant });
        await tx.notification.deleteMany({ where: byTenant });
        await tx.auditEvent.deleteMany({ where: byTenant });
        await tx.dailyCloseWaiterLine.deleteMany({ where: byTenant });
        await tx.dailyCloseStationLine.deleteMany({ where: byTenant });
        await tx.operationalDailyClose.deleteMany({ where: byTenant });
        await tx.stationStaffAssignment.deleteMany({ where: byTenant });
        await tx.stationFallbackConfiguration.deleteMany({ where: byTenant });
        await tx.preparationStation.deleteMany({ where: byTenant });
        await tx.itemAvailabilityOverride.deleteMany({ where: byTenant });
        await tx.menuItemModifierAssignment.deleteMany({ where: byTenant });
        await tx.menuItem.deleteMany({ where: byTenant });
        await tx.menuCategory.deleteMany({ where: byTenant });
        await tx.menuPeriod.deleteMany({ where: byTenant });
        await tx.menu.deleteMany({ where: byTenant });
        await tx.modifierOption.deleteMany({ where: byTenant });
        await tx.modifierGroup.deleteMany({ where: byTenant });
        await tx.shiftSession.deleteMany({ where: byTenant });
        await tx.shiftAssignment.deleteMany({ where: byTenant });
        await tx.shiftDefinition.deleteMany({ where: byTenant });
        await tx.branchStaffAssignment.deleteMany({ where: byTenant });
        await tx.staffRoleAssignment.deleteMany({ where: byTenant });
        await tx.branchSettings.deleteMany({ where: byTenant });
        await tx.branch.deleteMany({ where: byTenant });
        await tx.tenantStaffMembership.deleteMany({ where: byTenant });
        await tx.tenantSite.deleteMany({ where: byTenant });
        await tx.tenantSettings.deleteMany({ where: byTenant });
        await tx.tenantSubscription.deleteMany({ where: byTenant });
        await tx.tenantEntitlement.deleteMany({ where: byTenant });
        await tx.platformSupportSession.deleteMany({ where: byTenant });
        await tx.idempotencyCommand.deleteMany({ where: byTenant });

        if (staffUserIds.length > 0) {
          const remaining = await tx.tenantStaffMembership.findMany({
            where: { userId: { in: staffUserIds } },
            select: { userId: true },
          });
          const stillMember = new Set(remaining.map((r) => r.userId));

          const platformAdmins = await tx.platformUserRole.findMany({
            where: {
              userId: { in: staffUserIds },
              status: 'ACTIVE',
            },
            select: { userId: true },
          });
          const isPlatformAdmin = new Set(platformAdmins.map((r) => r.userId));

          const orphanUserIds = staffUserIds.filter(
            (id) => !stillMember.has(id) && !isPlatformAdmin.has(id),
          );

          if (orphanUserIds.length > 0) {
            await tx.appUser.deleteMany({
              where: { id: { in: orphanUserIds } },
            });
          }
        }

        await tx.tenant.delete({ where: { id: tenantId } });

        await tx.auditEvent.create({
          data: {
            tenantId: null,
            actorUserId: userId,
            action: 'TENANT_DELETED',
            entityType: 'TENANT',
            entityId: tenantId,
            reason: `Deleted tenant ${tenantName}`,
          },
        });
      },
      { timeout: 120_000, maxWait: 15_000 },
    );

    return { ok: true, deletedTenantId: tenantId };
  }

  async resetTenantTransactions(
    userId: string,
    tenantId: string,
    dto: {
      branchId?: string;
      confirmTenantName: string;
      includeManualFinance?: boolean;
    },
  ) {
    await this.access.verifySuperAdminAccess(userId);

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, displayName: true },
    });
    if (!tenant) {
      throw new NotFoundException(`Tenant ${tenantId} not found`);
    }

    const expectedName = tenant.displayName.trim().toLowerCase();
    const providedName = (dto.confirmTenantName || '').trim().toLowerCase();
    if (!providedName || providedName !== expectedName) {
      throw new BadRequestException(
        `Confirmation name does not match "${tenant.displayName}".`,
      );
    }

    const branchId = dto.branchId?.trim() || undefined;
    let branchName: string | null = null;
    if (branchId) {
      const branch = await this.prisma.branch.findFirst({
        where: { id: branchId, tenantId },
        select: { id: true, name: true },
      });
      if (!branch) {
        throw new NotFoundException(
          `Branch ${branchId} does not belong to tenant ${tenant.displayName}.`,
        );
      }
      branchName = branch.name;
    }

    const scope = branchId ? { tenantId, branchId } : { tenantId };
    const counts: Record<string, number> = {};

    await this.prisma.$transaction(
      async (tx) => {
        counts.orderItemModifiers = (
          await tx.orderItemModifier.deleteMany({
            where: branchId
              ? { tenantId, orderItem: { branchId } }
              : { tenantId },
          })
        ).count;
        counts.productionExceptions = (
          await tx.productionException.deleteMany({ where: scope })
        ).count;
        counts.orderChangeRequests = (
          await tx.orderChangeRequest.deleteMany({ where: scope })
        ).count;
        counts.cancellationRequests = (
          await tx.cancellationRequest.deleteMany({ where: scope })
        ).count;
        counts.billLines = (
          await tx.billLine.deleteMany({
            where: branchId ? { tenantId, bill: { branchId } } : { tenantId },
          })
        ).count;
        counts.billReopenRequests = (
          await tx.billReopenRequest.deleteMany({ where: scope })
        ).count;
        counts.transferReceipts = (
          await tx.transferReceipt.deleteMany({
            where: branchId
              ? { tenantId, payment: { branchId } }
              : { tenantId },
          })
        ).count;
        counts.payments = (
          await tx.payment.deleteMany({ where: scope })
        ).count;
        counts.bills = (await tx.bill.deleteMany({ where: scope })).count;
        counts.billRequests = (
          await tx.billRequest.deleteMany({ where: scope })
        ).count;
        // Material issues Restrict→orders; lines Cascade from issues.
        counts.orderMaterialIssues = (
          await tx.orderMaterialIssue.deleteMany({ where: scope })
        ).count;
        counts.orderItems = (
          await tx.orderItem.deleteMany({ where: scope })
        ).count;
        counts.orders = (await tx.order.deleteMany({ where: scope })).count;
        counts.butcherySales = (
          await tx.butcherySale.deleteMany({ where: scope })
        ).count;
        counts.butcheryCashHandovers = (
          await tx.butcheryCashHandover.deleteMany({ where: scope })
        ).count;
        counts.outsideOrders = (
          await tx.outsideOrder.deleteMany({ where: scope })
        ).count;
        counts.cashDropDisputes = (
          await tx.cashDropDispute.deleteMany({ where: scope })
        ).count;
        counts.cashLedgerEntries = (
          await tx.cashLedgerEntry.deleteMany({ where: scope })
        ).count;
        counts.cashDrops = (
          await tx.cashDrop.deleteMany({ where: scope })
        ).count;
        counts.cashierReconciliations = (
          await tx.cashierReconciliation.deleteMany({ where: scope })
        ).count;
        counts.cashierFinancialSessions = (
          await tx.cashierFinancialSession.deleteMany({ where: scope })
        ).count;
        counts.tableAssignments = (
          await tx.tableAssignment.deleteMany({ where: scope })
        ).count;
        counts.tableSessions = (
          await tx.tableSession.deleteMany({ where: scope })
        ).count;
        counts.roomSessions = (
          await tx.roomSession.deleteMany({ where: scope })
        ).count;

        await tx.diningTable.updateMany({
          where: scope,
          data: { status: 'AVAILABLE' },
        });

        const dailyCloseIds = (
          await tx.operationalDailyClose.findMany({
            where: scope,
            select: { id: true },
          })
        ).map((d) => d.id);
        counts.dailyCloseWaiterLines =
          dailyCloseIds.length > 0
            ? (
                await tx.dailyCloseWaiterLine.deleteMany({
                  where: { tenantId, dailyCloseId: { in: dailyCloseIds } },
                })
              ).count
            : 0;
        counts.dailyCloseStationLines =
          dailyCloseIds.length > 0
            ? (
                await tx.dailyCloseStationLine.deleteMany({
                  where: { tenantId, dailyCloseId: { in: dailyCloseIds } },
                })
              ).count
            : 0;
        counts.operationalDailyCloses = (
          await tx.operationalDailyClose.deleteMany({ where: scope })
        ).count;

        if (dto.includeManualFinance) {
          counts.manualFinanceEntries = (
            await tx.manualFinanceEntry.deleteMany({ where: scope })
          ).count;
        }

        await tx.idempotencyCommand.deleteMany({
          where: { tenantId },
        });
        await tx.notification.deleteMany({ where: scope });

        await tx.auditEvent.create({
          data: {
            tenantId,
            branchId: branchId ?? null,
            actorUserId: userId,
            action: 'TENANT_TRANSACTIONS_RESET',
            entityType: branchId ? 'BRANCH' : 'TENANT',
            entityId: branchId ?? tenantId,
            metadataJson: {
              tenantName: tenant.displayName,
              branchName,
              includeManualFinance: Boolean(dto.includeManualFinance),
              counts,
            },
          },
        });
      },
      { timeout: 120_000, maxWait: 15_000 },
    );

    return {
      reset: true,
      tenantId,
      tenantName: tenant.displayName,
      branchId: branchId ?? null,
      branchName,
      counts,
    };
  }
}
