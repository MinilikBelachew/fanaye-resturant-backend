import { BadRequestException, Injectable } from '@nestjs/common';
import { TelegramBackupService } from '../../telegram-backup.service';
import { DEFAULT_FOLDER_NAME } from '../shared/platform-drive-backup.constants';
import { PlatformDriveBackupConfigService } from '../shared/platform-drive-backup-config.service';
import { PlatformDriveBackupCryptoService } from '../shared/platform-drive-backup-crypto.service';
import { findPgDumpBinary } from '../shared/platform-drive-backup-dump.helpers';
import { PlatformDriveBackupRuntimeService } from '../shared/platform-drive-backup-runtime.service';
import { PlatformBackupInterval } from '../shared/platform-drive-backup.types';

@Injectable()
export class PlatformDriveBackupStatusService {
  constructor(
    private readonly configStore: PlatformDriveBackupConfigService,
    private readonly crypto: PlatformDriveBackupCryptoService,
    private readonly runtime: PlatformDriveBackupRuntimeService,
    private readonly telegram: TelegramBackupService,
  ) {}

  async getStatus() {
    const cfg = await this.configStore.loadConfig();
    const oauthConfigured = Boolean(
      this.crypto.getClientId() && this.crypto.getClientSecret(),
    );
    const encryptionConfigured = Boolean(this.crypto.getEncryptionPassphrase());
    const pgDumpAvailable = Boolean(findPgDumpBinary());

    return {
      oauthConfigured,
      encryptionConfigured,
      pgDumpAvailable,
      redirectUri: this.crypto.getRedirectUri(),
      isRunning: this.runtime.backupRunning,
      connected: Boolean(cfg.connected && cfg.refreshTokenEnc),
      email: cfg.email ?? null,
      displayName: cfg.displayName ?? null,
      connectedAt: cfg.connectedAt ?? null,
      folderId: cfg.folderId ?? null,
      folderName: cfg.folderName || DEFAULT_FOLDER_NAME,
      folderUrl: cfg.folderUrl ?? null,
      enabled: cfg.enabled,
      interval: cfg.interval,
      sendHour: cfg.sendHour,
      retentionCount: cfg.retentionCount,
      encryptBackups: cfg.encryptBackups,
      telegramChatId: cfg.telegramChatId ?? '',
      lastBackupAt: cfg.lastBackupAt ?? null,
      lastBackupStatus: cfg.lastBackupStatus ?? 'NEVER',
      lastBackupError: cfg.lastBackupError ?? null,
      lastBackupFileName: cfg.lastBackupFileName ?? null,
      lastBackupSizeBytes: cfg.lastBackupSizeBytes ?? null,
      lastBackupWebViewLink: cfg.lastBackupWebViewLink ?? null,
      history: cfg.history.slice(0, 20),
    };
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
    const cfg = await this.configStore.loadConfig();
    const validIntervals: PlatformBackupInterval[] = [
      'EVERY_6_HOURS',
      'TWICE_DAILY',
      'DAILY',
      'WEEKLY',
      'MANUAL',
    ];
    const interval =
      dto.interval && validIntervals.includes(dto.interval)
        ? dto.interval
        : cfg.interval;
    const sendHour =
      dto.sendHour !== undefined
        ? Math.max(0, Math.min(23, Math.floor(Number(dto.sendHour))))
        : cfg.sendHour;
    const retentionCount =
      dto.retentionCount !== undefined
        ? Math.max(3, Math.min(90, Math.floor(Number(dto.retentionCount))))
        : cfg.retentionCount;
    const folderName =
      dto.folderName?.trim() ? dto.folderName.trim().slice(0, 80) : cfg.folderName;
    const folderChanged = folderName !== cfg.folderName;

    const next = {
      ...cfg,
      enabled: dto.enabled !== undefined ? Boolean(dto.enabled) : cfg.enabled,
      interval,
      sendHour,
      retentionCount,
      encryptBackups:
        dto.encryptBackups !== undefined
          ? Boolean(dto.encryptBackups)
          : cfg.encryptBackups,
      folderName,
      ...(folderChanged ? { folderId: undefined, folderUrl: undefined } : {}),
      telegramChatId:
        dto.telegramChatId !== undefined
          ? dto.telegramChatId.trim()
          : cfg.telegramChatId,
    };
    await this.configStore.saveConfig(next);
    return this.getStatus();
  }

  async sendTestTelegramAlert(chatIdOverride?: string) {
    const cfg = await this.configStore.loadConfig();
    const chatId = (chatIdOverride?.trim() || cfg.telegramChatId || '').trim();
    if (!chatId) {
      throw new BadRequestException(
        'Enter your Admin Telegram Chat ID first, then click Test Telegram.',
      );
    }
    const ok = await this.telegram.sendMessage(
      chatId,
      `✅ <b>Restorch Super Admin Backup Alerts Connected!</b>\n\n` +
        `This chat (<code>${chatId}</code>) will receive notifications whenever a full platform Google Drive backup succeeds or fails.`,
    );
    if (!ok) {
      throw new BadRequestException(
        `Could not deliver Telegram message to Chat ID "${chatId}". Make sure you clicked Start on @${this.telegram.getBotUsername()} (or added the bot to your channel).`,
      );
    }
    if (chatIdOverride?.trim() && chatIdOverride.trim() !== cfg.telegramChatId) {
      cfg.telegramChatId = chatIdOverride.trim();
      await this.configStore.saveConfig(cfg);
    }
    return { success: true, chatId, botUsername: this.telegram.getBotUsername() };
  }

  async getScheduleConfig(): Promise<{
    connected: boolean;
    enabled: boolean;
    interval: PlatformBackupInterval;
    sendHour: number;
  }> {
    const cfg = await this.configStore.loadConfig();
    return {
      connected: Boolean(cfg.connected && cfg.refreshTokenEnc),
      enabled: cfg.enabled,
      interval: cfg.interval,
      sendHour: cfg.sendHour,
    };
  }
}
