import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { BillingService } from './billing.service';
import { CorrectPaymentChannelDto } from './dto/payment.dto';

@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'waiter',
  version: '1',
})
export class WaiterPaymentsController {
  constructor(private readonly billingService: BillingService) {}

  @Get('payments')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  listMine(
    @Request() request,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.billingService.listMyPayments(String(request.user.id), {
      from,
      to,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }
}

@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'cashier',
  version: '1',
})
export class CashierPaymentsController {
  constructor(private readonly billingService: BillingService) {}

  @Get('payment-stats')
  stats(
    @Request() request,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.billingService.paymentStats(String(request.user.id), from, to);
  }

  @Get('live-tables')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  liveTables(
    @Request() request,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('q') q?: string,
    @Query('filter') filter?: string,
  ) {
    return this.billingService.listCashierLiveTables(
      String(request.user.id),
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
      q,
      filter,
    );
  }

  @Get('payments')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  list(
    @Request() request,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('q') q?: string,
    @Query('after') after?: string,
    @Query('sort') sort?: string,
    @Query('dir') dir?: string,
    @Query('method') method?: string,
  ) {
    return this.billingService.listPayments(String(request.user.id), {
      q,
      after,
      sort,
      dir,
      method,
      from,
      to,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('payments/:paymentId')
  detail(
    @Request() request,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
  ) {
    return this.billingService.getPaymentDetail(
      String(request.user.id),
      paymentId,
    );
  }

  @Patch('payments/:paymentId/verified-amount')
  setVerifiedAmount(
    @Request() request,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() body: { verifiedAmount: number },
  ) {
    return this.billingService.setPaymentVerifiedAmount(
      String(request.user.id),
      paymentId,
      Number(body?.verifiedAmount),
    );
  }
}

@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'payments',
  version: '1',
})
export class PaymentsChannelController {
  constructor(private readonly billingService: BillingService) {}

  @Patch(':paymentId/channel')
  @ApiOkResponse({
    description:
      'Manager/Owner correction: switch a settled payment between Cash and Digital bank (with optional receipt image upload)',
  })
  correctChannel(
    @Request() request,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: CorrectPaymentChannelDto,
  ) {
    return this.billingService.correctPaymentChannel(
      String(request.user.id),
      paymentId,
      dto,
    );
  }
}
