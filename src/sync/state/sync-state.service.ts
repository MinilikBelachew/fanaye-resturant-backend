import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AllConfigType } from '../../config/config.type';
import { OutboxChangeDto } from '../sync-outbox.service';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

@Injectable()
export class SyncStateService {
  private readonly logger = new Logger('SyncService');
  isSyncing = false;
  syncQueued = false;
  immediateSyncTimer: NodeJS.Timeout | null = null;
  readonly deferredPullRetries = new Map<
    string,
    { item: OutboxChangeDto; attempts: number }
  >();
  lastSyncedAt: Date | null = null;
  lastPulledSeq = '0';

  runtimeCloudSyncUrl: string | null = null;
  runtimeTenantId: string | null = null;
  runtimeCloudSyncToken: string | null = null;
  runtimeOfflineSyncEnabled: boolean | null = null;

  constructor(private readonly configService: ConfigService<AllConfigType>) {
    const persisted = this.loadPersistedSyncState();
    this.lastSyncedAt = persisted.lastSyncedAt;
    this.lastPulledSeq = persisted.lastPulledSeq;
  }

  getSyncStatePath(): string {
    return path.resolve(process.cwd(), 'sync-state.json');
  }

  loadPersistedSyncState(): {
    lastSyncedAt: Date | null;
    lastPulledSeq: string;
  } {
    let lastSyncedAt: Date | null = null;
    let lastPulledSeq = '0';
    try {
      const statePath = this.getSyncStatePath();
      if (!fs.existsSync(statePath)) return { lastSyncedAt, lastPulledSeq };
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (raw?.lastSyncedAt) {
        const parsed = new Date(raw.lastSyncedAt);
        if (!Number.isNaN(parsed.getTime())) {
          lastSyncedAt = parsed;
        }
      }
      if (raw?.lastPulledSeq && /^\d+$/.test(String(raw.lastPulledSeq))) {
        lastPulledSeq = String(raw.lastPulledSeq);
      }
    } catch {
      // ignore corrupt state file
    }
    return { lastSyncedAt, lastPulledSeq };
  }

  persistSyncState(date: Date, pulledSeq?: string) {
    this.lastSyncedAt = date;
    if (pulledSeq && /^\d+$/.test(pulledSeq)) {
      this.lastPulledSeq = pulledSeq;
    }
    try {
      fs.writeFileSync(
        this.getSyncStatePath(),
        JSON.stringify(
          {
            lastSyncedAt: date.toISOString(),
            lastPulledSeq: this.lastPulledSeq,
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch (err: any) {
      this.logger.warn(`Could not persist sync-state.json: ${err.message}`);
    }
  }

  isOfflineSyncEnabled(): boolean {
    if (this.runtimeOfflineSyncEnabled !== null) {
      return this.runtimeOfflineSyncEnabled;
    }
    const val = this.configService.get<string>('OFFLINE_SYNC_ENABLED' as any, {
      infer: true,
    });
    return val === 'true' || val === '1';
  }

  getCloudSyncUrl(): string {
    if (this.runtimeCloudSyncUrl !== null) {
      return this.runtimeCloudSyncUrl.replace(/\/+$/, '');
    }
    return (
      this.configService.get<string>('CLOUD_SYNC_URL' as any, {
        infer: true,
      }) || ''
    ).replace(/\/+$/, '');
  }

  getCloudSyncToken(): string {
    if (this.runtimeCloudSyncToken !== null) {
      return this.runtimeCloudSyncToken;
    }
    return (
      this.configService.get<string>('CLOUD_SYNC_TOKEN' as any, {
        infer: true,
      }) || ''
    );
  }

  getTenantId(): string {
    if (this.runtimeTenantId !== null) {
      return this.runtimeTenantId;
    }
    return (
      this.configService.get<string>('TENANT_ID' as any, { infer: true }) || ''
    );
  }

  persistEnvConfig(vars: Record<string, string>) {
    try {
      const envPath = path.resolve(process.cwd(), '.env');
      let content = '';
      if (fs.existsSync(envPath)) {
        content = fs.readFileSync(envPath, 'utf8');
      }

      for (const [key, value] of Object.entries(vars)) {
        const regex = new RegExp(`^${key}=.*$`, 'm');
        if (regex.test(content)) {
          content = content.replace(regex, `${key}=${value}`);
        } else {
          content += `\n${key}=${value}`;
        }
      }

      fs.writeFileSync(envPath, content.trim() + '\n', 'utf8');
      this.logger.log(`Persisted sync configuration to ${envPath}`);
    } catch (err: any) {
      this.logger.warn(`Could not persist to .env: ${err.message}`);
    }
  }

  getLocalIpAddress(): string {
    const all = this.getAllLocalIpAddresses();
    return all.length > 0 ? all[0].ip : 'localhost';
  }

  getAllLocalIpAddresses(): { name: string; ip: string }[] {
    const list: { name: string; ip: string }[] = [];
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      const ifaceList = interfaces[name] || [];
      for (const iface of ifaceList) {
        if (
          iface.family === 'IPv4' &&
          !iface.internal &&
          !iface.address.startsWith('169.254.')
        ) {
          list.push({ name, ip: iface.address });
        }
      }
    }
    return list;
  }
}
