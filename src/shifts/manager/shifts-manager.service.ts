import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { CaslService } from '../../casl/casl.service';
import {
  CashHandlingOption,
  ManagerForceClockOutDto,
  ManagerForceClockOutResponseDto,
  ManagerForceCloseCashierDrawerDto,
  ManagerForceCloseCashierResponseDto,
} from '../dto/manager-force-clock-out.dto';
import { ShiftsCashService } from '../cash/shifts-cash.service';

@Injectable()
export class ShiftsManagerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identityContext: IdentityContextService,
    private readonly casl: CaslService,
    private readonly cash: ShiftsCashService,
  ) {}

  async managerForceClockOut(
    userId: string,
    dto: ManagerForceClockOutDto,
  ): Promise<ManagerForceClockOutResponseDto> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.branchId || !context.staffMembershipId) {
      throw new ForbiddenException('Branch staff membership required.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Shift',
      'Only managers can force clock-out staff.',
    );

    const session = await this.prisma.shiftSession.findFirst({
      where: {
        id: dto.shiftSessionId,
        branchId: context.branchId,
      },
      include: {
        membership: {
          include: {
            user: { select: { displayName: true } },
          },
        },
        tableSessions: {
          where: {
            closedAt: null,
            status: { not: 'CLOSED' },
          },
          include: {
            table: true,
          },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Shift session not found in this branch.');
    }

    if (session.state !== 'OPEN' || session.clockOutAt) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { shift: 'alreadyClosed' },
        message: 'This shift session is already closed.',
      });
    }

    let targetStaff: any = null;
    let targetShift: any = null;
    if (dto.reassignTablesToMembershipId) {
      targetStaff = await this.prisma.tenantStaffMembership.findFirst({
        where: {
          id: dto.reassignTablesToMembershipId,
          status: 'ACTIVE',
          branchAssignments: {
            some: {
              branchId: context.branchId,
              status: 'ACTIVE',
              releasedAt: null,
            },
          },
        },
        include: { user: { select: { displayName: true } } },
      });
      if (!targetStaff) {
        throw new NotFoundException(
          'Target staff member for table reassignment not found in this branch.',
        );
      }
      targetShift = await this.prisma.shiftSession.findFirst({
        where: {
          staffMembershipId: targetStaff.id,
          branchId: context.branchId,
          state: 'OPEN',
          clockOutAt: null,
        },
        orderBy: { clockInAt: 'desc' },
      });
    }

    const openTables = session.tableSessions;
    if (
      openTables.length > 0 &&
      !dto.reassignTablesToMembershipId &&
      !dto.closeOpenTables
    ) {
      throw new ConflictException({
        status: 409,
        code: 'OPEN_TABLES_ACTION_REQUIRED',
        message: `Shift has ${openTables.length} open tables. Please select a waiter to reassign tables to, or confirm closing them.`,
        openTablesCount: openTables.length,
      });
    }

    const now = new Date();
    const undropped = await this.cash.calculateWaiterUndroppedCash(
      context.branchId,
      session.staffMembershipId,
      session.id,
    );

    return this.prisma.$transaction(async (tx) => {
      let tablesTransferredCount = 0;
      let tablesClosedCount = 0;

      if (dto.reassignTablesToMembershipId && targetStaff) {
        for (const tableSession of openTables) {
          await tx.tableSession.update({
            where: { id: tableSession.id },
            data: {
              primaryWaiterMembershipId: targetStaff.id,
              primaryWaiterShiftSessionId: targetShift
                ? targetShift.id
                : session.id,
              version: { increment: 1 },
            },
          });

          await tx.diningTable.update({
            where: { id: tableSession.tableId },
            data: {
              assignedWaiterMembershipId: targetStaff.id,
              version: { increment: 1 },
            },
          });
          tablesTransferredCount++;
        }
      } else if (dto.closeOpenTables) {
        for (const tableSession of openTables) {
          await tx.tableSession.update({
            where: { id: tableSession.id },
            data: {
              status: 'CLOSED',
              closedAt: now,
              closedByMembershipId: context.staffMembershipId,
              closeReason: `Manager Force Close: ${dto.reason.trim()}`,
              version: { increment: 1 },
            },
          });

          await tx.diningTable.update({
            where: { id: tableSession.tableId },
            data: {
              status: 'AVAILABLE',
              version: { increment: 1 },
            },
          });
          tablesClosedCount++;
        }
      }

      // Cash handling
      let cashHandledAmount = '0.00';
      const cashHandling = dto.cashHandling ?? CashHandlingOption.NONE;

      if (undropped.gt(0)) {
        cashHandledAmount = undropped.toFixed(2);

        if (cashHandling === CashHandlingOption.DROP_TO_SAFE) {
          const drop = await tx.cashDrop.create({
            data: {
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              businessDate: session.businessDate,
              waiterMembershipId: session.staffMembershipId,
              waiterShiftSessionId: session.id,
              declaredAmount: undropped,
              countedAmount: undropped,
              resolutionAmount: undropped,
              status: 'RECEIVED',
              receivedByCashierMembershipId: context.staffMembershipId,
              receivedAt: now,
              currencyCode: 'ETB',
            },
          });

          await tx.cashLedgerEntry.create({
            data: {
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              businessDate: session.businessDate,
              holderType: 'WAITER_SHIFT',
              waiterShiftSessionId: session.id,
              entryType: 'CASH_DROP_OUT',
              amountDelta: undropped.negated(),
              sourceType: 'CASH_DROP',
              sourceId: drop.id,
              createdByMembershipId: context.staffMembershipId,
            },
          });
        } else if (cashHandling === CashHandlingOption.FLAG_AS_SHORTAGE) {
          const drop = await tx.cashDrop.create({
            data: {
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              businessDate: session.businessDate,
              waiterMembershipId: session.staffMembershipId,
              waiterShiftSessionId: session.id,
              declaredAmount: undropped,
              status: 'DISPUTED',
              currencyCode: 'ETB',
              dispute: {
                create: {
                  tenantId: context.tenantId!,
                  branchId: context.branchId!,
                  declaredAmount: undropped,
                  countedAmount: new Prisma.Decimal(0),
                  variance: undropped,
                  cashierComment: `Manager Force Clock-Out: ${dto.reason.trim()} | ${dto.cashNotes || 'Uncollected cash balance flagged as staff shortage'}`,
                  status: 'OPEN',
                },
              },
            },
          });

          await tx.cashLedgerEntry.create({
            data: {
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              businessDate: session.businessDate,
              holderType: 'WAITER_SHIFT',
              waiterShiftSessionId: session.id,
              entryType: 'CASH_DROP_OUT',
              amountDelta: undropped.negated(),
              sourceType: 'CASH_DROP',
              sourceId: drop.id,
              createdByMembershipId: context.staffMembershipId,
            },
          });
        }
      }

      await tx.shiftSession.update({
        where: { id: session.id },
        data: {
          state: 'CLOSED',
          clockOutAt: now,
          version: { increment: 1 },
        },
      });

      await this.cash.closeCashierDrawerIfNeeded(session.id);

      const staffName = session.membership?.user?.displayName || 'Staff';
      await tx.auditEvent.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          actorUserId: String(userId),
          actorStaffMembershipId: context.staffMembershipId,
          action: 'MANAGER_FORCE_CLOCK_OUT',
          entityType: 'SHIFT_SESSION',
          entityId: session.id,
          metadataJson: {
            staffName,
            staffMembershipId: session.staffMembershipId,
            reason: dto.reason.trim(),
            tablesTransferredCount,
            reassignedToStaff: targetStaff?.user?.displayName ?? null,
            tablesClosedCount,
            cashHandledAmount,
            cashHandling,
            cashNotes: dto.cashNotes ?? null,
          },
        },
      });

      return {
        success: true,
        message: `Shift for ${staffName} successfully force-closed.`,
        shiftSessionId: session.id,
        staffName,
        clockOutAt: now,
        tablesTransferredCount,
        tablesClosedCount,
        cashHandledAmount,
        cashHandling,
      };
    });
  }

  async managerForceCloseCashierDrawer(
    userId: string,
    dto: ManagerForceCloseCashierDrawerDto,
  ): Promise<ManagerForceCloseCashierResponseDto> {
    const context = await this.identityContext.getByUserId(userId);
    if (!context.branchId || !context.staffMembershipId) {
      throw new ForbiddenException('Branch staff membership required.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Shift',
      'Only managers can force-close cashier drawers and shifts.',
    );

    const session = await this.prisma.shiftSession.findFirst({
      where: {
        id: dto.shiftSessionId,
        branchId: context.branchId,
      },
      include: {
        membership: {
          include: {
            user: { select: { displayName: true } },
          },
        },
        cashierSession: true,
      },
    });

    if (!session) {
      throw new NotFoundException('Shift session not found in this branch.');
    }

    if (session.state !== 'OPEN' || session.clockOutAt) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { shift: 'alreadyClosed' },
        message: 'This shift session is already closed.',
      });
    }

    const financial =
      session.cashierSession ??
      (await this.prisma.cashierFinancialSession.findFirst({
        where: {
          branchId: context.branchId,
          cashierMembershipId: session.staffMembershipId,
          status: 'OPEN',
        },
      }));

    const now = new Date();
    const staffName = session.membership?.user?.displayName || 'Cashier';

    if (!financial) {
      return this.prisma.$transaction(async (tx) => {
        await tx.shiftSession.update({
          where: { id: session.id },
          data: {
            state: 'CLOSED',
            clockOutAt: now,
            version: { increment: 1 },
          },
        });

        await tx.auditEvent.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            actorStaffMembershipId: context.staffMembershipId,
            action: 'MANAGER_FORCE_CLOCK_OUT_STAFF',
            entityType: 'ShiftSession',
            entityId: session.id,
            metadataJson: {
              staffName,
              staffMembershipId: session.staffMembershipId,
              reason: dto.reason.trim(),
              clockOutAt: now.toISOString(),
            },
          },
        });

        return {
          success: true,
          message: `Shift closed for ${staffName} (no drawer was open).`,
          shiftSessionId: session.id,
          cashierName: staffName,
          drawerStatus: 'CLOSED',
          expectedCash: '0.00',
          countedCash: '0.00',
          variance: '0.00',
          safeDepositAmount: '0.00',
          clockOutAt: now,
        };
      });
    }

    const expected = await this.cash.liveExpectedCash(financial);
    const counted =
      dto.countedCashAmount !== undefined && dto.countedCashAmount !== null
        ? new Prisma.Decimal(dto.countedCashAmount)
        : expected;
    const variance = counted.minus(expected);
    const depositToSafe = dto.depositToSafe !== false;

    return this.prisma.$transaction(async (tx) => {
      // 1. Create or update CashierReconciliation
      const recon = await tx.cashierReconciliation.upsert({
        where: { cashierFinancialSessionId: financial.id },
        create: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: financial.businessDate,
          cashierFinancialSessionId: financial.id,
          expectedCashAmount: expected,
          countedCashAmount: counted,
          varianceAmount: variance,
          cashierComment: `Manager Force Close: ${dto.reason.trim()}${dto.cashNotes ? ` | ${dto.cashNotes.trim()}` : ''}`,
          status: 'APPROVED',
          submittedAt: now,
          reviewedByMembershipId: context.staffMembershipId,
          reviewedAt: now,
          reviewComment: `Manager Force Close: ${dto.reason.trim()}`,
        },
        update: {
          expectedCashAmount: expected,
          countedCashAmount: counted,
          varianceAmount: variance,
          cashierComment: `Manager Force Close: ${dto.reason.trim()}${dto.cashNotes ? ` | ${dto.cashNotes.trim()}` : ''}`,
          status: 'APPROVED',
          reviewedByMembershipId: context.staffMembershipId,
          reviewedAt: now,
          reviewComment: `Manager Force Close: ${dto.reason.trim()}`,
        },
      });

      // 2. Safe drop if requested
      let safeDepositAmount = '0.00';
      if (depositToSafe && counted.gt(0)) {
        safeDepositAmount = counted.toFixed(2);
        await tx.cashLedgerEntry.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            businessDate: financial.businessDate,
            holderType: 'CASHIER_SESSION',
            cashierFinancialSessionId: financial.id,
            entryType: 'SAFE_DROP_OUT',
            amountDelta: counted.negated(),
            sourceType: 'MANAGER_FORCE_CLOSE',
            sourceId: financial.id,
            createdByMembershipId: context.staffMembershipId,
          },
        });
      }

      // 3. Mark CashierFinancialSession as RECONCILED and closed
      await tx.cashierFinancialSession.update({
        where: { id: financial.id },
        data: {
          status: 'RECONCILED',
          closedAt: now,
          version: { increment: 1 },
        },
      });

      // 4. Mark ShiftSession as CLOSED
      await tx.shiftSession.update({
        where: { id: session.id },
        data: {
          state: 'CLOSED',
          clockOutAt: now,
          version: { increment: 1 },
        },
      });

      // 5. Create AuditEvent
      await tx.auditEvent.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          actorStaffMembershipId: context.staffMembershipId,
          action: 'MANAGER_FORCE_CLOSE_CASHIER_DRAWER',
          entityType: 'ShiftSession',
          entityId: session.id,
          metadataJson: {
            cashierMembershipId: session.staffMembershipId,
            cashierName: staffName,
            financialSessionId: financial.id,
            reconciliationId: recon.id,
            reason: dto.reason.trim(),
            expectedCash: expected.toFixed(2),
            countedCash: counted.toFixed(2),
            variance: variance.toFixed(2),
            safeDepositAmount,
            depositToSafe,
            clockOutAt: now.toISOString(),
          },
        },
      });

      return {
        success: true,
        message: `Shift and cashier drawer closed successfully for ${staffName}.`,
        shiftSessionId: session.id,
        cashierName: staffName,
        drawerStatus: 'RECONCILED',
        expectedCash: expected.toFixed(2),
        countedCash: counted.toFixed(2),
        variance: variance.toFixed(2),
        safeDepositAmount,
        clockOutAt: now,
      };
    });
  }
}
