import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { CaslService } from '../casl/casl.service';
import {
  ActiveShiftSummaryDto,
  ManagerForceClockOutDto,
  ManagerForceClockOutResponseDto,
  ManagerForceCloseCashierDrawerDto,
  ManagerForceCloseCashierResponseDto,
} from './dto/manager-force-clock-out.dto';
import { ClockInDto } from './dto/clock-in.dto';
import { ClockOutDto } from './dto/clock-out.dto';
import { CurrentShiftResponseDto } from './dto/current-shift-response.dto';
import {
  HandoverCandidateDto,
  ShiftHandoverDetailDto,
  ShiftHandoverDto,
  ShiftHandoverResponseDto,
  ShiftHandoversResponseDto,
  WaiterShiftHandoverDto,
  WaiterShiftHandoverResponseDto,
} from './dto/shift-handover.dto';
import { ShiftsCashService } from './cash/shifts-cash.service';
import { ShiftsHandoversService } from './handovers/shifts-handovers.service';
import { ShiftsManagerService } from './manager/shifts-manager.service';
import { ShiftsReadsService } from './reads/shifts-reads.service';
import { ShiftsSessionsService } from './sessions/shifts-sessions.service';

@Injectable()
export class ShiftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identityContext: IdentityContextService,
    private readonly casl: CaslService,
    private readonly reads: ShiftsReadsService,
    private readonly sessions: ShiftsSessionsService,
    private readonly handovers: ShiftsHandoversService,
    private readonly manager: ShiftsManagerService,
    private readonly cash: ShiftsCashService,
  ) {}

  async getCurrent(userId: string): Promise<CurrentShiftResponseDto> {
    return this.reads.getCurrent(userId);
  }

  async clockIn(
    userId: string,
    dto: ClockInDto,
  ): Promise<CurrentShiftResponseDto> {
    return this.sessions.clockIn(userId, dto);
  }

  async clockOut(
    userId: string,
    shiftSessionId: string,
    dto: ClockOutDto,
  ): Promise<CurrentShiftResponseDto> {
    return this.sessions.clockOut(userId, shiftSessionId, dto);
  }

  async getHandoverCandidates(userId: string): Promise<HandoverCandidateDto[]> {
    return this.reads.getHandoverCandidates(userId);
  }

  async handover(
    userId: string,
    dto: ShiftHandoverDto,
  ): Promise<ShiftHandoverResponseDto> {
    return this.handovers.handover(userId, dto);
  }

  async getWaiterHandoverCandidates(
    userId: string,
  ): Promise<HandoverCandidateDto[]> {
    return this.reads.getWaiterHandoverCandidates(userId);
  }

  async waiterHandover(
    userId: string,
    dto: WaiterShiftHandoverDto,
  ): Promise<WaiterShiftHandoverResponseDto> {
    return this.handovers.waiterHandover(userId, dto);
  }

  async listManagerActiveSessions(
    userId: string,
  ): Promise<ActiveShiftSummaryDto[]> {
    return this.reads.listManagerActiveSessions(userId);
  }

  async listManagerHandovers(
    userId: string,
    query: {
      from?: string;
      to?: string;
      kind?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {},
  ): Promise<ShiftHandoversResponseDto> {
    return this.reads.listManagerHandovers(userId, query);
  }

  async getManagerHandoverDetail(
    userId: string,
    handoverId: string,
  ): Promise<ShiftHandoverDetailDto> {
    return this.reads.getManagerHandoverDetail(userId, handoverId);
  }

  async managerForceClockOut(
    userId: string,
    dto: ManagerForceClockOutDto,
  ): Promise<ManagerForceClockOutResponseDto> {
    return this.manager.managerForceClockOut(userId, dto);
  }

  async managerForceCloseCashierDrawer(
    userId: string,
    dto: ManagerForceCloseCashierDrawerDto,
  ): Promise<ManagerForceCloseCashierResponseDto> {
    return this.manager.managerForceCloseCashierDrawer(userId, dto);
  }
}
