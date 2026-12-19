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
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  AddFolioChargeDto,
  CancelStayDto,
  CheckInReservationDto,
  CheckInRoomStayDto,
  CheckOutStayDto,
  CreateHotelRoomDto,
  CreateReservationDto,
  CreateRoomCashHandoverDto,
  ForceCloseRoomSessionDto,
  OpenRoomSessionDto,
  RecordStayPaymentDto,
  RedeemBreakfastDto,
  UpdateHotelRoomDto,
  UpdateRoomServiceSettingsDto,
  UpdateRoomStayDto,
  UpsertRoomFloorCoverageDto,
  VoidFolioItemDto,
} from './dto/rooms.dto';
import { RoomsService } from './rooms.service';

@ApiTags('Rooms')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'rooms',
  version: '1',
})
export class RoomsController {
  constructor(private readonly rooms: RoomsService) {}

  @Get('settings')
  getSettings(@Request() request) {
    return this.rooms.getSettings(String(request.user.id));
  }

  @Patch('settings')
  updateSettings(
    @Request() request,
    @Body() dto: UpdateRoomServiceSettingsDto,
  ) {
    return this.rooms.updateSettings(String(request.user.id), dto);
  }

  @Get('waiters')
  listWaiters(@Request() request) {
    return this.rooms.listBranchWaiters(String(request.user.id));
  }

  @Get('hotel-rooms')
  listRooms(@Request() request) {
    return this.rooms.listRooms(String(request.user.id));
  }

  @Post('hotel-rooms')
  @HttpCode(HttpStatus.OK)
  createRoom(@Request() request, @Body() dto: CreateHotelRoomDto) {
    return this.rooms.createRoom(String(request.user.id), dto);
  }

  @Patch('hotel-rooms/:id')
  updateRoom(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateHotelRoomDto,
  ) {
    return this.rooms.updateRoom(String(request.user.id), id, dto);
  }

  @Post('hotel-rooms/:id/mark-clean')
  @HttpCode(HttpStatus.OK)
  markClean(@Request() request, @Param('id', ParseUUIDPipe) id: string) {
    return this.rooms.markRoomClean(String(request.user.id), id);
  }

  @Delete('hotel-rooms/:id')
  archiveRoom(@Request() request, @Param('id', ParseUUIDPipe) id: string) {
    return this.rooms.archiveRoom(String(request.user.id), id);
  }

  @Get('stays')
  listStays(
    @Request() request,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
    @Query('roomId') roomId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.rooms.listStays(String(request.user.id), {
      status,
      from,
      to,
      search,
      roomId,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('stays/availability')
  checkAvailability(
    @Request() request,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('excludeStayId') excludeStayId?: string,
  ) {
    return this.rooms.checkAvailability(
      String(request.user.id),
      from,
      to,
      excludeStayId,
    );
  }

  @Get('stays/in-house')
  listInHouse(@Request() request) {
    return this.rooms.listInHouseStays(String(request.user.id));
  }

  @Post('stays/reserve')
  @HttpCode(HttpStatus.OK)
  createReservation(@Request() request, @Body() dto: CreateReservationDto) {
    return this.rooms.createReservation(String(request.user.id), dto);
  }

  @Post('stays/check-in')
  @HttpCode(HttpStatus.OK)
  checkIn(@Request() request, @Body() dto: CheckInRoomStayDto) {
    return this.rooms.checkIn(String(request.user.id), dto);
  }

  @Patch('stays/:id')
  updateStay(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRoomStayDto,
  ) {
    return this.rooms.updateStay(String(request.user.id), id, dto);
  }

  @Post('stays/:id/check-in')
  @HttpCode(HttpStatus.OK)
  checkInReservation(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto?: CheckInReservationDto,
  ) {
    return this.rooms.checkInReservation(String(request.user.id), id, dto);
  }

  @Post('stays/:id/cancel')
  @HttpCode(HttpStatus.OK)
  cancelStay(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto?: CancelStayDto,
  ) {
    return this.rooms.cancelStay(String(request.user.id), id, dto);
  }

  @Post('stays/:id/check-out')
  @HttpCode(HttpStatus.OK)
  checkOut(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto?: CheckOutStayDto,
  ) {
    return this.rooms.checkOut(String(request.user.id), id, dto);
  }

  @Get('stays/:id/folio')
  getFolio(@Request() request, @Param('id', ParseUUIDPipe) id: string) {
    return this.rooms.getStayFolio(String(request.user.id), id);
  }

  @Post('stays/:id/charges')
  @HttpCode(HttpStatus.OK)
  addCharge(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddFolioChargeDto,
  ) {
    return this.rooms.addFolioCharge(String(request.user.id), id, dto);
  }

  @Post('stays/:id/charges/:chargeId/void')
  @HttpCode(HttpStatus.OK)
  voidCharge(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('chargeId', ParseUUIDPipe) chargeId: string,
    @Body() dto: VoidFolioItemDto,
  ) {
    return this.rooms.voidFolioCharge(
      String(request.user.id),
      id,
      chargeId,
      dto,
    );
  }

  @Post('stays/:id/payments')
  @HttpCode(HttpStatus.OK)
  recordPayment(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordStayPaymentDto,
  ) {
    return this.rooms.recordStayPayment(String(request.user.id), id, dto);
  }

  @Post('stays/:id/payments/:paymentId/void')
  @HttpCode(HttpStatus.OK)
  voidPayment(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: VoidFolioItemDto,
  ) {
    return this.rooms.voidStayPayment(
      String(request.user.id),
      id,
      paymentId,
      dto,
    );
  }

  @Get('stays/:id/entitlements')
  entitlements(@Request() request, @Param('id', ParseUUIDPipe) id: string) {
    return this.rooms.listEntitlements(String(request.user.id), id);
  }

  @Post('breakfast/redeem')
  @HttpCode(HttpStatus.OK)
  redeemBreakfast(@Request() request, @Body() dto: RedeemBreakfastDto) {
    return this.rooms.redeemBreakfast(String(request.user.id), dto);
  }

  @Get('summary')
  getSummary(
    @Request() request,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.rooms.getSummary(String(request.user.id), from, to);
  }

  @Post('cash-handovers')
  @HttpCode(HttpStatus.OK)
  createCashHandover(
    @Request() request,
    @Body() dto: CreateRoomCashHandoverDto,
  ) {
    return this.rooms.createCashHandover(String(request.user.id), dto);
  }

  @Post('cash-handovers/:id/confirm')
  @HttpCode(HttpStatus.OK)
  confirmCashHandover(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.rooms.confirmCashHandover(String(request.user.id), id);
  }

  @Get('coverages')
  listCoverages(@Request() request) {
    return this.rooms.listCoverages(String(request.user.id));
  }

  @Post('coverages')
  @HttpCode(HttpStatus.OK)
  upsertCoverage(@Request() request, @Body() dto: UpsertRoomFloorCoverageDto) {
    return this.rooms.upsertCoverage(String(request.user.id), dto);
  }

  @Delete('coverages/:id')
  deleteCoverage(@Request() request, @Param('id', ParseUUIDPipe) id: string) {
    return this.rooms.deleteCoverage(String(request.user.id), id);
  }

  @Get('my-rooms')
  myRooms(@Request() request) {
    return this.rooms.listMyRooms(String(request.user.id));
  }

  @Post('sessions')
  @HttpCode(HttpStatus.OK)
  openSession(@Request() request, @Body() dto: OpenRoomSessionDto) {
    return this.rooms.openSession(String(request.user.id), dto);
  }

  @Post('sessions/:id/force-close')
  @HttpCode(HttpStatus.OK)
  forceCloseSession(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ForceCloseRoomSessionDto,
  ) {
    return this.rooms.forceCloseSession(String(request.user.id), id, dto);
  }
}
