import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { IdentityModule } from '../identity/identity.module';
import { InventoryModule } from '../inventory/inventory.module';
import { MenuAdminController } from './menu.controller';
import { MenuScanService } from './menu-scan.service';
import { MenuService } from './menu.service';
import { MenuPriceRulesService } from './menu-price-rules.service';
import { MenuAccessService } from './access/menu-access.service';
import { MenuItemsService } from './items/menu-items.service';
import { MenuModifiersService } from './modifiers/menu-modifiers.service';
import { MenuReadsService } from './reads/menu-reads.service';
import { MenuVipService } from './vip/menu-vip.service';

@Module({
  imports: [IdentityModule, ConfigModule, InventoryModule],
  controllers: [MenuAdminController],
  providers: [
    MenuService,
    MenuAccessService,
    MenuReadsService,
    MenuModifiersService,
    MenuItemsService,
    MenuVipService,
    MenuScanService,
    MenuPriceRulesService,
  ],
  exports: [MenuService, MenuPriceRulesService],
})
export class MenuModule {}
