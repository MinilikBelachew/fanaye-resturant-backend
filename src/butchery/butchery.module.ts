import { InventoryModule } from '../inventory/inventory.module';
import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { ButcheryController } from './butchery.controller';
import { ButcheryService } from './butchery.service';

@Module({
  imports: [InventoryModule, IdentityModule, RealtimeModule],
  controllers: [ButcheryController],
  providers: [ButcheryService],
  exports: [ButcheryService],
})
export class ButcheryModule {}
