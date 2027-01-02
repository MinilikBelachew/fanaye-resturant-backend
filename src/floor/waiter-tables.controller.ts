import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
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
import { FloorService } from './floor.service';
import { FloorTablesResponseDto } from './dto/floor-tables-response.dto';
import { ActiveWaiterColleaguesResponseDto } from './dto/active-waiter-colleagues.dto';
import { WaiterPerformanceService } from './waiter-performance.service';
import { WaiterOrderHistoryResponseDto } from './dto/waiter-detail.dto';

@ApiTags('Waiter')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'waiter',
  version: '1',
})
export class WaiterTablesController {
  constructor(
    private readonly floorService: FloorService,
    private readonly waiterPerformance: WaiterPerformanceService,
  ) {}

  @Get('history')
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiOkResponse({ type: WaiterOrderHistoryResponseDto })
  history(
    @Request() request,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<WaiterOrderHistoryResponseDto> {
    return this.waiterPerformance.listOwnHistory(String(request.user.id), {
      from,
      to,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('history/:rowId')
  historyDetail(
    @Request() request,
    @Param('rowId', ParseUUIDPipe) rowId: string,
  ) {
    return this.waiterPerformance.getOwnSeatingDetail(
      String(request.user.id),
      rowId,
    );
  }

  @Get('tables')
  @ApiQuery({
    name: 'view',
    required: false,
    enum: ['my', 'available', 'attention', 'all', 'transfer'],
  })
  @ApiOkResponse({ type: FloorTablesResponseDto })
  list(
    @Request() request,
    @Query('view') view?: string,
  ): Promise<FloorTablesResponseDto> {
    return this.floorService.listWaiterTables(
      String(request.user.id),
      view ?? 'all',
    );
  }

  @Get('active-colleagues')
  @ApiOkResponse({ type: ActiveWaiterColleaguesResponseDto })
  colleagues(
    @Request() request,
  ): Promise<ActiveWaiterColleaguesResponseDto> {
    return this.floorService.listActiveWaiterColleagues(
      String(request.user.id),
    );
  }
}
