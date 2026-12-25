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
import { QrMenuAdminService } from './admin/qr-menu-admin.service';
import { QrMenuGuestService } from './guest/qr-menu-guest.service';
import { QrMenuReadsService } from './reads/qr-menu-reads.service';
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
  providers: [
    QrMenuService,
    QrMenuReadsService,
    QrMenuGuestService,
    QrMenuAdminService,
  ],
  exports: [QrMenuService],
})
export class QrMenuModule {}
