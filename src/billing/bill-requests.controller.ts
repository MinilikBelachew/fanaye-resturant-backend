import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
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
import { ExpectedSessionVersionDto } from './dto/expected-table-session-version.dto';
import {
  BillDto,
  BillRequestCreatedDto,
  CashierBillRequestsResponseDto,
  CashierActiveBillsResponseDto,
} from './dto/billing-response.dto';

@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'bill-requests',
  version: '1',
})
export class BillRequestsController {
  constructor(private readonly billingService: BillingService) {}

  @Post(':id/generate')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOkResponse({ type: BillDto })
  @HttpCode(HttpStatus.OK)
  generate(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExpectedSessionVersionDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<BillDto> {
    return this.billingService.generateBill(
      String(request.user.id),
      id,
      dto,
      idempotencyKey,
    );
  }

  @Delete(':id')
  @ApiOkResponse({ type: BillRequestCreatedDto })
  cancel(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<BillRequestCreatedDto> {
    return this.billingService.cancelBillRequest(String(request.user.id), id);
  }
}

@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'cashier',
  version: '1',
})
export class CashierBillingController {
  constructor(private readonly billingService: BillingService) {}

  @Get('bill-requests')
  @ApiOkResponse({ type: CashierBillRequestsResponseDto })
  list(@Request() request): Promise<CashierBillRequestsResponseDto> {
    return this.billingService.listCashierBillRequests(String(request.user.id));
  }

  @Get('active-bills')
  @ApiOkResponse({ type: CashierActiveBillsResponseDto })
  activeBills(
    @Request() request,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<CashierActiveBillsResponseDto> {
    return this.billingService.listCashierActiveBills(
      String(request.user.id),
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
    );
  }
}
