import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../database/prisma.module';
import { IdentityModule } from '../identity/identity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { SuperAdminController } from './super-admin.controller';
import { SuperAdminService } from './super-admin.service';
import {
  ClientMonitoringController,
  SystemMonitoringController,
} from './system-monitoring.controller';
import { SystemMonitoringService } from './system-monitoring.service';

@Module({
  imports: [
    PrismaModule,
    IdentityModule,
    RealtimeModule,
    JwtModule.register({}),
  ],
  controllers: [
    SuperAdminController,
    SystemMonitoringController,
    ClientMonitoringController,
  ],
  providers: [SuperAdminService, SystemMonitoringService],
  exports: [SuperAdminService, SystemMonitoringService],
})
export class SuperAdminModule {}

