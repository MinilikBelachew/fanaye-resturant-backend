import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { InventoryService } from '../inventory/inventory.service';
import {
  CreateDailyCloseDto,
  VersionedDailyCloseDto,
} from './dto/daily-close.dto';
import {
  DailyCloseListResponseDto,
  DailyCloseLockResponseDto,
  DailyClosePreviewResponseDto,
  DailyCloseResponseDto,
} from './dto/daily-close-response.dto';
import { DailyCloseAccessService } from './access/daily-close-access.service';
import { DailyCloseMutationsService } from './mutations/daily-close-mutations.service';
import { DailyCloseReadsService } from './reads/daily-close-reads.service';
import { DailyCloseSnapshotService } from './snapshot/daily-close-snapshot.service';
import { DailyCloseIdempotencyService } from './shared/daily-close-idempotency.service';

@Injectable()
export class DailyCloseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly inventory: InventoryService,
    private readonly access: DailyCloseAccessService,
    private readonly idempotency: DailyCloseIdempotencyService,
    private readonly snapshot: DailyCloseSnapshotService,
    private readonly reads: DailyCloseReadsService,
    private readonly mutations: DailyCloseMutationsService,
  ) {}

  async financialAudit(
    userId: string,
    from: string,
    to: string,
    page?: string,
  ) {
    return this.reads.financialAudit(userId, from, to, page);
  }

  async preview(
    userId: string,
    businessDateRaw?: string,
  ): Promise<DailyClosePreviewResponseDto> {
    return this.reads.preview(userId, businessDateRaw);
  }

  async create(
    userId: string,
    dto: CreateDailyCloseDto,
    idempotencyKey?: string,
  ): Promise<DailyCloseResponseDto> {
    return this.mutations.create(userId, dto, idempotencyKey);
  }

  async refresh(
    userId: string,
    dailyCloseId: string,
  ): Promise<DailyCloseResponseDto> {
    return this.mutations.refresh(userId, dailyCloseId);
  }

  async approve(
    userId: string,
    dailyCloseId: string,
    dto: VersionedDailyCloseDto,
  ): Promise<DailyCloseResponseDto> {
    return this.mutations.approve(userId, dailyCloseId, dto);
  }

  async lock(
    userId: string,
    dailyCloseId: string,
    dto: VersionedDailyCloseDto,
    idempotencyKey?: string,
  ): Promise<DailyCloseLockResponseDto> {
    return this.mutations.lock(userId, dailyCloseId, dto, idempotencyKey);
  }

  async list(
    userId: string,
    query: { from?: string; to?: string; status?: string },
  ): Promise<DailyCloseListResponseDto> {
    return this.reads.list(userId, query);
  }

  async getOne(
    userId: string,
    dailyCloseId: string,
  ): Promise<DailyCloseResponseDto> {
    return this.reads.getOne(userId, dailyCloseId);
  }

  /**
   * Blocks new orders, payments, and cash drops once the business day is locked.
   */
  async assertBusinessDayNotLocked(
    branchId: string,
    businessDate: Date,
  ): Promise<void> {
    return this.access.assertBusinessDayNotLocked(branchId, businessDate);
  }
}
