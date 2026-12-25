import { CashCustodyOverviewResponseDto } from './dto/cash-custody-overview.dto';
import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { DailyCloseService } from '../daily-close/daily-close.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import {
  InitiateCashDropDto,
  ReceiveCashDropDto,
  ResolveCashDropDisputeDto,
} from './dto/cash-drop.dto';
import {
  CashDropDto,
  CashDropQueueResponseDto,
  ReceiveCashDropResponseDto,
  WaiterCashSummaryDto,
} from './dto/cash-drop-response.dto';
import { CashCustodyDropsService } from './drops/cash-custody-drops.service';
import { CashCustodyReadsService } from './reads/cash-custody-reads.service';

@Injectable()
export class CashCustodyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly dailyClose: DailyCloseService,
    private readonly casl: CaslService,
    private readonly reads: CashCustodyReadsService,
    private readonly drops: CashCustodyDropsService,
  ) {}

  async waiterCashSummary(userId: string): Promise<WaiterCashSummaryDto> {
    return this.reads.waiterCashSummary(userId);
  }

  async initiateDrop(
    userId: string,
    dto: InitiateCashDropDto,
    idempotencyKey?: string,
  ): Promise<CashDropDto> {
    return this.drops.initiateDrop(userId, dto, idempotencyKey);
  }

  async listCashierDrops(
    userId: string,
    statusQuery?: string,
    dateFilter?: string,
    pageRaw?: number,
    limitRaw?: number,
  ): Promise<CashDropQueueResponseDto> {
    return this.reads.listCashierDrops(
      userId,
      statusQuery,
      dateFilter,
      pageRaw,
      limitRaw,
    );
  }

  async listWaiterDrops(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
  ): Promise<CashDropQueueResponseDto> {
    return this.reads.listWaiterDrops(userId, pageRaw, limitRaw);
  }

  async receiveDrop(
    userId: string,
    cashDropId: string,
    dto: ReceiveCashDropDto,
    idempotencyKey?: string,
  ): Promise<ReceiveCashDropResponseDto> {
    return this.drops.receiveDrop(userId, cashDropId, dto, idempotencyKey);
  }

  async resolveDispute(
    userId: string,
    disputeId: string,
    dto: ResolveCashDropDisputeDto,
    idempotencyKey?: string,
  ): Promise<CashDropDto> {
    return this.drops.resolveDispute(userId, disputeId, dto, idempotencyKey);
  }

  async getCashCustodyOverview(
    userId: string,
    targetBranchId?: string,
    dateFilter?: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<CashCustodyOverviewResponseDto> {
    return this.reads.getCashCustodyOverview(
      userId,
      targetBranchId,
      dateFilter,
      fromDate,
      toDate,
    );
  }
}
