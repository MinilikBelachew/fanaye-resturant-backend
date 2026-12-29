import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  CreatePayrollRunDto,
  CreateStaffAdvanceDto,
  DistributeTipPoolDto,
  HandlePayrollAbsenceDto,
  MarkPayrollPaidDto,
  PrepareDuePayrollDto,
  TogglePayrollAdvanceDto,
  TogglePayrollShortageDto,
  UpdatePayrollLineDto,
  UpdatePayrollSettingsDto,
} from './dto/payroll.dto';
import { PayrollAdjustmentsService } from './payroll-adjustments.service';
import { PayrollService } from './payroll.service';

@ApiTags('Payroll')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({ path: 'admin/payroll', version: '1' })
export class PayrollController {
  constructor(
    private readonly payroll: PayrollService,
    private readonly adjustments: PayrollAdjustmentsService,
  ) {}

  @Get('settings')
  getSettings(@Request() req, @Query('branchId') branchId?: string) {
    return this.payroll.getSettings(String(req.user.id), branchId);
  }

  @Patch('settings')
  updateSettings(@Request() req, @Body() dto: UpdatePayrollSettingsDto) {
    return this.payroll.updateSettings(String(req.user.id), dto);
  }

  @Get('advances')
  listAdvances(
    @Request() req,
    @Query('branchId') branchId?: string,
    @Query('membershipId') membershipId?: string,
    @Query('status') status?: string,
  ) {
    return this.adjustments.listAdvances(String(req.user.id), {
      branchId,
      membershipId,
      status,
    });
  }

  @Post('advances')
  createAdvance(@Request() req, @Body() dto: CreateStaffAdvanceDto) {
    return this.adjustments.createAdvance(String(req.user.id), dto);
  }

  @Post('advances/:advanceId/cancel')
  cancelAdvance(
    @Request() req,
    @Param('advanceId', ParseUUIDPipe) advanceId: string,
  ) {
    return this.adjustments.cancelAdvance(String(req.user.id), advanceId);
  }

  @Get('runs')
  listRuns(
    @Request() req,
    @Query('branchId') branchId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('month') month?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.payroll.listRuns(
      String(req.user.id),
      branchId,
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
      month,
      from,
      to,
    );
  }

  @Post('runs')
  createRun(@Request() req, @Body() dto: CreatePayrollRunDto) {
    return this.payroll.createRun(String(req.user.id), dto);
  }

  @Post('auto-draft/prepare')
  prepareDueDrafts(@Request() req, @Body() dto: PrepareDuePayrollDto) {
    return this.payroll.prepareDraftsForScope(String(req.user.id), dto);
  }

  @Get('runs/:runId')
  getRun(@Request() req, @Param('runId', ParseUUIDPipe) runId: string) {
    return this.payroll.getRun(String(req.user.id), runId);
  }

  @Get('runs/:runId/lines/:lineId/adjustments')
  getLineAdjustments(
    @Request() req,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
  ) {
    return this.adjustments.getLineAdjustments(
      String(req.user.id),
      runId,
      lineId,
    );
  }

  @Post('runs/:runId/lines/:lineId/absence')
  handleAbsence(
    @Request() req,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: HandlePayrollAbsenceDto,
  ) {
    return this.adjustments.handleAbsence(
      String(req.user.id),
      runId,
      lineId,
      dto,
    );
  }

  @Post('runs/:runId/lines/:lineId/advances')
  toggleAdvance(
    @Request() req,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: TogglePayrollAdvanceDto,
  ) {
    return this.adjustments.toggleAdvance(
      String(req.user.id),
      runId,
      lineId,
      dto,
    );
  }

  @Post('runs/:runId/lines/:lineId/shortages')
  toggleShortage(
    @Request() req,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: TogglePayrollShortageDto,
  ) {
    return this.adjustments.toggleShortage(
      String(req.user.id),
      runId,
      lineId,
      dto,
    );
  }

  @Post('runs/:runId/distribute-tips')
  distributeTipPool(
    @Request() req,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body() dto: DistributeTipPoolDto,
  ) {
    return this.adjustments.distributeTipPool(String(req.user.id), runId, dto);
  }

  @Patch('runs/:runId/lines/:lineId')
  updateLine(
    @Request() req,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: UpdatePayrollLineDto,
  ) {
    return this.payroll.updateLine(String(req.user.id), runId, lineId, dto);
  }

  @Post('runs/:runId/approve')
  approve(@Request() req, @Param('runId', ParseUUIDPipe) runId: string) {
    return this.payroll.approveRun(String(req.user.id), runId);
  }

  @Post('runs/:runId/recalculate')
  recalculate(@Request() req, @Param('runId', ParseUUIDPipe) runId: string) {
    return this.payroll.recalculateRun(String(req.user.id), runId);
  }

  @Post('runs/:runId/cancel')
  cancel(@Request() req, @Param('runId', ParseUUIDPipe) runId: string) {
    return this.payroll.cancelRun(String(req.user.id), runId);
  }

  @Post('runs/:runId/mark-paid')
  markPaid(
    @Request() req,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body() dto: MarkPayrollPaidDto,
  ) {
    return this.payroll.markPaid(String(req.user.id), runId, dto);
  }

  @Get('staff/:membershipId/history')
  staffHistory(
    @Request() req,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.payroll.listStaffPayHistory(
      String(req.user.id),
      membershipId,
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
    );
  }
}
