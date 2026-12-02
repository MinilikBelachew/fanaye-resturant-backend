import { Controller, Get, Query, Request, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { FbReportResponseDto } from './dto/fb-report.dto';
import { ManagerReportsResponseDto } from './dto/manager-reports-response.dto';
import { ManagerReportsService } from './manager-reports.service';

@ApiTags('Manager reports')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'manager/reports',
  version: '1',
})
export class ManagerReportsController {
  constructor(private readonly reports: ManagerReportsService) {}

  @Get()
  @ApiQuery({
    name: 'period',
    required: false,
    enum: ['day', 'week', 'month'],
  })
  @ApiQuery({
    name: 'section',
    required: false,
    enum: ['all', 'waiters', 'cancels', 'inventory', 'cash', 'stations'],
  })
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiOkResponse({ type: ManagerReportsResponseDto })
  getReports(
    @Request() request,
    @Query('period') period?: string,
    @Query('section') section?: string,
    @Query('from') fromDate?: string,
    @Query('to') toDate?: string,
  ): Promise<ManagerReportsResponseDto> {
    return this.reports.getReports(
      String(request.user.id),
      period,
      section,
      fromDate,
      toDate,
    );
  }

  @Get('fb')
  @ApiQuery({
    name: 'period',
    required: false,
    enum: ['day', 'week', 'month'],
  })
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiOkResponse({ type: FbReportResponseDto })
  getFbReport(
    @Request() request,
    @Query('period') period?: string,
    @Query('from') fromDate?: string,
    @Query('to') toDate?: string,
  ): Promise<FbReportResponseDto> {
    return this.reports.getFbReport(
      String(request.user.id),
      period,
      fromDate,
      toDate,
    );
  }

  @Get('payments')
  @ApiQuery({
    name: 'period',
    required: false,
    enum: ['day', 'week', 'month'],
  })
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiQuery({ name: 'channel', required: false, type: String })
  @ApiQuery({ name: 'waiterId', required: false, type: String })
  @ApiQuery({ name: 'onlyExtra', required: false, type: Boolean })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  getPaymentDetails(
    @Request() request,
    @Query('period') period?: string,
    @Query('from') fromDate?: string,
    @Query('to') toDate?: string,
    @Query('channel') channel?: string,
    @Query('waiterId') waiterId?: string,
    @Query('onlyExtra') onlyExtra?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.reports.getPaymentDetails(String(request.user.id), {
      period,
      from: fromDate,
      to: toDate,
      channel,
      waiterId,
      onlyExtra: onlyExtra === 'true',
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }
}
