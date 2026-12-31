import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Client } from 'pg';
import { SyncService } from './sync.service';
import { isWorkerRoleEnabled } from '../config/runtime-role';

@Injectable()
export class SyncCronService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SyncCronService.name);
  private timer: NodeJS.Timeout | null = null;
  private pgNotifyClient: Client | null = null;
  private isDestroyed = false;

  constructor(
    private readonly syncService: SyncService,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit() {
    if (!isWorkerRoleEnabled()) {
      this.logger.log('SyncCronService skipped (APP_ROLE is not worker/all).');
      return;
    }
    if (this.syncService.isOfflineSyncEnabled()) {
      this.startSyncLoop();
    }
  }

  @OnEvent('sync.enabled')
  handleSyncEnabled() {
    if (!isWorkerRoleEnabled()) return;
    this.startSyncLoop();
  }

  private startSyncLoop() {
    if (this.timer) return;
    if (!this.syncService.isOfflineSyncEnabled()) return;

    this.logger.log(
      'Offline Automatic Sync worker initialized (immediate on local change + 45s fallback).',
    );

    setTimeout(() => {
      this.syncService.runOfflineSyncCycle().catch(() => {});
    }, 5000);

    this.timer = setInterval(async () => {
      try {
        await this.syncService.runOfflineSyncCycle();
      } catch (err: any) {
        this.logger.debug(`Sync tick: ${err.message}`);
      }
    }, 45_000);

    void this.startOutboxListener();
  }

  private async startOutboxListener() {
    if (this.isDestroyed || this.pgNotifyClient) return;
    const databaseUrl = this.configService.get<string>('DATABASE_URL', {
      infer: true,
    });
    if (!databaseUrl) return;

    try {
      const client = new Client({ connectionString: databaseUrl });
      client.on('error', (err) => {
        this.logger.debug(`Outbox listener notice: ${err.message}`);
      });
      client.on('end', () => {
        if (this.pgNotifyClient === client) {
          this.pgNotifyClient = null;
        }
        if (!this.isDestroyed && this.syncService.isOfflineSyncEnabled()) {
          setTimeout(() => void this.startOutboxListener(), 15_000);
        }
      });
      client.on('notification', () => {
        this.syncService.triggerImmediateSync(1500);
      });

      await client.connect();
      await client.query('LISTEN restorch_outbox_changed;');
      this.pgNotifyClient = client;
    } catch (err: any) {
      this.logger.debug(`Outbox listener skipped: ${err.message}`);
      if (!this.isDestroyed && this.syncService.isOfflineSyncEnabled()) {
        setTimeout(() => void this.startOutboxListener(), 15_000);
      }
    }
  }

  async onModuleDestroy() {
    this.isDestroyed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.pgNotifyClient) {
      const client = this.pgNotifyClient;
      this.pgNotifyClient = null;
      await client.end().catch(() => {});
    }
  }
}

