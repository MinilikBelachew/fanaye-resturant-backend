import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { StaffCoverageService } from './staff-coverage.service';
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

@ApiTags('Staff coverage admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'admin',
  version: '1',
})
export class StaffCoverageController {
  constructor(private readonly staff: StaffCoverageService) {}

  @Get('staff')
  @ApiQuery({
    name: 'scope',
    required: false,
    enum: ['branch', 'all'],
    description: 'Owner can pass all to list every branch',
  })
  @ApiQuery({
    name: 'branchId',
    required: false,
    description: 'Owner can filter to one branch',
  })
  @ApiOkResponse({ type: AdminStaffListResponseDto })
  listStaff(
    @Request() request,
    @Query('scope') scope?: string,
    @Query('branchId') branchId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('roleGroup') roleGroup?: string,
  ): Promise<AdminStaffListResponseDto> {
    return this.staff.listStaff(String(request.user.id), {
      scope,
      branchId,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
      search,
      roleGroup,
    });
  }

  @Get('staff/:membershipId/detail')
  @ApiOkResponse({ type: AdminStaffDetailResponseDto })
  staffDetail(
    @Request() request,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
  ): Promise<AdminStaffDetailResponseDto> {
    return this.staff.getStaffDetail(String(request.user.id), membershipId);
  }

  @Post('staff')
  @ApiOkResponse({ type: AdminStaffMemberResponseDto })
  @HttpCode(HttpStatus.OK)
  createStaff(
    @Request() request,
    @Body() dto: CreateAdminStaffDto,
  ): Promise<AdminStaffMemberResponseDto> {
    return this.staff.createStaff(String(request.user.id), dto);
  }

  @Patch('staff/:membershipId')
  @ApiOkResponse({ type: AdminStaffMemberResponseDto })
  updateStaff(
    @Request() request,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Body() dto: UpdateAdminStaffDto,
  ): Promise<AdminStaffMemberResponseDto> {
    return this.staff.updateStaff(String(request.user.id), membershipId, dto);
  }

  @Delete('staff/:membershipId')
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        message: { type: 'string' },
      },
    },
  })
  deleteStaff(
    @Request() request,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.staff.deleteStaff(String(request.user.id), membershipId);
  }

  @Post('staff/:membershipId/reset-pin')
  @ApiOkResponse({ type: AdminStaffMemberResponseDto })
  @HttpCode(HttpStatus.OK)
  resetStaffPin(
    @Request() request,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Body() dto: ResetAdminStaffPinDto,
  ): Promise<AdminStaffMemberResponseDto> {
    return this.staff.resetStaffPin(String(request.user.id), membershipId, dto);
  }

  @Post('staff/:membershipId/reset-password')
  @ApiOkResponse({ type: AdminStaffMemberResponseDto })
  @HttpCode(HttpStatus.OK)
  resetStaffPassword(
    @Request() request,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Body() dto: ResetAdminStaffPasswordDto,
  ): Promise<AdminStaffMemberResponseDto> {
    return this.staff.resetStaffPassword(
      String(request.user.id),
      membershipId,
      dto,
    );
  }

  @Get('shift-definitions')
  @ApiOkResponse({ type: AdminShiftDefinitionListResponseDto })
  listShifts(@Request() request): Promise<AdminShiftDefinitionListResponseDto> {
    return this.staff.listShifts(String(request.user.id));
  }

  @Get('shift-definitions/:id/floor')
  @ApiQuery({ name: 'dayCode', required: false, type: String })
  @ApiOkResponse({ type: AdminShiftFloorResponseDto })
  shiftFloor(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('dayCode') dayCode?: string,
  ): Promise<AdminShiftFloorResponseDto> {
    return this.staff.shiftFloor(String(request.user.id), id, dayCode);
  }

  @Post('shift-definitions')
  @ApiOkResponse({ type: AdminShiftDefinitionResponseDto })
  @HttpCode(HttpStatus.OK)
  createShift(
    @Request() request,
    @Body() dto: CreateShiftDefinitionDto,
  ): Promise<AdminShiftDefinitionResponseDto> {
    return this.staff.createShift(String(request.user.id), dto);
  }

  @Patch('shift-definitions/:id')
  @ApiOkResponse({ type: AdminShiftDefinitionResponseDto })
  updateShift(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateShiftDefinitionDto,
  ): Promise<AdminShiftDefinitionResponseDto> {
    return this.staff.updateShift(String(request.user.id), id, dto);
  }

  @Delete('shift-definitions/:id')
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: { success: { type: 'boolean' } },
    },
  })
  deleteShift(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ success: boolean }> {
    return this.staff.deleteShift(String(request.user.id), id);
  }

  @Put('staff/:membershipId/table-coverage')
  @ApiOkResponse({ type: AdminWaiterCoverageResponseDto })
  setCoverage(
    @Request() request,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Body() dto: SetWaiterTableCoverageDto,
  ): Promise<AdminWaiterCoverageResponseDto> {
    return this.staff.setWaiterCoverage(
      String(request.user.id),
      membershipId,
      dto,
    );
  }
}
