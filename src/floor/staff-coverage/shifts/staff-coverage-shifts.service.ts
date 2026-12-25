import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import {
  CreateShiftDefinitionDto,
  UpdateShiftDefinitionDto,
} from '../../dto/staff-coverage.dto';
import { AdminShiftDefinitionResponseDto } from '../../dto/staff-coverage-response.dto';
import { StaffCoverageAccessService } from '../access/staff-coverage-access.service';
import { timeToDate, toShiftDto } from '../shared/staff-coverage-format';

@Injectable()
export class StaffCoverageShiftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StaffCoverageAccessService,
  ) {}

  async createShift(
    userId: string,
    dto: CreateShiftDefinitionDto,
  ): Promise<AdminShiftDefinitionResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const created = await this.prisma.shiftDefinition.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        name: dto.name.trim(),
        startLocalTime: timeToDate(dto.startLocalTime),
        endLocalTime: timeToDate(dto.endLocalTime),
        graceMinutes: dto.graceMinutes ?? 15,
        status: 'ACTIVE',
      },
    });
    return { data: toShiftDto(created) };
  }

  async updateShift(
    userId: string,
    shiftId: string,
    dto: UpdateShiftDefinitionDto,
  ): Promise<AdminShiftDefinitionResponseDto> {
    const context = await this.access.requireAdmin(userId);
    const existing = await this.prisma.shiftDefinition.findFirst({
      where: { id: shiftId, branchId: context.branchId! },
    });
    if (!existing) {
      throw new NotFoundException('Shift not found.');
    }
    // Always write provided times through timeToDate so HH:mm:ss from browsers
    // is normalized and Prisma persists a fresh TIME value.
    const updated = await this.prisma.shiftDefinition.update({
      where: { id: existing.id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.startLocalTime !== undefined
          ? { startLocalTime: timeToDate(dto.startLocalTime) }
          : {}),
        ...(dto.endLocalTime !== undefined
          ? { endLocalTime: timeToDate(dto.endLocalTime) }
          : {}),
        ...(dto.graceMinutes !== undefined
          ? { graceMinutes: dto.graceMinutes }
          : {}),
      },
    });
    return { data: toShiftDto(updated) };
  }

  async deleteShift(
    userId: string,
    shiftId: string,
  ): Promise<{ success: boolean }> {
    const context = await this.access.requireAdmin(userId);
    const existing = await this.prisma.shiftDefinition.findFirst({
      where: { id: shiftId, branchId: context.branchId! },
    });
    if (!existing) {
      throw new NotFoundException('Shift not found.');
    }
    await this.prisma.diningTableShiftCoverage.deleteMany({
      where: { shiftDefinitionId: existing.id },
    });
    await this.prisma.shiftDefinition.delete({
      where: { id: existing.id },
    });
    return { success: true };
  }
}
