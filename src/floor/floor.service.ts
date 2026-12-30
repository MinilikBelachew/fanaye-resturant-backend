import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { CaslService } from '../casl/casl.service';
import {
  StartTableSessionDto,
  UpdateTableSessionCustomerDto,
} from './dto/start-table-session.dto';
import {
  CloseTableSessionDto,
  ForceCloseSessionDto,
} from './dto/close-table-session.dto';
import { MoveTableSessionDto } from './dto/move-table-session.dto';
import { ChangeTableWaiterDto } from './dto/change-table-waiter.dto';
import { ActiveWaiterColleaguesResponseDto } from './dto/active-waiter-colleagues.dto';
import {
  DispatcherCallOpenedDto,
  OpenCallPickupDto,
} from './dto/open-call-pickup.dto';
import { FloorTablesResponseDto } from './dto/floor-tables-response.dto';
import { DispatcherBoardResponseDto } from './dto/dispatcher-board.dto';
import { TableSessionResponseDto } from './dto/table-session-response.dto';
import { FloorAccessService } from './access/floor-access.service';
import { FloorDispatcherService } from './dispatcher/floor-dispatcher.service';
import { FloorReadsService } from './reads/floor-reads.service';
import { FloorSessionsService } from './sessions/floor-sessions.service';
import { FloorIdempotencyService } from './shared/floor-idempotency.service';

@Injectable()
export class FloorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly reads: FloorReadsService,
    private readonly sessions: FloorSessionsService,
    private readonly dispatcher: FloorDispatcherService,
    private readonly access: FloorAccessService,
    private readonly idempotency: FloorIdempotencyService,
  ) {}

  async listFloor(userId: string): Promise<FloorTablesResponseDto> {
    return this.reads.listFloor(userId);
  }

  async listWaiterTables(
    userId: string,
    view: string = 'all',
  ): Promise<FloorTablesResponseDto> {
    return this.reads.listWaiterTables(userId, view);
  }

  async startSession(
    userId: string,
    dto: StartTableSessionDto,
    idempotencyKey?: string,
  ): Promise<TableSessionResponseDto> {
    return this.sessions.startSession(userId, dto, idempotencyKey);
  }

  async getSession(
    userId: string,
    sessionId: string,
  ): Promise<TableSessionResponseDto> {
    return this.reads.getSession(userId, sessionId);
  }

  async closeSession(
    userId: string,
    sessionId: string,
    dto: CloseTableSessionDto,
    idempotencyKey?: string,
  ): Promise<TableSessionResponseDto> {
    return this.sessions.closeSession(userId, sessionId, dto, idempotencyKey);
  }

  async forceCloseSession(
    userId: string,
    sessionId: string,
    dto: ForceCloseSessionDto,
  ): Promise<TableSessionResponseDto> {
    return this.sessions.forceCloseSession(userId, sessionId, dto);
  }

  async listActiveWaiterColleagues(
    userId: string,
  ): Promise<ActiveWaiterColleaguesResponseDto> {
    return this.reads.listActiveWaiterColleagues(userId);
  }

  async changeSessionWaiter(
    userId: string,
    sessionId: string,
    dto: ChangeTableWaiterDto,
  ): Promise<TableSessionResponseDto> {
    return this.sessions.changeSessionWaiter(userId, sessionId, dto);
  }

  async updateSessionCustomerName(
    userId: string,
    sessionId: string,
    dto: UpdateTableSessionCustomerDto,
  ): Promise<TableSessionResponseDto> {
    return this.sessions.updateCustomerName(userId, sessionId, dto);
  }

  async moveSession(
    userId: string,
    sessionId: string,
    dto: MoveTableSessionDto,
  ): Promise<TableSessionResponseDto> {
    return this.sessions.moveSession(userId, sessionId, dto);
  }

  async listDispatcherBoard(
    userId: string,
  ): Promise<DispatcherBoardResponseDto> {
    return this.reads.listDispatcherBoard(userId);
  }

  async listDispatcherUnpaidBills(
    userId: string,
    opts?: { from?: string; to?: string },
  ) {
    return this.reads.listDispatcherUnpaidBills(userId, opts);
  }

  async openCallPickup(
    userId: string,
    dto: OpenCallPickupDto,
  ): Promise<DispatcherCallOpenedDto> {
    return this.dispatcher.openCallPickup(userId, dto);
  }
}
