import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { FloorService } from './floor.service';
import { DispatcherBoardResponseDto } from './dto/dispatcher-board.dto';
import {
  DispatcherCallOpenedDto,
  OpenCallPickupDto,
} from './dto/open-call-pickup.dto';
import { DispatcherUnpaidBillsResponseDto } from './dto/dispatcher-unpaid.dto';

@ApiTags('Dispatcher')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'dispatcher',
  version: '1',
})
export class DispatcherController {
  constructor(private readonly floorService: FloorService) {}

  @Get('calls')
  @ApiOkResponse({ type: DispatcherBoardResponseDto })
  listCalls(@Request() request): Promise<DispatcherBoardResponseDto> {
    return this.floorService.listDispatcherBoard(String(request.user.id));
  }

  @Get('unpaid-bills')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiOkResponse({ type: DispatcherUnpaidBillsResponseDto })
  listUnpaid(
    @Request() request,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<DispatcherUnpaidBillsResponseDto> {
    return this.floorService.listDispatcherUnpaidBills(
      String(request.user.id),
      { from, to },
    );
  }

  @Post('calls')
  @ApiOkResponse({ type: DispatcherCallOpenedDto })
  @HttpCode(HttpStatus.OK)
  openCall(
    @Request() request,
    @Body() dto: OpenCallPickupDto,
  ): Promise<DispatcherCallOpenedDto> {
    return this.floorService.openCallPickup(String(request.user.id), dto);
  }
}
