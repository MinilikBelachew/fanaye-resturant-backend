import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { AuthModule } from '../auth/auth.module';
import { IdentityModule } from '../identity/identity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { SiteModule } from '../site/site.module';
import { FloorController } from './floor.controller';
import { FloorKioskController } from './floor-kiosk.controller';
import { FloorKioskService } from './floor-kiosk.service';
import { FloorKioskUnlockLockoutService } from './floor-kiosk-unlock-lockout.service';
import { FloorLayoutController } from './floor-layout.controller';
import { FloorLayoutService } from './floor-layout.service';
import { FloorLayoutAccessService } from './layout/access/floor-layout-access.service';
import { FloorLayoutLocationsService } from './layout/locations/floor-layout-locations.service';
import { FloorLayoutReadsService } from './layout/reads/floor-layout-reads.service';
import { FloorLayoutTablesService } from './layout/tables/floor-layout-tables.service';
import { FloorService } from './floor.service';
import { FloorAccessService } from './access/floor-access.service';
import { FloorDispatcherService } from './dispatcher/floor-dispatcher.service';
import { FloorReadsService } from './reads/floor-reads.service';
import { FloorSessionsService } from './sessions/floor-sessions.service';
import { FloorIdempotencyService } from './shared/floor-idempotency.service';
import { SessionIdleMonitorService } from './session-idle-monitor.service';
import { StaffCoverageController } from './staff-coverage.controller';
import { StaffCoverageService } from './staff-coverage.service';
import { StaffCoverageAccessService } from './staff-coverage/access/staff-coverage-access.service';
import { StaffCoverageReadsService } from './staff-coverage/reads/staff-coverage-reads.service';
import { StaffCoverageShiftsService } from './staff-coverage/shifts/staff-coverage-shifts.service';
import { StaffCoverageStaffService } from './staff-coverage/staff/staff-coverage-staff.service';
import { StaffCoverageTablesService } from './staff-coverage/tables/staff-coverage-tables.service';
import { TableSessionsController } from './table-sessions.controller';
import { DispatcherController } from './dispatcher.controller';
import { WaiterPerformanceController } from './waiter-performance.controller';
import { WaiterPerformanceService } from './waiter-performance.service';
import { WaiterTablesController } from './waiter-tables.controller';

@Module({
  imports: [
    ConfigModule,
    JwtModule.register({}),
    AuthModule,
    IdentityModule,
    RealtimeModule,
    SiteModule,
  ],
  controllers: [
    FloorController,
    FloorKioskController,
    FloorLayoutController,
    StaffCoverageController,
    WaiterTablesController,
    TableSessionsController,
    DispatcherController,
    WaiterPerformanceController,
  ],
  providers: [
    FloorService,
    FloorAccessService,
    FloorReadsService,
    FloorSessionsService,
    FloorDispatcherService,
    FloorIdempotencyService,
    FloorKioskService,
    FloorKioskUnlockLockoutService,
    FloorLayoutService,
    FloorLayoutAccessService,
    FloorLayoutReadsService,
    FloorLayoutLocationsService,
    FloorLayoutTablesService,
    StaffCoverageService,
    StaffCoverageAccessService,
    StaffCoverageReadsService,
    StaffCoverageStaffService,
    StaffCoverageShiftsService,
    StaffCoverageTablesService,
    WaiterPerformanceService,
    SessionIdleMonitorService,
  ],
  exports: [
    FloorService,
    FloorLayoutService,
    StaffCoverageService,
    WaiterPerformanceService,
  ],
})
export class FloorModule {}
