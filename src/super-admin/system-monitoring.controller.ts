import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  BulkResolveSystemErrorsDto,
  ListSystemErrorsQueryDto,
  ReportClientErrorDto,
  UpdateSystemErrorStatusDto,
} from './dto/system-monitoring.dto';
import { SystemMonitoringService } from './system-monitoring.service';

@ApiTags('Super admin monitoring')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'super-admin/monitoring',
  version: '1',
})
export class SystemMonitoringController {
  constructor(private readonly monitoring: SystemMonitoringService) {}

  private requireUserId(request: { user?: { id?: string } }): string {
    const id = request?.user?.id;
    if (!id) throw new UnauthorizedException();
    return String(id);
  }

  @Get('overview')
  getOverview(@Request() request, @Query('probe') probe?: string) {
    return this.monitoring.getOverview(
      this.requireUserId(request),
      probe === 'true',
    );
  }

  @Get('errors')
  listErrors(@Request() request, @Query() query: ListSystemErrorsQueryDto) {
    return this.monitoring.listErrors(this.requireUserId(request), query);
  }

  @Get('errors/:id')
  getErrorDetail(@Request() request, @Param('id') id: string) {
    return this.monitoring.getErrorDetail(this.requireUserId(request), id);
  }

  @Patch('errors/:id/status')
  updateErrorStatus(
    @Request() request,
    @Param('id') id: string,
    @Body() dto: UpdateSystemErrorStatusDto,
  ) {
    return this.monitoring.updateErrorStatus(
      this.requireUserId(request),
      id,
      dto.status,
    );
  }

  @Post('errors/bulk-resolve')
  bulkResolveErrors(
    @Request() request,
    @Body() dto: BulkResolveSystemErrorsDto,
  ) {
    return this.monitoring.bulkResolveErrors(this.requireUserId(request), dto);
  }

  @Get('queues')
  listFailedQueueJobs(@Request() request) {
    return this.monitoring.listFailedQueueJobs(this.requireUserId(request));
  }

  @Post('queues/:name/retry-failed')
  retryFailedQueueJobs(@Request() request, @Param('name') name: string) {
    return this.monitoring.retryFailedQueueJobs(
      this.requireUserId(request),
      name,
    );
  }
}

@ApiTags('Monitoring')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'monitoring',
  version: '1',
})
export class ClientMonitoringController {
  constructor(private readonly monitoring: SystemMonitoringService) {}

  @Post('client-errors')
  async reportClientError(
    @Request()
    request: {
      user?: { id?: string; tenantId?: string; branchId?: string };
    },
    @Body() dto: ReportClientErrorDto,
  ) {
    await this.monitoring.recordError({
      severity: 'ERROR',
      source: 'FRONTEND_UI',
      path: dto.path ?? null,
      errorCode: dto.errorCode ?? 'CLIENT_ERROR',
      message: dto.message,
      stackTrace: dto.stackTrace ?? null,
      metadata: dto.metadata ?? null,
      userId: request.user?.id ?? null,
      tenantId: request.user?.tenantId ?? null,
      branchId: request.user?.branchId ?? null,
    });
    return { recorded: true };
  }
}
