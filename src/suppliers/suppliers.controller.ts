import {
  Body,
  Controller,
  Delete,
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
  CreateSupplierDto,
  CreateSupplierProductDto,
  ListSuppliersQueryDto,
  RateSupplierDto,
  UpdateSupplierDto,
  UpdateSupplierProductDto,
} from './dto/suppliers.dto';
import { SuppliersService } from './suppliers.service';

@ApiTags('Suppliers')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'suppliers',
  version: '1',
})
export class SuppliersController {
  constructor(private readonly suppliers: SuppliersService) {}

  @Get('tenant/catalog-options')
  listCatalogOptions(@Request() req: { user: { id: string } }) {
    return this.suppliers.listCatalogOptions(req.user.id);
  }

  @Get('tenant')
  listForTenant(
    @Request() req: { user: { id: string } },
    @Query() query: ListSuppliersQueryDto,
  ) {
    return this.suppliers.listForTenant(req.user.id, query);
  }

  @Get('tenant/:idOrSlug')
  getDetail(
    @Request() req: { user: { id: string } },
    @Param('idOrSlug') idOrSlug: string,
  ) {
    return this.suppliers.getDetailForTenant(req.user.id, idOrSlug);
  }

  @Post('tenant/:id/rating')
  rateSupplier(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() dto: RateSupplierDto,
  ) {
    return this.suppliers.rateSupplier(req.user.id, id, dto);
  }

  @Get('admin')
  listForAdmin(
    @Request() req: { user: { id: string } },
    @Query() query: ListSuppliersQueryDto,
  ) {
    return this.suppliers.listForAdmin(req.user.id, query);
  }

  @Post('admin/seed-defaults')
  seedDefaults(@Request() req: { user: { id: string } }) {
    return this.suppliers.seedDefaultsForAdmin(req.user.id);
  }

  @Post('admin')
  createSupplier(
    @Request() req: { user: { id: string } },
    @Body() dto: CreateSupplierDto,
  ) {
    return this.suppliers.createSupplier(req.user.id, dto);
  }

  @Patch('admin/:id')
  updateSupplier(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() dto: UpdateSupplierDto,
  ) {
    return this.suppliers.updateSupplier(req.user.id, id, dto);
  }

  @Delete('admin/:id')
  deleteSupplier(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
  ) {
    return this.suppliers.deleteSupplier(req.user.id, id);
  }

  @Post('admin/:supplierId/products')
  createProduct(
    @Request() req: { user: { id: string } },
    @Param('supplierId') supplierId: string,
    @Body() dto: CreateSupplierProductDto,
  ) {
    return this.suppliers.createProduct(req.user.id, supplierId, dto);
  }

  @Patch('admin/products/:productId')
  updateProduct(
    @Request() req: { user: { id: string } },
    @Param('productId') productId: string,
    @Body() dto: UpdateSupplierProductDto,
  ) {
    return this.suppliers.updateProduct(req.user.id, productId, dto);
  }

  @Delete('admin/products/:productId')
  deleteProduct(
    @Request() req: { user: { id: string } },
    @Param('productId') productId: string,
  ) {
    return this.suppliers.deleteProduct(req.user.id, productId);
  }
}
