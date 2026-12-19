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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { MenuService } from './menu.service';
import { MenuScanService } from './menu-scan.service';
import { MenuPriceRulesService } from './menu-price-rules.service';
import {
  CreateMenuItemDto,
  CreateModifierGroupDto,
  UpdateDefaultVipPercentDto,
  UpdateMenuItemDto,
} from './dto/menu-item.dto';
import {
  AdminMenuItemListResponseDto,
  AdminMenuItemResponseDto,
  AdminMenuMetaResponseDto,
  AdminModifierGroupListResponseDto,
  AdminModifierGroupResponseDto,
  VipPricingResponseDto,
} from './dto/menu-item-response.dto';
import {
  ImportScannedMenuDto,
  ImportScannedMenuResponseDto,
  MenuScanPreviewResponseDto,
} from './dto/menu-scan.dto';
import {
  CreateMenuPriceRuleDto,
  UpdateMenuPriceRuleDto,
} from './dto/price-rule.dto';
import {
  MenuPriceRuleListResponseDto,
  MenuPriceRulePreviewResponseDto,
  MenuPriceRuleResponseDto,
} from './dto/price-rule-response.dto';

@ApiTags('Menu admin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'admin',
  version: '1',
})
export class MenuAdminController {
  constructor(
    private readonly menu: MenuService,
    private readonly menuScan: MenuScanService,
    private readonly priceRules: MenuPriceRulesService,
  ) {}

  @Get('menu-meta')
  @ApiOkResponse({ type: AdminMenuMetaResponseDto })
  meta(@Request() request): Promise<AdminMenuMetaResponseDto> {
    return this.menu.meta(String(request.user.id));
  }

  @Get('modifier-groups')
  @ApiOkResponse({ type: AdminModifierGroupListResponseDto })
  listModifierGroups(
    @Request() request,
  ): Promise<AdminModifierGroupListResponseDto> {
    return this.menu.listModifierGroups(String(request.user.id));
  }

  @Post('modifier-groups')
  @ApiOkResponse({ type: AdminModifierGroupResponseDto })
  @HttpCode(HttpStatus.OK)
  createModifierGroup(
    @Request() request,
    @Body() dto: CreateModifierGroupDto,
  ): Promise<AdminModifierGroupResponseDto> {
    return this.menu.createModifierGroup(String(request.user.id), dto);
  }

  @Patch('modifier-groups/:id')
  @ApiOkResponse({ type: AdminModifierGroupResponseDto })
  updateModifierGroup(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateModifierGroupDto,
  ): Promise<AdminModifierGroupResponseDto> {
    return this.menu.updateModifierGroup(String(request.user.id), id, dto);
  }

  @Delete('modifier-groups/:id')
  @HttpCode(HttpStatus.OK)
  deleteModifierGroup(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ success: boolean }> {
    return this.menu.deleteModifierGroup(String(request.user.id), id);
  }

  @Get('menu-items')
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'stationId', required: false })
  @ApiOkResponse({ type: AdminMenuItemListResponseDto })
  list(
    @Request() request,
    @Query('q') q?: string,
    @Query('stationId') stationId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<AdminMenuItemListResponseDto> {
    return this.menu.list(String(request.user.id), {
      q,
      stationId,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('vip-pricing')
  @ApiOkResponse({ type: VipPricingResponseDto })
  vipPricing(@Request() request): Promise<VipPricingResponseDto> {
    return this.menu.getVipPricing(String(request.user.id));
  }

  @Patch('vip-pricing/default')
  @ApiOkResponse({ type: VipPricingResponseDto })
  updateDefaultVip(
    @Request() request,
    @Body() dto: UpdateDefaultVipPercentDto,
  ): Promise<VipPricingResponseDto> {
    return this.menu.updateDefaultVipPercent(String(request.user.id), dto);
  }

  @Get('menu/price-rules')
  @ApiOkResponse({ type: MenuPriceRuleListResponseDto })
  listPriceRules(@Request() request): Promise<MenuPriceRuleListResponseDto> {
    return this.priceRules.list(String(request.user.id));
  }

  @Get('menu/price-rules/active-preview')
  @ApiQuery({ name: 'at', required: false })
  @ApiOkResponse({ type: MenuPriceRulePreviewResponseDto })
  previewPriceRules(
    @Request() request,
    @Query('at') at?: string,
  ): Promise<MenuPriceRulePreviewResponseDto> {
    return this.priceRules.preview(String(request.user.id), at);
  }

  @Get('menu/price-rules/:id')
  @ApiOkResponse({ type: MenuPriceRuleResponseDto })
  getPriceRule(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<MenuPriceRuleResponseDto> {
    return this.priceRules.getOne(String(request.user.id), id);
  }

  @Post('menu/price-rules')
  @ApiOkResponse({ type: MenuPriceRuleResponseDto })
  @HttpCode(HttpStatus.OK)
  createPriceRule(
    @Request() request,
    @Body() dto: CreateMenuPriceRuleDto,
  ): Promise<MenuPriceRuleResponseDto> {
    return this.priceRules.create(String(request.user.id), dto);
  }

  @Patch('menu/price-rules/:id')
  @ApiOkResponse({ type: MenuPriceRuleResponseDto })
  updatePriceRule(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMenuPriceRuleDto,
  ): Promise<MenuPriceRuleResponseDto> {
    return this.priceRules.update(String(request.user.id), id, dto);
  }

  @Delete('menu/price-rules/:id')
  @HttpCode(HttpStatus.OK)
  endPriceRule(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ success: boolean }> {
    return this.priceRules.end(String(request.user.id), id);
  }

  // Static paths must be registered BEFORE :id routes
  @Post('menu-items/scan-from-image')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
      },
      required: ['file'],
    },
  })
  @ApiOkResponse({ type: MenuScanPreviewResponseDto })
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      // Compressed client uploads are typically <1.5MB; 3MB is headroom without
      // letting raw multi‑MB phone photos spike multer memoryStorage.
      limits: { fileSize: 3 * 1024 * 1024 },
    }),
  )
  scanFromImage(
    @Request() request,
    @UploadedFile() file: Express.Multer.File,
  ): Promise<MenuScanPreviewResponseDto> {
    return this.menuScan.scanFromImage(String(request.user.id), file);
  }

  @Post('menu-items/import-scanned')
  @ApiOkResponse({ type: ImportScannedMenuResponseDto })
  @HttpCode(HttpStatus.OK)
  importScanned(
    @Request() request,
    @Body() dto: ImportScannedMenuDto,
  ): Promise<ImportScannedMenuResponseDto> {
    return this.menuScan.importScanned(String(request.user.id), dto);
  }

  @Get('menu-items/:id')
  @ApiOkResponse({ type: AdminMenuItemResponseDto })
  getOne(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminMenuItemResponseDto> {
    return this.menu.getOne(String(request.user.id), id);
  }

  @Post('menu-items')
  @ApiOkResponse({ type: AdminMenuItemResponseDto })
  @HttpCode(HttpStatus.OK)
  create(
    @Request() request,
    @Body() dto: CreateMenuItemDto,
  ): Promise<AdminMenuItemResponseDto> {
    return this.menu.create(String(request.user.id), dto);
  }

  @Patch('menu-items/:id')
  @ApiOkResponse({ type: AdminMenuItemResponseDto })
  update(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMenuItemDto,
  ): Promise<AdminMenuItemResponseDto> {
    return this.menu.update(String(request.user.id), id, dto);
  }

  @Post('menu-items/:id/sold-out')
  @ApiOkResponse({ type: AdminMenuItemResponseDto })
  @HttpCode(HttpStatus.OK)
  soldOut(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminMenuItemResponseDto> {
    return this.menu.markSoldOut(String(request.user.id), id, true);
  }

  @Delete('menu-items/:id/sold-out')
  @ApiOkResponse({ type: AdminMenuItemResponseDto })
  clearSoldOut(
    @Request() request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminMenuItemResponseDto> {
    return this.menu.markSoldOut(String(request.user.id), id, false);
  }
}
