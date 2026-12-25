import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { SetWaiterTableCoverageDto } from '../../dto/staff-coverage.dto';
import { AdminWaiterCoverageResponseDto } from '../../dto/staff-coverage-response.dto';
import { StaffCoverageAccessService } from '../access/staff-coverage-access.service';
import { WEEKDAY_ORDER } from '../shared/staff-coverage-constants';

@Injectable()
export class StaffCoverageTablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StaffCoverageAccessService,
  ) {}

  async setWaiterCoverage(
    userId: string,
    waiterMembershipId: string,
    dto: SetWaiterTableCoverageDto,
  ): Promise<AdminWaiterCoverageResponseDto> {
    const context = await this.access.requireCoverageActor(userId);
    const workingBranchId = await this.access.resolveMembershipBranchId(
      context,
      waiterMembershipId,
    );
    await this.access.requireWaiter(context, waiterMembershipId, workingBranchId);

    const shift = await this.prisma.shiftDefinition.findFirst({
      where: {
        id: dto.shiftDefinitionId,
        branchId: workingBranchId,
        status: 'ACTIVE',
      },
    });
    if (!shift) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { shiftDefinitionId: 'invalid' },
      });
    }

    const uniqueTableIds = [...new Set(dto.tableIds)];
    if (uniqueTableIds.length > 0) {
      const tables = await this.prisma.diningTable.findMany({
        where: {
          id: { in: uniqueTableIds },
          branchId: workingBranchId,
          archivedAt: null,
        },
        select: { id: true },
      });
      if (tables.length !== uniqueTableIds.length) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { tableIds: 'invalid' },
        });
      }
    }

    // Resolve which day(s) this coverage applies to
    let targetDays: string[] = [];
    if (dto.applyToAllDays || !dto.dayCode) {
      // Find waiter's scheduled days for this shift if any, otherwise all working days
      const scheduledDays = await this.prisma.staffDayShift.findMany({
        where: {
          staffMembershipId: waiterMembershipId,
          shiftDefinitionId: shift.id,
        },
        select: { dayCode: true },
      });
      if (scheduledDays.length > 0) {
        targetDays = scheduledDays.map((d) => d.dayCode);
      } else {
        targetDays = [...WEEKDAY_ORDER];
      }
    } else {
      targetDays = [dto.dayCode];
    }

    await this.prisma.$transaction(async (tx) => {
      // Clear this waiter's previous rows for the shift on the target days
      await tx.diningTableShiftCoverage.deleteMany({
        where: {
          branchId: workingBranchId,
          shiftDefinitionId: shift.id,
          waiterMembershipId,
          dayCode: { in: targetDays },
        },
      });

      // Clear other waiters from these tables for this shift on these days
      if (uniqueTableIds.length > 0) {
        await tx.diningTableShiftCoverage.deleteMany({
          where: {
            branchId: workingBranchId,
            shiftDefinitionId: shift.id,
            diningTableId: { in: uniqueTableIds },
            dayCode: { in: targetDays },
          },
        });
        const records: Prisma.DiningTableShiftCoverageCreateManyInput[] = [];
        for (const dayCode of targetDays) {
          for (const diningTableId of uniqueTableIds) {
            records.push({
              tenantId: context.tenantId!,
              branchId: workingBranchId,
              diningTableId,
              shiftDefinitionId: shift.id,
              waiterMembershipId,
              dayCode,
            });
          }
        }
        await tx.diningTableShiftCoverage.createMany({
          data: records,
        });
      }
    });

    return {
      waiterMembershipId,
      shiftDefinitionId: shift.id,
      dayCode: dto.dayCode,
      tableIds: uniqueTableIds,
    };
  }
}
