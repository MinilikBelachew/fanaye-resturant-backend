import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';
import { TelegramBackupService } from './telegram-backup.service';
import { PlatformDriveBackupOauthService } from './drive/oauth/platform-drive-backup-oauth.service';
import { PlatformDriveBackupRunService } from './drive/run/platform-drive-backup-run.service';
import { PlatformDriveBackupStatusService } from './drive/status/platform-drive-backup-status.service';
import { PlatformDriveBackupCryptoService } from './drive/shared/platform-drive-backup-crypto.service';
import { PlatformBackupInterval } from './drive/shared/platform-drive-backup.types';

export type {
  PlatformBackupHistoryItem,
  PlatformBackupInterval,
} from './drive/shared/platform-drive-backup.types';

@Injectable()
export class PlatformDriveBackupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly telegram: TelegramBackupService,
    private readonly crypto: PlatformDriveBackupCryptoService,
    private readonly oauth: PlatformDriveBackupOauthService,
    private readonly status: PlatformDriveBackupStatusService,
    private readonly run: PlatformDriveBackupRunService,
  ) {}

  getRedirectUri(): string {
    return this.crypto.getRedirectUri();
  }

  getFrontendRedirectBase(locale = 'en'): string {
    return this.crypto.getFrontendRedirectBase(locale);
  }

  async getStatus() {
    return this.status.getStatus();
  }

  getAuthUrl(userId: string, locale = 'en'): { url: string; redirectUri: string } {
    return this.oauth.getAuthUrl(userId, locale);
  }

  async handleOAuthCallback(
    code: string,
    state: string,
  ): Promise<{ redirectUrl: string }> {
    return this.oauth.handleOAuthCallback(code, state);
  }

  async disconnect(): Promise<{ success: boolean }> {
    return this.oauth.disconnect();
  }

  async updateSettings(dto: {
    enabled?: boolean;
    interval?: PlatformBackupInterval;
    sendHour?: number;
    retentionCount?: number;
    encryptBackups?: boolean;
    folderName?: string;
    telegramChatId?: string;
  }) {
    return this.status.updateSettings(dto);
  }

  async sendTestTelegramAlert(chatIdOverride?: string) {
    return this.status.sendTestTelegramAlert(chatIdOverride);
  }

  async getScheduleConfig(): Promise<{
    connected: boolean;
    enabled: boolean;
    interval: PlatformBackupInterval;
    sendHour: number;
  }> {
    return this.status.getScheduleConfig();
  }

  async runFullBackup(triggeredBy: 'MANUAL' | 'CRON' = 'MANUAL') {
    return this.run.runFullBackup(triggeredBy);
  }
}
