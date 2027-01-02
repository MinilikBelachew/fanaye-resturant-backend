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
import { CreditService } from './credit.service';
import {
  ConnectBillCreditDto,
  CreateCreditCustomerDto,
  DecideCreditApprovalDto,
  ListCreditApprovalsQueryDto,
  ListCreditBillsQueryDto,
  ListCreditCustomersQueryDto,
  MarkBillCreditDto,
  UpdateCreditCustomerDto,
} from './dto/credit.dto';

@ApiTags('Credit')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'credit',
  version: '1',
})
export class CreditController {
  constructor(private readonly credit: CreditService) {}

  @Get('customers')
  listCustomers(
    @Request() request: { user: { id: string } },
    @Query() query: ListCreditCustomersQueryDto,
  ) {
    return this.credit.listCustomers(String(request.user.id), query);
  }

  @Post('customers')
  createCustomer(
    @Request() request: { user: { id: string } },
    @Body() dto: CreateCreditCustomerDto,
  ) {
    return this.credit.createCustomer(String(request.user.id), dto);
  }

  @Patch('customers/:id')
  updateCustomer(
    @Request() request: { user: { id: string } },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCreditCustomerDto,
  ) {
    return this.credit.updateCustomer(String(request.user.id), id, dto);
  }

  @Get('bills')
  listBills(
    @Request() request: { user: { id: string } },
    @Query() query: ListCreditBillsQueryDto,
  ) {
    return this.credit.listBills(String(request.user.id), query);
  }

  @Get('approvals')
  listApprovals(
    @Request() request: { user: { id: string } },
    @Query() query: ListCreditApprovalsQueryDto,
  ) {
    return this.credit.listApprovals(String(request.user.id), query);
  }

  @Post('bills/:id/mark')
  markBill(
    @Request() request: { user: { id: string } },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkBillCreditDto,
  ) {
    return this.credit.markBillCredit(String(request.user.id), id, dto);
  }

  @Post('bills/:id/connect')
  connectBill(
    @Request() request: { user: { id: string } },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConnectBillCreditDto,
  ) {
    return this.credit.connectBillCustomer(String(request.user.id), id, dto);
  }

  @Post('approvals/:id/approve')
  approve(
    @Request() request: { user: { id: string } },
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.credit.approveRequest(String(request.user.id), id);
  }

  @Post('approvals/:id/reject')
  reject(
    @Request() request: { user: { id: string } },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideCreditApprovalDto,
  ) {
    return this.credit.rejectRequest(String(request.user.id), id, dto);
  }
}
