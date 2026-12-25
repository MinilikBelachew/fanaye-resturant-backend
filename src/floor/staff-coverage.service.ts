import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import {
  CreateAdminStaffDto,
  CreateShiftDefinitionDto,
  ResetAdminStaffPasswordDto,
  ResetAdminStaffPinDto,
  SetWaiterTableCoverageDto,
  UpdateAdminStaffDto,
  UpdateShiftDefinitionDto,
} from './dto/staff-coverage.dto';
import {
  AdminShiftDefinitionListResponseDto,
  AdminShiftDefinitionResponseDto,
  AdminShiftFloorResponseDto,
  AdminStaffDetailResponseDto,
  AdminStaffListResponseDto,
  AdminStaffMemberResponseDto,
  AdminWaiterCoverageResponseDto,
} from './dto/staff-coverage-response.dto';
import { StaffCoverageAccessService } from './staff-coverage/access/staff-coverage-access.service';
import { StaffCoverageReadsService } from './staff-coverage/reads/staff-coverage-reads.service';
import { StaffCoverageShiftsService } from './staff-coverage/shifts/staff-coverage-shifts.service';
import { StaffCoverageStaffService } from './staff-coverage/staff/staff-coverage-staff.service';
import { StaffCoverageTablesService } from './staff-coverage/tables/staff-coverage-tables.service';

@Injectable()
export class StaffCoverageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly access: StaffCoverageAccessService,
    private readonly reads: StaffCoverageReadsService,
    private readonly staff: StaffCoverageStaffService,
    private readonly shifts: StaffCoverageShiftsService,
    private readonly tables: StaffCoverageTablesService,
  ) {}

  async listStaff(
    userId: string,
    opts?: {
      scope?: string;
      branchId?: string;
      page?: number;
      limit?: number;
      search?: string;
      roleGroup?: string;
    },
  ): Promise<AdminStaffListResponseDto> {
    return this.reads.listStaff(userId, opts);
  }

  async getStaffDetail(
    userId: string,
    membershipId: string,
  ): Promise<AdminStaffDetailResponseDto> {
    return this.reads.getStaffDetail(userId, membershipId);
  }

  async createStaff(
    userId: string,
    dto: CreateAdminStaffDto,
  ): Promise<AdminStaffMemberResponseDto> {
    return this.staff.createStaff(userId, dto);
  }

  async updateStaff(
    userId: string,
    membershipId: string,
    dto: UpdateAdminStaffDto,
  ): Promise<AdminStaffMemberResponseDto> {
    return this.staff.updateStaff(userId, membershipId, dto);
  }

  async deleteStaff(
    userId: string,
    membershipId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.staff.deleteStaff(userId, membershipId);
  }

  async resetStaffPin(
    userId: string,
    membershipId: string,
    dto: ResetAdminStaffPinDto,
  ): Promise<AdminStaffMemberResponseDto> {
    return this.staff.resetStaffPin(userId, membershipId, dto);
  }

  async resetStaffPassword(
    userId: string,
    membershipId: string,
    dto: ResetAdminStaffPasswordDto,
  ): Promise<AdminStaffMemberResponseDto> {
    return this.staff.resetStaffPassword(userId, membershipId, dto);
  }

  async listShifts(
    userId: string,
  ): Promise<AdminShiftDefinitionListResponseDto> {
    return this.reads.listShifts(userId);
  }

  async shiftFloor(
    userId: string,
    shiftDefinitionId: string,
    dayCode?: string,
  ): Promise<AdminShiftFloorResponseDto> {
    return this.reads.shiftFloor(userId, shiftDefinitionId, dayCode);
  }

  async createShift(
    userId: string,
    dto: CreateShiftDefinitionDto,
  ): Promise<AdminShiftDefinitionResponseDto> {
    return this.shifts.createShift(userId, dto);
  }

  async updateShift(
    userId: string,
    shiftId: string,
    dto: UpdateShiftDefinitionDto,
  ): Promise<AdminShiftDefinitionResponseDto> {
    return this.shifts.updateShift(userId, shiftId, dto);
  }

  async deleteShift(
    userId: string,
    shiftId: string,
  ): Promise<{ success: boolean }> {
    return this.shifts.deleteShift(userId, shiftId);
  }

  async setWaiterCoverage(
    userId: string,
    waiterMembershipId: string,
    dto: SetWaiterTableCoverageDto,
  ): Promise<AdminWaiterCoverageResponseDto> {
    return this.tables.setWaiterCoverage(userId, waiterMembershipId, dto);
  }
}
