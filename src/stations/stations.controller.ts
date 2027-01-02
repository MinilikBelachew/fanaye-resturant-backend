import {
  Body,
  Controller,
  Delete,
  Get,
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
import { StationsService } from './stations.service';
import { StationQueueResponseDto } from './dto/station-queue-response.dto';
import { CreateStationDto } from './dto/create-station.dto';
import { UpdateStationDto } from './dto/update-station.dto';
import { StationManagementResponseDto } from './dto/station-response.dto';
import {
  SetStationItemLimitDto,
  SetStationItemSoldOutDto,
  StationMenuItemDto,
  StationMenuResponseDto,
} from './dto/station-menu.dto';
import {
  StationDetailResponseDto,
  StationHistoryResponseDto,
} from './dto/station-detail.dto';
import {
  AssignStationDirectWaiterDto,
  CreateStationDirectOrderDto,
} from './dto/station-direct-order.dto';

@ApiTags('Stations')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'stations',
  version: '1',
})
export class StationsController {
  constructor(private readonly stationsService: StationsService) {}

  @Get()
  @ApiOkResponse({ type: [StationManagementResponseDto] })
  listStations(@Request() request): Promise<StationManagementResponseDto[]> {
    return this.stationsService.listStations(String(request.user.id));
  }

  @Get('chef-settings')
  getChefSettings(
    @Request() request,
    @Query('branchId') branchId?: string,
  ) {
    return this.stationsService.getChefSettings(
      String(request.user.id),
      branchId,
    );
  }

  @Patch('chef-settings')
  updateChefSettings(
    @Request() request,
    @Body()
    body: {
      branchId?: string;
      chefAssignmentEnabled?: boolean;
      stationInventoryEnabled?: boolean;
      blockOrdersOnZeroStock?: boolean;
      allowMultipleSessionsPerTable?: boolean;
      kitchenOrderSoundEnabled?: boolean;
      kitchenOrderSoundPreset?: string;
      kitchenOrderVoiceAnnounceEnabled?: boolean;
      waiterDetailHistoryEnabled?: boolean;
      waiterCanGenerateBill?: boolean;
      dispatcherCanGenerateBill?: boolean;
      customerCreditEnabled?: boolean;
      waiterFloorMode?: 'SHIFT' | 'ROSTER';
      businessDayCutoffHour?: number;
      [grantKey: string]: string | boolean | number | undefined;
    },
  ) {
    return this.stationsService.updateChefSettings(
      String(request.user.id),
      body,
    );
  }

  @Get('chefs')
  listChefs(@Request() request, @Query('branchId') branchId?: string) {
    return this.stationsService.listBranchChefs(
      String(request.user.id),
      branchId,
    );
  }

  @Get('chef-report')
  getChefReport(
    @Request() request,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('chefId') chefId?: string,
    @Query('stationId') stationId?: string,
  ) {
    return this.stationsService.getChefReport(String(request.user.id), {
      fromDate,
      toDate,
      chefId,
      stationId,
    });
  }

  @Post()
  @ApiOkResponse({ type: StationManagementResponseDto })
  createStation(
    @Request() request,
    @Body() dto: CreateStationDto,
  ): Promise<StationManagementResponseDto> {
    return this.stationsService.createStation(String(request.user.id), dto);
  }

  @Patch(':stationId')
  @ApiOkResponse({ type: StationManagementResponseDto })
  updateStation(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Body() dto: UpdateStationDto,
  ): Promise<StationManagementResponseDto> {
    return this.stationsService.updateStation(
      String(request.user.id),
      stationId,
      dto,
    );
  }

  @Delete(':stationId')
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: { success: { type: 'boolean' }, message: { type: 'string' } },
    },
  })
  deleteStation(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.stationsService.deleteStation(
      String(request.user.id),
      stationId,
    );
  }

  @Get(':stationId/detail')
  @ApiOkResponse({ type: StationDetailResponseDto })
  stationDetail(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
  ): Promise<StationDetailResponseDto> {
    return this.stationsService.getStationDetail(
      String(request.user.id),
      stationId,
    );
  }

  @Get(':stationId/history')
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'state', required: false })
  @ApiQuery({ name: 'period', required: false })
  @ApiQuery({ name: 'fromDate', required: false })
  @ApiQuery({ name: 'toDate', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiOkResponse({ type: StationHistoryResponseDto })
  stationHistory(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Query('q') q?: string,
    @Query('state') state?: string,
    @Query('period') period?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<StationHistoryResponseDto> {
    return this.stationsService.getStationHistory(
      String(request.user.id),
      stationId,
      {
        q,
        state,
        period,
        fromDate,
        toDate,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      },
    );
  }

  @Get(':stationId/queue')
  @ApiQuery({ name: 'state', required: false })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOkResponse({ type: StationQueueResponseDto })
  queue(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Query('state') state?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<StationQueueResponseDto> {
    return this.stationsService.listQueue(
      String(request.user.id),
      stationId,
      state,
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
    );
  }

  @Get(':stationId/menu')
  @ApiOkResponse({ type: StationMenuResponseDto })
  stationMenu(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
  ): Promise<StationMenuResponseDto> {
    return this.stationsService.listStationMenu(
      String(request.user.id),
      stationId,
    );
  }

  @Post(':stationId/menu/:menuItemId/sold-out')
  @ApiOkResponse({ type: StationMenuItemDto })
  markSoldOut(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Param('menuItemId', ParseUUIDPipe) menuItemId: string,
    @Body() dto: SetStationItemSoldOutDto,
  ): Promise<StationMenuItemDto> {
    return this.stationsService.markStationItemSoldOut(
      String(request.user.id),
      stationId,
      menuItemId,
      true,
      dto.reason,
    );
  }

  @Delete(':stationId/menu/:menuItemId/sold-out')
  @ApiOkResponse({ type: StationMenuItemDto })
  clearSoldOut(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Param('menuItemId', ParseUUIDPipe) menuItemId: string,
  ): Promise<StationMenuItemDto> {
    return this.stationsService.markStationItemSoldOut(
      String(request.user.id),
      stationId,
      menuItemId,
      false,
    );
  }

  @Put(':stationId/menu/:menuItemId/limit')
  @ApiOkResponse({ type: StationMenuItemDto })
  setLimit(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Param('menuItemId', ParseUUIDPipe) menuItemId: string,
    @Body() dto: SetStationItemLimitDto,
  ): Promise<StationMenuItemDto> {
    return this.stationsService.setStationItemLimit(
      String(request.user.id),
      stationId,
      menuItemId,
      dto,
    );
  }

  @Delete(':stationId/menu/:menuItemId/limit')
  @ApiOkResponse({ type: StationMenuItemDto })
  clearLimit(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Param('menuItemId', ParseUUIDPipe) menuItemId: string,
  ): Promise<StationMenuItemDto> {
    return this.stationsService.clearStationItemLimit(
      String(request.user.id),
      stationId,
      menuItemId,
    );
  }

  @Get(':stationId/direct-context')
  directContext(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
  ) {
    return this.stationsService.getDirectOrderContext(
      String(request.user.id),
      stationId,
    );
  }

  @Post(':stationId/direct-orders')
  createDirectOrder(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Body() dto: CreateStationDirectOrderDto,
  ) {
    return this.stationsService.createDirectOrder(
      String(request.user.id),
      stationId,
      dto,
    );
  }

  @Post(':stationId/direct-orders/:outsideOrderId/bill')
  ensureDirectOrderBill(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Param('outsideOrderId', ParseUUIDPipe) outsideOrderId: string,
  ) {
    return this.stationsService.ensureDirectOrderBill(
      String(request.user.id),
      stationId,
      outsideOrderId,
    );
  }

  @Post(':stationId/direct-orders/:outsideOrderId/assign-waiter')
  assignDirectOrderWaiter(
    @Request() request,
    @Param('stationId', ParseUUIDPipe) stationId: string,
    @Param('outsideOrderId', ParseUUIDPipe) outsideOrderId: string,
    @Body() dto: AssignStationDirectWaiterDto,
  ) {
    return this.stationsService.assignDirectOrderToWaiter(
      String(request.user.id),
      stationId,
      outsideOrderId,
      dto.waiterMembershipId,
    );
  }
}
