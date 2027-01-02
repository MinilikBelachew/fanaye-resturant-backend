import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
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
        await tx.talentProfile.updateMany({
          where: { hiredByTenantId: tenantId },
          data: { hiredByTenantId: null },
        });

        const byTenant = { tenantId };

        // Tier 1: Leaf tenant records (including children of orders, rooms, inventory, menu, HR)
        await tx.butcherTicket.deleteMany({ where: byTenant });
        await tx.butcheryCashHandover.deleteMany({ where: byTenant });
        await tx.butcherySale.deleteMany({ where: byTenant });
        await tx.orderMaterialIssueLine.deleteMany({ where: byTenant });
        await tx.orderMaterialIssue.deleteMany({ where: byTenant });
        await tx.orderItemModifier.deleteMany({ where: byTenant });
        await tx.productionException.deleteMany({ where: byTenant });
        await tx.orderChangeRequest.deleteMany({ where: byTenant });
        await tx.cancellationRequest.deleteMany({ where: byTenant });
        await tx.customerFeedback.deleteMany({ where: byTenant });
        await tx.marketingCampaign.deleteMany({ where: byTenant });
        await tx.talentHireRequest.deleteMany({ where: byTenant });
        await tx.inventoryLedgerEntry.deleteMany({ where: byTenant });
        await tx.inventoryCountLine.deleteMany({ where: byTenant });
        await tx.inventoryTransferLine.deleteMany({
          where: { transfer: byTenant },
        });
        await tx.inventorySupplyRequestLine.deleteMany({
          where: { supplyRequest: byTenant },
        });
        await tx.inventoryPurchaseHandoverLine.deleteMany({
          where: { handover: byTenant },
        });
        await tx.inventoryProductionInput.deleteMany({
          where: { batch: byTenant },
        });
        await tx.inventoryStockBalance.deleteMany({
          where: {
            OR: [
              byTenant,
              { branch: byTenant },
              { location: byTenant },
            ],
          },
        });
        await tx.inventoryMaterialBalance.deleteMany({
          where: {
            OR: [
              byTenant,
              { branch: byTenant },
              { location: byTenant },
            ],
          },
        });
        await tx.inventoryYieldTest.deleteMany({ where: byTenant });
        await tx.menuItemRecipeLine.deleteMany({ where: byTenant });
        await tx.itemAvailabilityOverride.deleteMany({ where: byTenant });
        await tx.menuItemModifierAssignment.deleteMany({ where: byTenant });
        await tx.menuItemPeriodAssignment.deleteMany({
          where: { item: byTenant },
        });
        await tx.menuPriceRuleTarget.deleteMany({ where: byTenant });
        await tx.modifierOption.deleteMany({ where: byTenant });
        await tx.roomFolioCharge.deleteMany({ where: byTenant });
        await tx.roomCashHandover.deleteMany({ where: byTenant });
        await tx.roomFloorCoverage.deleteMany({ where: byTenant });
        await tx.roomStayPayment.deleteMany({ where: byTenant });
        await tx.stayMealEntitlement.deleteMany({ where: byTenant });
        await tx.billLine.deleteMany({ where: byTenant });
        await tx.billReopenRequest.deleteMany({ where: byTenant });
        await tx.transferReceipt.deleteMany({ where: byTenant });
        await tx.cashDropDispute.deleteMany({ where: byTenant });
        await tx.cashLedgerEntry.deleteMany({ where: byTenant });
        await tx.cashierReconciliation.deleteMany({ where: byTenant });
        await tx.dailyCloseWaiterLine.deleteMany({ where: byTenant });
        await tx.dailyCloseStationLine.deleteMany({ where: byTenant });
        await tx.tableAssignment.deleteMany({ where: byTenant });
        await tx.diningTableShiftCoverage.deleteMany({ where: byTenant });
        await tx.manualFinanceEntry.deleteMany({ where: byTenant });
        await tx.staffAdvance.deleteMany({ where: byTenant });
        await tx.staffDayShift.deleteMany({ where: byTenant });
        await tx.staffLeaveBalance.deleteMany({ where: byTenant });
        await tx.staffLeaveRequest.deleteMany({ where: byTenant });
        await tx.stationStaffAssignment.deleteMany({ where: byTenant });
        await tx.stationFallbackConfiguration.deleteMany({ where: byTenant });
        await tx.branchStaffAssignment.deleteMany({ where: byTenant });
        await tx.staffRoleAssignment.deleteMany({ where: byTenant });
        await tx.customerVisitLog.deleteMany({ where: byTenant });
        await tx.staffBiometricProfile.deleteMany({ where: byTenant });
        await tx.notification.deleteMany({ where: byTenant });
        await tx.auditEvent.deleteMany({ where: byTenant });
        await tx.syncOutbox.deleteMany({ where: byTenant });
        await tx.platformSupportSession.deleteMany({ where: byTenant });
        await tx.idempotencyCommand.deleteMany({ where: byTenant });
        await tx.tenantSite.deleteMany({ where: byTenant });
        await tx.tenantSettings.deleteMany({ where: byTenant });
        await tx.branchSettings.deleteMany({ where: byTenant });
        await tx.tenantSubscription.deleteMany({ where: byTenant });
        await tx.tenantEntitlement.deleteMany({ where: byTenant });
        await tx.inventoryUnitConversion.deleteMany({ where: byTenant });
        await tx.inventoryUnit.deleteMany({ where: byTenant });

        // Tier 2
        await tx.cashDrop.deleteMany({ where: byTenant });
        await tx.payment.deleteMany({ where: byTenant });
        await tx.orderItem.deleteMany({ where: byTenant });
        await tx.operationalDailyClose.deleteMany({ where: byTenant });
        await tx.inventoryCountSession.deleteMany({ where: byTenant });
        await tx.inventoryMaterial.deleteMany({ where: byTenant });
        await tx.inventoryProductionBatch.deleteMany({ where: byTenant });
        await tx.inventoryPurchaseHandover.deleteMany({ where: byTenant });
        await tx.inventoryTransfer.deleteMany({ where: byTenant });
        await tx.financeCategory.deleteMany({ where: byTenant });
        await tx.payrollLine.deleteMany({ where: byTenant });
        await tx.leaveType.deleteMany({ where: byTenant });
        await tx.menuPeriod.deleteMany({ where: byTenant });
        await tx.modifierGroup.deleteMany({ where: byTenant });
        await tx.customerBiometricProfile.deleteMany({ where: byTenant });

        // Tier 3
        await tx.bill.deleteMany({ where: byTenant });
        await tx.billRequest.deleteMany({ where: byTenant });
        await tx.order.deleteMany({ where: byTenant });
        await tx.cashierFinancialSession.deleteMany({ where: byTenant });
        await tx.driver.deleteMany({ where: byTenant });
        await tx.inventoryIngredient.deleteMany({ where: byTenant });
        await tx.inventoryPushDrop.deleteMany({ where: byTenant });
        await tx.inventorySupplyRequest.deleteMany({ where: byTenant });
        await tx.vendor.deleteMany({ where: byTenant });
        await tx.menuItem.deleteMany({ where: byTenant });
        await tx.menuPriceRule.deleteMany({ where: byTenant });
        await tx.payrollRun.deleteMany({ where: byTenant });

        // Tier 4
        await tx.inventoryCategory.deleteMany({ where: byTenant });
        await tx.inventoryLocation.deleteMany({ where: byTenant });
        await tx.menuCategory.deleteMany({ where: byTenant });
        await tx.outsideOrder.deleteMany({ where: byTenant });
        await tx.roomSession.deleteMany({ where: byTenant });
        await tx.tableSession.deleteMany({ where: byTenant });

        // Tier 5
        await tx.diningTable.deleteMany({ where: byTenant });
        await tx.menu.deleteMany({ where: byTenant });
        await tx.preparationStation.deleteMany({ where: byTenant });
        await tx.roomStay.deleteMany({ where: byTenant });
        await tx.shiftSession.deleteMany({ where: byTenant });

        // Tier 6
        await tx.hotelRoom.deleteMany({ where: byTenant });
        await tx.shiftAssignment.deleteMany({ where: byTenant });
        await tx.tableLocation.deleteMany({ where: byTenant });

        // Tier 7
        await tx.shiftDefinition.deleteMany({ where: byTenant });
        await tx.tenantStaffMembership.deleteMany({ where: byTenant });

        // Tier 8
        await tx.branch.deleteMany({ where: byTenant });

        if (staffUserIds.length > 0) {
          const [
            remaining,
            platformAdmins,
            supportUsers,
            campaignUsers,
            talentRequestUsers,
            idempotencyUsers,
          ] = await Promise.all([
            tx.tenantStaffMembership.findMany({
              where: { userId: { in: staffUserIds } },
              select: { userId: true },
            }),
            tx.platformUserRole.findMany({
              where: { userId: { in: staffUserIds }, status: 'ACTIVE' },
              select: { userId: true },
            }),
            tx.platformSupportSession.findMany({
              where: { platformUserId: { in: staffUserIds } },
              select: { platformUserId: true },
            }),
            tx.marketingCampaign.findMany({
              where: { requestedById: { in: staffUserIds } },
              select: { requestedById: true },
            }),
            tx.talentHireRequest.findMany({
              where: { requestedById: { in: staffUserIds } },
              select: { requestedById: true },
            }),
            tx.idempotencyCommand.findMany({
              where: { actorUserId: { in: staffUserIds } },
              select: { actorUserId: true },
            }),
          ]);

          const blocked = new Set([
            ...remaining.map((r) => r.userId),
            ...platformAdmins.map((r) => r.userId),
            ...supportUsers.map((r) => r.platformUserId),
            ...campaignUsers.map((r) => r.requestedById),
            ...talentRequestUsers.map((r) => r.requestedById),
            ...idempotencyUsers.map((r) => r.actorUserId),
          ]);

          const orphanUserIds = staffUserIds.filter((id) => !blocked.has(id));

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

  async resetBranchInventory(
    userId: string,
    tenantId: string,
    dto: {
      branchId: string;
      confirmTenantName: string;
      resetStock?: boolean;
      resetHistory?: boolean;
    },
  ) {
    await this.access.verifySuperAdminAccess(userId);

    const resetStock = Boolean(dto.resetStock);
    const resetHistory = Boolean(dto.resetHistory);
    if (!resetStock && !resetHistory) {
      throw new BadRequestException(
        'Select stock reset, history reset, or both.',
      );
    }

    const branchId = dto.branchId?.trim();
    if (!branchId) {
      throw new BadRequestException('Select one branch to reset.');
    }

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

    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, tenantId },
      select: { id: true, name: true },
    });
    if (!branch) {
      throw new NotFoundException(
        `Branch ${branchId} does not belong to tenant ${tenant.displayName}.`,
      );
    }

    const branchScope = {
      tenantId,
      OR: [{ branchId }, { location: { branchId } }],
    };

    let deletedLedger = 0;
    let deletedCounts = 0;
    let resetBalanceCount = 0;
    let previousStockValue = new Prisma.Decimal(0);

    await this.prisma.$transaction(
      async (tx) => {
        if (resetHistory) {
          deletedLedger = (
            await tx.inventoryLedgerEntry.deleteMany({
              where: {
                ...branchScope,
                entryType: { in: [...BRANCH_INVENTORY_HISTORY_TYPES] },
              },
            })
          ).count;
          deletedCounts = (
            await tx.inventoryCountSession.deleteMany({
              where: { tenantId, branchId },
            })
          ).count;
        }

        if (resetStock) {
          const balances = await tx.inventoryStockBalance.findMany({
            where: {
              ...branchScope,
              onHandQty: { not: 0 },
            },
            include: { ingredient: { select: { unitCost: true } } },
          });

          for (const row of balances) {
            const onHand = new Prisma.Decimal(row.onHandQty);
            if (onHand.isZero()) continue;
            const unitCost = Number(row.ingredient.unitCost ?? 0);
            previousStockValue = previousStockValue.plus(onHand.mul(unitCost));
            await tx.inventoryStockBalance.update({
              where: { id: row.id },
              data: { onHandQty: 0 },
            });
            await tx.inventoryLedgerEntry.create({
              data: {
                tenantId,
                branchId: row.branchId ?? branchId,
                locationId: row.locationId,
                ingredientId: row.ingredientId,
                entryType: 'STOCK_RESET',
                quantityDelta: onHand.negated(),
                unitCostSnapshot: unitCost,
                note: 'Branch stock reset',
              },
            });
            resetBalanceCount += 1;
          }
        }

        await tx.auditEvent.create({
          data: {
            tenantId,
            branchId,
            actorUserId: userId,
            action: 'BRANCH_INVENTORY_RESET',
            entityType: 'BRANCH',
            entityId: branchId,
            metadataJson: {
              tenantName: tenant.displayName,
              branchName: branch.name,
              resetStock,
              resetHistory,
              deletedLedger,
              deletedCounts,
              resetBalanceCount,
              previousStockValueEtb: previousStockValue
                .toDecimalPlaces(2)
                .toFixed(2),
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
      branchId,
      branchName: branch.name,
      resetStock,
      resetHistory,
      deletedLedger,
      deletedCounts,
      resetBalanceCount,
      previousStockValueEtb: previousStockValue.toDecimalPlaces(2).toFixed(2),
      stockValueEtb: resetStock ? '0.00' : null,
    };
  }
}

const BRANCH_INVENTORY_HISTORY_TYPES = [
  'RECEIVE',
  'OPENING',
  'SALE_DEPLETE',
  'REVERSAL',
  'SALE_DEPLETE_REVERSAL',
  'WASTE',
  'WASTE_REVERSAL',
  'YIELD_TRIM',
  'COUNT_ADJUST',
  'FOOD_LOG',
  'STOCK_RESET',
] as const;
