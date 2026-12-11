import { Controller, Get, Query, Request, UseGuards } from '@nestjs/common';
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

@ApiTags('Waiter')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'waiter',
  version: '1',
})
export class WaiterTablesController {
  constructor(private readonly floorService: FloorService) {}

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
