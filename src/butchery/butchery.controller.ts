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
import { ButcheryService } from './butchery.service';

@ApiTags('Butchery')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'butchery',
  version: '1',
})
export class ButcheryController {
  constructor(private readonly service: ButcheryService) {}

  @Get('settings')
  getSettings(@Request() req, @Query('branchId') branchId?: string) {
    return this.service.getSettings(String(req.user.id), branchId);
  }

  @Patch('settings')
  updateSettings(
    @Request() req,
    @Body()
    body: {
      branchId?: string;
      butcheryEnabled?: boolean;
      butcherTicketsEnabled?: boolean;
      butcheryCategoryId?: string | null;
      prepStyles?: string[];
      approveOnlyMembershipIds?: string[];
    },
  ) {
    return this.service.updateSettings(String(req.user.id), body);
  }

  @Get('menu-items')
  listMenuItems(@Request() req) {
    return this.service.listMenuItems(String(req.user.id));
  }

  @Get('takeaway-sales')
  listTakeawaySales(
    @Request() req,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listTakeawaySales(
      String(req.user.id),
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
    );
  }

  @Post('takeaway-sales')
  createTakeawaySale(
    @Request() req,
    @Body()
    body: {
      menuItemId: string;
      weightKg: number;
      paymentMethod: 'CASH' | 'TRANSFER';
      transferChannel?: string;
      transferReference?: string;
      receiptImageUrl?: string;
      note?: string;
    },
  ) {
    return this.service.createTakeawaySale(String(req.user.id), body);
  }

  @Post('takeaway-sales/:id/approve')
  approveTakeawaySale(@Request() req, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.approveTakeawaySale(String(req.user.id), id);
  }

  @Post('takeaway-sales/:id/reject')
  rejectTakeawaySale(
    @Request() req,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body?: { reason?: string },
  ) {
    return this.service.rejectTakeawaySale(
      String(req.user.id),
      id,
      body?.reason,
    );
  }

  @Get('kitchen-orders')
  listKitchenOrders(
    @Request() req,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listKitchenOrders(
      String(req.user.id),
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
    );
  }

  @Post('kitchen-orders')
  createKitchenOrder(
    @Request() req,
    @Body()
    body: {
      menuItemId?: string;
      weightKg?: number;
      prepStyle?: string;
      note?: string;
      items?: Array<{
        menuItemId: string;
        weightKg: number;
        prepStyle?: string;
        note?: string;
      }>;
    },
  ) {
    return this.service.createKitchenOrder(String(req.user.id), body);
  }

  @Get('table-meat-jobs')
  listTableMeatJobs(@Request() req) {
    return this.service.listTableMeatJobs(String(req.user.id));
  }

  @Get('meat-tickets')
  listWaiterMeatTickets(@Request() req) {
    return this.service.listWaiterMeatTickets(String(req.user.id));
  }

  @Post('table-meat-jobs/:orderItemId/issue-ticket')
  issueMeatTicket(
    @Request() req,
    @Param('orderItemId', ParseUUIDPipe) orderItemId: string,
  ) {
    return this.service.issueMeatTicket(String(req.user.id), orderItemId);
  }

  @Post('table-meat-jobs/:orderItemId/mark-ticket-printed')
  markMeatTicketPrinted(
    @Request() req,
    @Param('orderItemId', ParseUUIDPipe) orderItemId: string,
  ) {
    return this.service.markMeatTicketPrinted(
      String(req.user.id),
      orderItemId,
    );
  }

  @Post('table-meat-jobs/:orderItemId/ready')
  markMeatReady(
    @Request() req,
    @Param('orderItemId', ParseUUIDPipe) orderItemId: string,
  ) {
    return this.service.markMeatReady(String(req.user.id), orderItemId);
  }

  @Post('table-meat-jobs/:orderItemId/cant-fulfill')
  markMeatCantFulfill(
    @Request() req,
    @Param('orderItemId', ParseUUIDPipe) orderItemId: string,
    @Body() body?: { reason?: string },
  ) {
    return this.service.markMeatCantFulfill(
      String(req.user.id),
      orderItemId,
      body?.reason,
    );
  }

  @Get('unclaimed-orders')
  listUnclaimedOrders(
    @Request() req,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listUnclaimedOrders(
      String(req.user.id),
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
    );
  }

  @Post('unclaimed-orders/:orderId/claim')
  claimOrderToTable(
    @Request() req,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() body: { tableSessionId: string },
  ) {
    return this.service.claimOrderToTable(
      String(req.user.id),
      orderId,
      body.tableSessionId,
    );
  }

  @Get('cash-summary')
  getCashSummary(
    @Request() req,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.service.getCashSummary(String(req.user.id), { from, to });
  }

  @Post('cash-handovers')
  createCashHandover(
    @Request() req,
    @Body() body: { amount: number; note?: string },
  ) {
    return this.service.createCashHandover(String(req.user.id), body);
  }

  @Post('cash-handovers/:id/confirm')
  confirmCashHandover(
    @Request() req,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.confirmCashHandover(String(req.user.id), id);
  }
}
