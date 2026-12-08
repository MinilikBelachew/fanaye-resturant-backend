import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { BillingService } from './billing.service';
import {
  BillDto,
  CashPaymentResponseDto,
  TransferPaymentResponseDto,
} from './dto/billing-response.dto';
import { CashPaymentDto, TransferPaymentDto } from './dto/payment.dto';
import { CounterSaleDto } from './dto/counter-sale.dto';

@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'bills',
  version: '1',
})
export class BillsController {
  constructor(private readonly billingService: BillingService) {}

  @Post('counter-sale')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOkResponse({ type: BillDto })
  @HttpCode(HttpStatus.OK)
  counterSale(
    @Request() request,
    @Body() dto: CounterSaleDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<BillDto> {
    return this.billingService.createCounterSale(
      String(request.user.id),
      dto,
      idempotencyKey,
    );
  }

  @Get(':id')
  @ApiOkResponse({ type: BillDto })
  get(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<BillDto> {
    return this.billingService.getBill(String(request.user.id), id);
  }

  @Post(':id/payments/cash')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOkResponse({ type: CashPaymentResponseDto })
  @HttpCode(HttpStatus.OK)
  cash(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CashPaymentDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<CashPaymentResponseDto> {
    return this.billingService.payCash(
      String(request.user.id),
      id,
      dto,
      idempotencyKey,
    );
  }

  @Post(':id/payments/transfer')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOkResponse({ type: TransferPaymentResponseDto })
  @HttpCode(HttpStatus.OK)
  transfer(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferPaymentDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<TransferPaymentResponseDto> {
    return this.billingService.payTransfer(
      String(request.user.id),
      id,
      dto,
      idempotencyKey,
    );
  }

  @Post(':id/send-to-waiter')
  @ApiOkResponse({ description: 'Sends bill notification to assigned waiter' })
  @HttpCode(HttpStatus.OK)
  sendToWaiter(@Request() request, @Param('id', ParseUUIDPipe) id: string) {
    return this.billingService.sendBillToWaiter(String(request.user.id), id);
  }

  @Post(':id/post-to-room')
  @ApiOkResponse({
    description: 'Posts a room-service bill onto the guest hotel stay folio',
  })
  @HttpCode(HttpStatus.OK)
  postToRoom(@Request() request, @Param('id', ParseUUIDPipe) id: string) {
    return this.billingService.postBillToRoomFolio(String(request.user.id), id);
  }
}
