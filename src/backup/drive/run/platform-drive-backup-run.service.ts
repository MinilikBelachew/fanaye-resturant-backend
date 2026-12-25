import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TelegramBackupService } from '../../telegram-backup.service';
import { DEFAULT_FOLDER_NAME } from '../shared/platform-drive-backup.constants';
import { PlatformDriveBackupConfigService } from '../shared/platform-drive-backup-config.service';
import { PlatformDriveBackupCryptoService } from '../shared/platform-drive-backup-crypto.service';
import {
  encryptFileOpenSslCompatible,
  execPgDump,
  findPgDumpBinary,
  getPgDumpDatabaseUrl,
} from '../shared/platform-drive-backup-dump.helpers';
import { PlatformDriveBackupRuntimeService } from '../shared/platform-drive-backup-runtime.service';
import { PlatformBackupHistoryItem } from '../shared/platform-drive-backup.types';
import { PlatformDriveBackupDriveService } from '../drive/platform-drive-backup-drive.service';

@Injectable()
export class PlatformDriveBackupRunService {
  private readonly logger = new Logger('PlatformDriveBackupService');

  constructor(
    private readonly config: ConfigService,
    private readonly telegram: TelegramBackupService,
    private readonly configStore: PlatformDriveBackupConfigService,
    private readonly crypto: PlatformDriveBackupCryptoService,
    private readonly runtime: PlatformDriveBackupRuntimeService,
    private readonly drive: PlatformDriveBackupDriveService,
  ) {}

  async runFullBackup(triggeredBy: 'MANUAL' | 'CRON' = 'MANUAL') {
    if (this.runtime.backupRunning) {
      throw new ConflictException('A full platform backup is already running.');
    }
    const cfg = await this.configStore.loadConfig();
    if (!cfg.connected || !cfg.refreshTokenEnc) {
      throw new BadRequestException(
        'Google Drive is not connected yet. Click "Connect Google Drive" first.',
      );
    }

    const pgDumpBin = findPgDumpBinary();
    if (!pgDumpBin) {
      throw new BadRequestException(
        'pg_dump binary not found on server. Install postgresql-client or set PG_DUMP_BIN.',
      );
    }

    const dbUrl = getPgDumpDatabaseUrl(this.config);
    if (!dbUrl) {
      throw new BadRequestException('DATABASE_URL is not configured.');
    }

    const passphrase = this.crypto.getEncryptionPassphrase();
    const shouldEncrypt = Boolean(cfg.encryptBackups && passphrase);

    this.runtime.backupRunning = true;
    const startedAt = Date.now();
    const stamp = new Date()
      .toISOString()
      .replace(/[:.]/g, '-')
      .slice(0, 19);
    const baseName = `restorch_full_${stamp}.dump`;
    const finalFileName = shouldEncrypt ? `${baseName}.enc` : baseName;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restorch-pgdump-'));
    const rawDumpPath = path.join(tmpDir, baseName);
    const uploadPath = shouldEncrypt ? path.join(tmpDir, finalFileName) : rawDumpPath;

    try {
      this.logger.log(`Starting full platform pg_dump (${triggeredBy})...`);
      await execPgDump(pgDumpBin, dbUrl, rawDumpPath);

      if (shouldEncrypt) {
        await encryptFileOpenSslCompatible(
          rawDumpPath,
          uploadPath,
          passphrase,
        );
        fs.unlinkSync(rawDumpPath);
      }

      const stat = fs.statSync(uploadPath);
      const sizeBytes = stat.size;

      const accessToken = await this.drive.getFreshAccessToken(cfg);
      const folder = await this.drive.ensureDriveFolder(
        accessToken,
        cfg.folderName || DEFAULT_FOLDER_NAME,
        cfg.folderId,
      );

      const uploaded = await this.drive.uploadFileResumable(
        accessToken,
        uploadPath,
        finalFileName,
        folder.id,
        sizeBytes,
      );

      // Apply retention cleanup (best effort)
      await this.drive.enforceRetention(accessToken, folder.id, cfg.retentionCount || 14);

      const durationMs = Date.now() - startedAt;
      const entry: PlatformBackupHistoryItem = {
        id: crypto.randomUUID(),
        fileName: finalFileName,
        driveFileId: uploaded.id,
        webViewLink: uploaded.webViewLink,
        sizeBytes,
        encrypted: shouldEncrypt,
        durationMs,
        status: 'SUCCESS',
        triggeredBy,
        createdAt: new Date().toISOString(),
      };

      const freshCfg = await this.configStore.loadConfig();
      freshCfg.folderId = folder.id;
      freshCfg.folderUrl = folder.webViewLink;
      freshCfg.lastBackupAt = entry.createdAt;
      freshCfg.lastBackupStatus = 'SUCCESS';
      freshCfg.lastBackupError = null;
      freshCfg.lastBackupFileName = finalFileName;
      freshCfg.lastBackupSizeBytes = sizeBytes;
      freshCfg.lastBackupWebViewLink = uploaded.webViewLink;
      freshCfg.history = [entry, ...freshCfg.history].slice(0, 20);
      await this.configStore.saveConfig(freshCfg);

      if (freshCfg.telegramChatId) {
        const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
        const secs = (durationMs / 1000).toFixed(1);
        await this.telegram.sendMessage(
          freshCfg.telegramChatId,
          `✅ <b>Restorch Full DB Backup Saved to Google Drive</b>\n\n` +
            `📦 <b>File:</b> <code>${finalFileName}</code>\n` +
            `💾 <b>Size:</b> ${sizeMb} MB (${shouldEncrypt ? 'AES-256 Encrypted' : 'Unencrypted'})\n` +
            `⏱ <b>Duration:</b> ${secs}s · <b>Trigger:</b> ${triggeredBy}\n` +
            (uploaded.webViewLink
              ? `🔗 <a href="${uploaded.webViewLink}">Open in Google Drive</a>`
              : ''),
        );
      }

      this.logger.log(
        `Full platform backup uploaded to Google Drive: ${finalFileName} (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB in ${durationMs}ms)`,
      );
      return { success: true, backup: entry };
    } catch (err: any) {
      const durationMs = Date.now() - startedAt;
      const errMsg = err?.message || 'Full platform backup failed';
      this.logger.error(`Full platform backup failed: ${errMsg}`);

      const entry: PlatformBackupHistoryItem = {
        id: crypto.randomUUID(),
        fileName: finalFileName,
        sizeBytes: 0,
        encrypted: shouldEncrypt,
        durationMs,
        status: 'FAILED',
        error: errMsg,
        triggeredBy,
        createdAt: new Date().toISOString(),
      };

      const freshCfg = await this.configStore.loadConfig();
      freshCfg.lastBackupAt = entry.createdAt;
      freshCfg.lastBackupStatus = 'FAILED';
      freshCfg.lastBackupError = errMsg;
      freshCfg.history = [entry, ...freshCfg.history].slice(0, 20);
      await this.configStore.saveConfig(freshCfg);

      if (freshCfg.telegramChatId) {
        await this.telegram.sendMessage(
          freshCfg.telegramChatId,
          `🚨 <b>Restorch Full DB Backup FAILED</b>\n\n` +
            `⏱ <b>Trigger:</b> ${triggeredBy}\n` +
            `❌ <b>Error:</b> ${errMsg}`,
        );
      }

      throw new BadRequestException(errMsg);
    } finally {
      this.runtime.backupRunning = false;
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }
}
