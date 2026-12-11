import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  CreatePaymentBankDto,
  UpdateBranchPaymentBanksDto,
  UpdatePaymentBankDto,
  UpdateTenantPaymentBanksDto,
} from './dto/payment-banks.dto';
import { PaymentBanksService } from './payment-banks.service';

@ApiTags('Payment banks')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'payment-banks',
  version: '1',
})
export class PaymentBanksController {
  constructor(private readonly service: PaymentBanksService) {}

  /** Active catalog (create-tenant + settings pickers). */
  @Get('catalog')
  listActiveCatalog() {
    return this.service.listActiveCatalog();
  }

  /** Superadmin: full catalog including inactive. */
  @Get('catalog/admin')
  listAdminCatalog(@Request() req: { user: { id: string } }) {
    return this.service.listCatalog(String(req.user.id), {
      includeInactive: true,
    });
  }

  @Post('catalog')
  createBank(
    @Request() req: { user: { id: string } },
    @Body() dto: CreatePaymentBankDto,
  ) {
    return this.service.createBank(String(req.user.id), dto);
  }

  @Patch('catalog/:id')
  updateBank(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() dto: UpdatePaymentBankDto,
  ) {
    return this.service.updateBank(String(req.user.id), id, dto);
  }

  /** Banks enabled for the caller's branch (or ?branchId=). */
  @Get('enabled')
  resolveEnabled(
    @Request() req: { user: { id: string } },
    @Query('branchId') branchId?: string,
  ) {
    return this.service.resolveForCurrentUser(String(req.user.id), branchId);
  }

  @Patch('tenants/:tenantId')
  setTenantBanks(
    @Request() req: { user: { id: string } },
    @Param('tenantId') tenantId: string,
    @Body() dto: UpdateTenantPaymentBanksDto,
  ) {
    return this.service.setTenantEnabledBanksAsUser(
      String(req.user.id),
      tenantId,
      dto.enabledPaymentBankKeys,
    );
  }

  @Patch('branches/:branchId')
  setBranchBanks(
    @Request() req: { user: { id: string } },
    @Param('branchId') branchId: string,
    @Body() dto: UpdateBranchPaymentBanksDto,
  ) {
    return this.service.setBranchEnabledBanksAsUser(
      String(req.user.id),
      branchId,
      dto.enabledPaymentBankKeys === undefined
        ? null
        : dto.enabledPaymentBankKeys,
    );
  }
}
