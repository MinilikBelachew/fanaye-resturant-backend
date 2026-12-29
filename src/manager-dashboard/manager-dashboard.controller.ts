import {
  Controller,
  Get,
  Query,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { ManagerDashboardService } from './manager-dashboard.service';
import {
  BranchRevenueResponseDto,
  ManagerDashboardResponseDto,
} from './dto/manager-dashboard-response.dto';

@ApiTags('Manager dashboard')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'manager/dashboard',
  version: '1',
})
export class ManagerDashboardController {
  constructor(
    private readonly managerDashboardService: ManagerDashboardService,
  ) {}

  @Get()
  @ApiQuery({ name: 'businessDate', required: false })
  @ApiQuery({
    name: 'period',
    required: false,
    enum: ['today', 'week', 'month', 'quarter', 'year', 'custom'],
  })
  @ApiQuery({ name: 'fromDate', required: false })
  @ApiQuery({ name: 'toDate', required: false })
  @ApiQuery({
    name: 'scope',
    required: false,
    enum: ['branch', 'all'],
    description: 'Owner can pass all to total every branch',
  })
  @ApiOkResponse({ type: ManagerDashboardResponseDto })
  getDashboard(
    @Request() request,
    @Query('businessDate') businessDate?: string,
    @Query('period') period?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('scope') scope?: string,
  ): Promise<ManagerDashboardResponseDto> {
    return this.managerDashboardService.getDashboard(String(request.user.id), {
      businessDate,
      period,
      fromDate,
      toDate,
      scope,
    });
  }

  @Get('branch-revenue')
  @ApiQuery({
    name: 'period',
    required: false,
    enum: ['month', 'quarter', 'year'],
  })
  @ApiOkResponse({ type: BranchRevenueResponseDto })
  getBranchRevenue(
    @Request() request,
    @Query('period') period?: string,
  ): Promise<BranchRevenueResponseDto> {
    return this.managerDashboardService.getBranchRevenue(
      String(request.user.id),
      period,
    );
  }

  @Get('export')
  @ApiQuery({ name: 'businessDate', required: false })
  @ApiQuery({
    name: 'period',
    required: false,
    enum: ['today', 'week', 'month', 'quarter', 'year', 'custom'],
  })
  @ApiQuery({ name: 'fromDate', required: false })
  @ApiQuery({ name: 'toDate', required: false })
  @ApiQuery({ name: 'scope', required: false, enum: ['branch', 'all'] })
  @ApiQuery({ name: 'branchId', required: false })
  @ApiQuery({ name: 'waiterId', required: false })
  @ApiQuery({ name: 'source', required: false })
  @ApiQuery({ name: 'status', required: false })
  exportReport(
    @Request() request,
    @Query('businessDate') businessDate?: string,
    @Query('period') period?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('scope') scope?: string,
    @Query('branchId') branchId?: string,
    @Query('waiterId') waiterId?: string,
    @Query('source') source?: string,
    @Query('status') status?: string,
  ) {
    return this.managerDashboardService.exportReport(String(request.user.id), {
      businessDate,
      period,
      fromDate,
      toDate,
      scope,
      branchId,
      waiterId,
      source,
      status,
    });
  }

  @Get('export/pdf')
  exportReportPdf(
    @Request() req,
    @Res() res: Response,
    @Query('businessDate') businessDate?: string,
    @Query('period') period?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('scope') scope?: string,
    @Query('branchId') branchId?: string,
    @Query('waiterId') waiterId?: string,
    @Query('source') source?: string,
    @Query('status') status?: string,
    @Query('sections') sections?: string,
    @Query('calendar') calendar?: string,
    @Query('locale') locale?: string,
    @Query('audience') audience?: string,
  ) {
    return this.managerDashboardService.streamDashboardPdf(
      String(req.user.id),
      {
        businessDate,
        period,
        fromDate,
        toDate,
        scope,
        branchId,
        waiterId,
        source,
        status,
        sections,
        calendar,
        locale,
        audience,
      },
      res,
    );
  }
}
