import { Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { InventoryModule } from '../inventory/inventory.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { SiteModule } from '../site/site.module';
import {
  AdminQrMenuController,
  PublicQrMenuController,
} from './qr-menu.controller';
import { QrMenuService } from './qr-menu.service';

@Module({
  imports: [
    PrismaModule,
    IdentityModule,
    InventoryModule,
    RealtimeModule,
    SiteModule,
  ],
  controllers: [PublicQrMenuController, AdminQrMenuController],
  providers: [QrMenuService],
  exports: [QrMenuService],
})
export class QrMenuModule {}
