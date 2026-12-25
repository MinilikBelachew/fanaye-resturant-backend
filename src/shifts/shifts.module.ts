import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { ShiftsController } from './shifts.controller';
import { ShiftsService } from './shifts.service';
import { ShiftsCashService } from './cash/shifts-cash.service';
import { ShiftsHandoversService } from './handovers/shifts-handovers.service';
import { ShiftsManagerService } from './manager/shifts-manager.service';
import { ShiftsReadsService } from './reads/shifts-reads.service';
import { ShiftsSessionsService } from './sessions/shifts-sessions.service';

@Module({
  imports: [IdentityModule],
  controllers: [ShiftsController],
  providers: [
    ShiftsService,
    ShiftsCashService,
    ShiftsReadsService,
    ShiftsSessionsService,
    ShiftsHandoversService,
    ShiftsManagerService,
  ],
  exports: [ShiftsService],
})
export class ShiftsModule {}
