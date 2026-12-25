import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../database/prisma.service';
import { SyncOutboxService } from '../sync-outbox.service';
import { SyncConfigDto } from '../shared/sync.dto';
import { SyncStateService } from '../state/sync-state.service';

@Injectable()
export class SyncStatusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncOutboxService: SyncOutboxService,
    private readonly eventEmitter: EventEmitter2,
    private readonly state: SyncStateService,
  ) {}

  async updateConfig(dto: SyncConfigDto) {
    if (dto.cloudSyncUrl !== undefined)
      this.state.runtimeCloudSyncUrl = dto.cloudSyncUrl;
    if (dto.tenantId !== undefined) this.state.runtimeTenantId = dto.tenantId;
    if (dto.cloudSyncToken !== undefined)
      this.state.runtimeCloudSyncToken = dto.cloudSyncToken;
    if (dto.offlineSyncEnabled !== undefined)
      this.state.runtimeOfflineSyncEnabled = dto.offlineSyncEnabled;

    this.state.persistEnvConfig({
      CLOUD_SYNC_URL: this.state.getCloudSyncUrl(),
      TENANT_ID: this.state.getTenantId(),
      CLOUD_SYNC_TOKEN: this.state.getCloudSyncToken(),
      OFFLINE_SYNC_ENABLED: this.state.isOfflineSyncEnabled() ? 'true' : 'false',
    });

    await this.syncOutboxService.ensureOutboxTriggers(
      this.state.isOfflineSyncEnabled() ? 'DESKTOP' : 'CLOUD',
    );

    if (this.state.isOfflineSyncEnabled()) {
      this.eventEmitter.emit('sync.enabled');
    }

    return this.getSyncStatus();
  }

  async getSyncStatus() {
    const cloudUrl = this.state.getCloudSyncUrl();
    const tenantId = this.state.getTenantId();
    const isEnabled = this.state.isOfflineSyncEnabled();

    let isCloudReachable = false;
    if (cloudUrl) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(`${cloudUrl}/backend/v1/health`, {
          signal: controller.signal,
        }).catch(() => null);
        clearTimeout(timeoutId);
        isCloudReachable = Boolean(res && res.ok);
      } catch {
        isCloudReachable = false;
      }
    }

    let pendingOrdersCount = 0;
    let pendingBillsCount = 0;
    let outboxStats = {
      pendingOutboxCount: 0,
      failedOutboxCount: 0,
      lastSyncError: null as string | null,
      pendingByCategory: {
        menusAndCatalog: 0,
        ordersAndBills: 0,
        filesAndMedia: 0,
        other: 0,
      },
    };

    try {
      outboxStats = await this.syncOutboxService.getOutboxStatusStats();
    } catch {
      // quiet fallback
    }

    if (tenantId) {
      try {
        const sinceDate =
          this.state.lastSyncedAt || new Date(Date.now() - 24 * 60 * 60 * 1000);
        pendingOrdersCount = await this.prisma.order.count({
          where: { tenantId, updatedAt: { gte: sinceDate } },
        });
        pendingBillsCount = await this.prisma.bill.count({
          where: { tenantId, updatedAt: { gte: sinceDate } },
        });
      } catch {
        // quiet fallback
      }
    }

    return {
      offlineSyncEnabled: isEnabled,
      cloudSyncUrl: cloudUrl,
      tenantId: tenantId,
      cloudReachable: isCloudReachable,
      lastSyncedAt: this.state.lastSyncedAt ? this.state.lastSyncedAt.toISOString() : null,
      lastPulledSeq: this.state.lastPulledSeq,
      pendingOrdersCount,
      pendingBillsCount,
      ...outboxStats,
      localServerIp: this.state.getLocalIpAddress(),
      availableIps: this.state.getAllLocalIpAddresses(),
    };
  }
}
