import { Injectable, Logger } from '@nestjs/common';
import { OutboxChangeDto, SyncOutboxService } from '../sync-outbox.service';
import {
  getLocalHardwareFingerprint,
  SignedDesktopLicense,
  verifyDesktopLicenseSignature,
  writeLocalDesktopLicense,
} from '../desktop-license.util';
import { SyncFilesService } from '../files/sync-files.service';
import { SyncStateService } from '../state/sync-state.service';

@Injectable()
export class SyncCycleService {
  private readonly logger = new Logger('SyncService');

  constructor(
    private readonly syncOutboxService: SyncOutboxService,
    private readonly state: SyncStateService,
    private readonly files: SyncFilesService,
  ) {}

  triggerImmediateSync(delayMs = 1500): void {
    if (!this.state.isOfflineSyncEnabled()) return;
    if (this.state.isSyncing) {
      this.state.syncQueued = true;
      return;
    }
    if (this.state.immediateSyncTimer) {
      clearTimeout(this.state.immediateSyncTimer);
    }
    this.state.immediateSyncTimer = setTimeout(() => {
      this.state.immediateSyncTimer = null;
      this.runOfflineSyncCycle().catch(() => {});
    }, delayMs);
  }

  async runOfflineSyncCycle(): Promise<{
    status: string;
    message: string;
    pushedCount?: number;
    pulledCount?: number;
  }> {
    if (!this.state.isOfflineSyncEnabled()) {
      return {
        status: 'disabled',
        message: 'Offline sync is not enabled on this instance.',
      };
    }

    const cloudUrl = this.state.getCloudSyncUrl();
    const token = this.state.getCloudSyncToken();
    const tenantId = this.state.getTenantId();

    if (!cloudUrl || !tenantId) {
      return {
        status: 'skipped',
        message: 'Missing CLOUD_SYNC_URL or TENANT_ID.',
      };
    }

    if (this.state.isSyncing) {
      return { status: 'busy', message: 'Sync cycle already in progress.' };
    }

    this.state.isSyncing = true;
    try {
      // 1. Internet Check
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 6000);

      const healthRes = await fetch(`${cloudUrl}/backend/v1/health`, {
        signal: controller.signal,
      }).catch(() => null);

      clearTimeout(timeoutId);

      if (!healthRes || !healthRes.ok) {
        return {
          status: 'offline',
          message: 'Cloud server not reachable. Operating offline safely.',
        };
      }

      const { hardwareHash, deviceLabel } = getLocalHardwareFingerprint();
      const authHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'x-sync-token': token,
        'x-tenant-id': tenantId,
        'x-hardware-hash': hardwareHash,
        'x-device-label': deviceLabel,
      };

      // 1.5 License & Suspension Check-in (updates local signed license.json)
      const licenseCheckRes = await fetch(
        `${cloudUrl}/backend/v1/sync/license-check?tenantId=${encodeURIComponent(tenantId)}`,
        {
          method: 'GET',
          headers: authHeaders,
        },
      ).catch(() => null);

      if (licenseCheckRes && licenseCheckRes.ok) {
        const licData = (await licenseCheckRes.json().catch(() => null)) as {
          allowed?: boolean;
          status?: string;
          reason?: string;
          signedLicense?: SignedDesktopLicense | null;
        } | null;

        if (licData?.signedLicense) {
          const sigCheck = verifyDesktopLicenseSignature(
            licData.signedLicense,
            hardwareHash,
            tenantId,
          );
          if (sigCheck.valid) {
            writeLocalDesktopLicense(licData.signedLicense);
          }
        }

        if (licData && licData.allowed === false) {
          const msg =
            licData.reason ||
            'Offline access is suspended or unbound on Cloud.';
          this.logger.warn(`Cloud license check blocked sync: ${msg}`);
          return {
            status:
              licData.status === 'SUSPENDED' ? 'suspended' : 'error',
            message: msg,
          };
        }
      }

      let totalPushed = 0;
      let totalPulled = 0;

      // 2. PUSH PHASE: Drain local `sync_outbox` in batches
      for (let batchIdx = 0; batchIdx < 5; batchIdx++) {
        const pendingRows =
          await this.syncOutboxService.getPendingLocalOutbox(200);
        if (pendingRows.length === 0) break;

        const seqs = pendingRows.map((r) => r.seq);
        try {
          const relayedFileIds = await this.files.relayLocalFilesToCloud(
            pendingRows,
            cloudUrl,
            authHeaders,
            tenantId,
          );

          const outboxItems = pendingRows.filter(
            (r) =>
              !(
                r.tableName === 'file' &&
                r.operation === 'UPSERT' &&
                relayedFileIds.has(r.recordId)
              ),
          );

          if (outboxItems.length > 0) {
            const pushRes = await fetch(`${cloudUrl}/backend/v1/sync/push`, {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({
                tenantId,
                outboxItems,
              }),
            });

            if (!pushRes.ok) {
              const errText = await pushRes
                .text()
                .catch(() => pushRes.statusText);
              await this.syncOutboxService.markOutboxError(seqs, errText);
              this.logger.warn(
                `Cloud sync push rejected (${pushRes.status}): ${errText}`,
              );
              return {
                status: 'error',
                message: `Cloud rejected sync push (${pushRes.status}): ${errText}`,
              };
            }
          }

          await this.syncOutboxService.markOutboxSynced(seqs);
          totalPushed += pendingRows.length;

          if (pendingRows.length < 200) break;
        } catch (batchErr: any) {
          await this.syncOutboxService.markOutboxError(
            seqs,
            batchErr?.message || 'Push batch failed',
          );
          return {
            status: 'error',
            message: batchErr?.message || 'Push batch failed',
          };
        }
      }

      // 3. PULL PHASE: Fetch Cloud changes since `lastPulledSeq`
      let nextSeq = this.state.lastPulledSeq;
      for (let pageIdx = 0; pageIdx < 5; pageIdx++) {
        const pullUrl = `${cloudUrl}/backend/v1/sync/pull-changes?tenantId=${encodeURIComponent(tenantId)}&afterSeq=${encodeURIComponent(nextSeq)}&limit=200`;
        const pullRes = await fetch(pullUrl, {
          method: 'GET',
          headers: authHeaders,
        });

        if (!pullRes.ok) {
          const errText = await pullRes.text().catch(() => pullRes.statusText);
          this.logger.warn(
            `Cloud incremental pull failed (${pullRes.status}): ${errText}`,
          );
          break;
        }

        const pullData = (await pullRes.json()) as {
          changes: OutboxChangeDto[];
          nextSeq: string;
          hasMore: boolean;
        };

        const changes = Array.isArray(pullData?.changes)
          ? pullData.changes
          : [];
        if (changes.length > 0) {
          await this.files.cacheRemoteFilesForChanges(changes);
          const protectedKeys =
            await this.syncOutboxService.getLocalPendingKeys();
          const applied = await this.syncOutboxService.applyOutboxBatch(
            tenantId,
            changes,
            'PULL_TO_DESKTOP',
            protectedKeys,
          );
          totalPulled += applied.appliedCount;

          for (const deferred of applied.deferredItems) {
            const key = `${deferred.tableName}::${deferred.recordId}`;
            const existing = this.state.deferredPullRetries.get(key);
            const attempts = (existing?.attempts ?? 0) + 1;
            if (attempts <= 3) {
              this.state.deferredPullRetries.set(key, { item: deferred, attempts });
            } else {
              this.state.deferredPullRetries.delete(key);
              this.logger.warn(
                `Dropped deferred pull item ${key} after ${attempts - 1} failed retries.`,
              );
            }
          }
        }

        if (pullData?.nextSeq && /^\d+$/.test(String(pullData.nextSeq))) {
          nextSeq = String(pullData.nextSeq);
        }

        if (!pullData?.hasMore) break;
      }

      // Retry any previously deferred pull items now that newer parent rows may have arrived
      if (this.state.deferredPullRetries.size > 0) {
        const retryEntries = Array.from(this.state.deferredPullRetries.entries());
        const retryItems = retryEntries.map(([, v]) => v.item);
        const protectedKeys =
          await this.syncOutboxService.getLocalPendingKeys();
        const retried = await this.syncOutboxService.applyOutboxBatch(
          tenantId,
          retryItems,
          'PULL_TO_DESKTOP',
          protectedKeys,
        );
        totalPulled += retried.appliedCount;

        const stillFailedKeys = new Set(
          retried.deferredItems.map((d) => `${d.tableName}::${d.recordId}`),
        );
        for (const [key, entry] of retryEntries) {
          if (!stillFailedKeys.has(key)) {
            this.state.deferredPullRetries.delete(key);
          } else if (entry.attempts >= 3) {
            this.state.deferredPullRetries.delete(key);
            this.logger.warn(
              `Dropped deferred pull item ${key} after 3 failed retries.`,
            );
          } else {
            this.state.deferredPullRetries.set(key, {
              item: entry.item,
              attempts: entry.attempts + 1,
            });
          }
        }
      }

      const syncCompletedAt = new Date();
      this.state.persistSyncState(syncCompletedAt, nextSeq);

      if (totalPushed > 0 || totalPulled > 0) {
        this.logger.log(
          `Two-way sync complete: pushed ${totalPushed} local changes, pulled ${totalPulled} cloud changes.`,
        );
      }

      return {
        status: 'success',
        pushedCount: totalPushed,
        pulledCount: totalPulled,
        message: `Synced: pushed ${totalPushed} local changes and pulled ${totalPulled} cloud updates.`,
      };
    } catch (err: any) {
      this.logger.warn(`Sync attempt notice: ${err.message}`);
      return { status: 'error', message: err.message };
    } finally {
      this.state.isSyncing = false;
      if (this.state.syncQueued) {
        this.state.syncQueued = false;
        this.triggerImmediateSync(250);
      }
    }
  }
}
