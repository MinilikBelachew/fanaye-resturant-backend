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
import { spawn } from 'child_process';
import { PrismaService } from '../database/prisma.service';
import { TelegramBackupService } from './telegram-backup.service';

export type PlatformBackupInterval =
  | 'EVERY_6_HOURS'
  | 'TWICE_DAILY'
  | 'DAILY'
  | 'WEEKLY'
  | 'MANUAL';

export interface PlatformBackupHistoryItem {
  id: string;
  fileName: string;
  driveFileId?: string;
  webViewLink?: string;
  sizeBytes: number;
  encrypted: boolean;
  durationMs: number;
  status: 'SUCCESS' | 'FAILED';
  error?: string;
  triggeredBy: 'MANUAL' | 'CRON';
  createdAt: string;
}

interface StoredDriveBackupConfig {
  connected: boolean;
  email?: string;
  displayName?: string;
  refreshTokenEnc?: string;
  folderId?: string;
  folderName: string;
  folderUrl?: string;
  enabled: boolean;
  interval: PlatformBackupInterval;
  sendHour: number;
  retentionCount: number;
  encryptBackups: boolean;
  telegramChatId?: string;
  connectedAt?: string;
  lastBackupAt?: string;
  lastBackupStatus?: 'SUCCESS' | 'FAILED' | 'NEVER';
  lastBackupError?: string | null;
  lastBackupFileName?: string | null;
  lastBackupSizeBytes?: number | null;
  lastBackupWebViewLink?: string | null;
  history: PlatformBackupHistoryItem[];
}

const SETTING_KEY = 'PLATFORM_GDRIVE_BACKUP';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DEFAULT_FOLDER_NAME = 'Restorch-Full-Backups';
const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB (multiple of 256 KiB required by Google Drive)

@Injectable()
export class PlatformDriveBackupService {
  private readonly logger = new Logger(PlatformDriveBackupService.name);
  private tableReady = false;
  private backupRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly telegram: TelegramBackupService,
  ) {}

  private getClientId(): string {
    return (
      process.env.GDRIVE_BACKUP_CLIENT_ID ||
      this.config.get<string>('GDRIVE_BACKUP_CLIENT_ID') ||
      ''
    ).trim();
  }

  private getClientSecret(): string {
    return (
      process.env.GDRIVE_BACKUP_CLIENT_SECRET ||
      this.config.get<string>('GDRIVE_BACKUP_CLIENT_SECRET') ||
      ''
    ).trim();
  }

  private getEncryptionPassphrase(): string {
    return (
      process.env.PLATFORM_BACKUP_ENCRYPTION_KEY ||
      this.config.get<string>('PLATFORM_BACKUP_ENCRYPTION_KEY') ||
      ''
    ).trim();
  }

  private getTokenSecret(): Buffer {
    const raw =
      this.getEncryptionPassphrase() ||
      process.env.AUTH_JWT_SECRET ||
      process.env.GDRIVE_BACKUP_CLIENT_SECRET ||
      'restorch-drive-token-key';
    return crypto.createHash('sha256').update(raw).digest();
  }

  getRedirectUri(): string {
    const explicit = (
      process.env.GDRIVE_BACKUP_REDIRECT_URI ||
      this.config.get<string>('GDRIVE_BACKUP_REDIRECT_URI') ||
      ''
    ).trim();
    if (explicit) return explicit;
    const backendDomain = (
      process.env.BACKEND_DOMAIN ||
      this.config.get<string>('BACKEND_DOMAIN') ||
      'http://localhost:3001'
    ).replace(/\/+$/, '');
    const apiPrefix = (
      process.env.API_PREFIX ||
      this.config.get<string>('API_PREFIX') ||
      'backend'
    ).replace(/^\/+|\/+$/g, '');
    return `${backendDomain}/${apiPrefix}/v1/backup/super-admin/gdrive/callback`;
  }

  getFrontendRedirectBase(locale = 'en'): string {
    const frontendDomain = (
      process.env.FRONTEND_DOMAIN ||
      this.config.get<string>('FRONTEND_DOMAIN') ||
      'http://localhost:3000'
    ).replace(/\/+$/, '');
    const safeLocale = ['en', 'am', 'ru', 'uz'].includes(locale)
      ? locale
      : 'en';
    return `${frontendDomain}/${safeLocale}/super-admin/backups`;
  }

  private encryptToken(plain: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.getTokenSecret(), iv);
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString('base64');
  }

  private decryptToken(encoded: string): string {
    const buf = Buffer.from(encoded, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.getTokenSecret(),
      iv,
    );
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString(
      'utf8',
    );
  }

  private signState(payload: { userId: string; locale: string; exp: number }): string {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.getTokenSecret())
      .update(body)
      .digest('base64url');
    return `${body}.${sig}`;
  }

  private verifyState(state: string): { userId: string; locale: string } {
    const [body, sig] = (state || '').split('.');
    if (!body || !sig) {
      throw new BadRequestException('Invalid OAuth state.');
    }
    const expected = crypto
      .createHmac('sha256', this.getTokenSecret())
      .update(body)
      .digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (
      sigBuf.length !== expBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expBuf)
    ) {
      throw new BadRequestException('Invalid OAuth state signature.');
    }
    const parsed = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as { userId: string; locale: string; exp: number };
    if (!parsed.exp || Date.now() > parsed.exp) {
      throw new BadRequestException('OAuth state expired. Please try again.');
    }
    return { userId: parsed.userId, locale: parsed.locale || 'en' };
  }

  private defaultConfig(): StoredDriveBackupConfig {
    return {
      connected: false,
      folderName: DEFAULT_FOLDER_NAME,
      enabled: false,
      interval: 'DAILY',
      sendHour: 3, // 3:00 AM EAT
      retentionCount: 14,
      encryptBackups: true,
      lastBackupStatus: 'NEVER',
      history: [],
    };
  }

  private async ensureSettingsTable(): Promise<void> {
    if (this.tableReady) return;
    await this.prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "platform_system_settings" (
        "key" VARCHAR(100) NOT NULL,
        "value_json" JSONB NOT NULL,
        "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "platform_system_settings_pkey" PRIMARY KEY ("key")
      );
    `);
    this.tableReady = true;
  }

  private async loadConfig(): Promise<StoredDriveBackupConfig> {
    await this.ensureSettingsTable();
    const rows = await this.prisma.$queryRawUnsafe<Array<{ value_json: unknown }>>(
      `SELECT "value_json" FROM "platform_system_settings" WHERE "key" = $1 LIMIT 1`,
      SETTING_KEY,
    );
    const stored =
      rows[0]?.value_json && typeof rows[0].value_json === 'object'
        ? (rows[0].value_json as Partial<StoredDriveBackupConfig>)
        : {};
    return {
      ...this.defaultConfig(),
      ...stored,
      history: Array.isArray(stored.history) ? stored.history : [],
    };
  }

  private async saveConfig(cfg: StoredDriveBackupConfig): Promise<void> {
    await this.ensureSettingsTable();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO "platform_system_settings" ("key", "value_json", "updated_at")
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT ("key") DO UPDATE SET "value_json" = EXCLUDED."value_json", "updated_at" = NOW()`,
      SETTING_KEY,
      JSON.stringify(cfg),
    );
  }

  async getStatus() {
    const cfg = await this.loadConfig();
    const oauthConfigured = Boolean(this.getClientId() && this.getClientSecret());
    const encryptionConfigured = Boolean(this.getEncryptionPassphrase());
    const pgDumpAvailable = Boolean(this.findPgDumpBinary());

    return {
      oauthConfigured,
      encryptionConfigured,
      pgDumpAvailable,
      redirectUri: this.getRedirectUri(),
      isRunning: this.backupRunning,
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

  getAuthUrl(userId: string, locale = 'en'): { url: string; redirectUri: string } {
    const clientId = this.getClientId();
    const clientSecret = this.getClientSecret();
    if (!clientId || !clientSecret) {
      throw new BadRequestException(
        'Google Drive OAuth is not configured on this server (missing GDRIVE_BACKUP_CLIENT_ID / GDRIVE_BACKUP_CLIENT_SECRET).',
      );
    }
    const redirectUri = this.getRedirectUri();
    const state = this.signState({
      userId,
      locale,
      exp: Date.now() + 15 * 60 * 1000,
    });
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: DRIVE_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    return {
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      redirectUri,
    };
  }

  async handleOAuthCallback(
    code: string,
    state: string,
  ): Promise<{ redirectUrl: string }> {
    let locale = 'en';
    try {
      const verified = this.verifyState(state);
      locale = verified.locale;

      if (!code) {
        throw new BadRequestException('Missing authorization code from Google.');
      }

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: this.getClientId(),
          client_secret: this.getClientSecret(),
          redirect_uri: this.getRedirectUri(),
          grant_type: 'authorization_code',
        }),
      });
      const tokenJson = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        error?: string;
        error_description?: string;
      };
      if (!tokenRes.ok || !tokenJson.access_token) {
        throw new BadRequestException(
          tokenJson.error_description ||
            tokenJson.error ||
            'Failed to exchange Google OAuth code.',
        );
      }

      const existing = await this.loadConfig();
      const refreshToken =
        tokenJson.refresh_token ||
        (existing.refreshTokenEnc
          ? this.decryptToken(existing.refreshTokenEnc)
          : '');
      if (!refreshToken) {
        throw new BadRequestException(
          'Google did not return a refresh token. Revoke app access in your Google Account and reconnect.',
        );
      }

      // Fetch connected Drive user info
      const aboutRes = await fetch(
        'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)',
        {
          headers: { Authorization: `Bearer ${tokenJson.access_token}` },
        },
      );
      const aboutJson = (await aboutRes.json()) as {
        user?: { emailAddress?: string; displayName?: string };
      };

      const folderName = existing.folderName || DEFAULT_FOLDER_NAME;
      const folder = await this.ensureDriveFolder(
        tokenJson.access_token,
        folderName,
        existing.folderId,
      );

      const next: StoredDriveBackupConfig = {
        ...existing,
        connected: true,
        email: aboutJson.user?.emailAddress || existing.email,
        displayName: aboutJson.user?.displayName || existing.displayName,
        refreshTokenEnc: this.encryptToken(refreshToken),
        folderId: folder.id,
        folderName,
        folderUrl: folder.webViewLink,
        connectedAt: new Date().toISOString(),
      };
      await this.saveConfig(next);

      return {
        redirectUrl: `${this.getFrontendRedirectBase(locale)}?gdrive=connected`,
      };
    } catch (err: any) {
      this.logger.error(`Google Drive OAuth callback failed: ${err.message}`);
      const msg = encodeURIComponent(err.message || 'OAuth failed');
      return {
        redirectUrl: `${this.getFrontendRedirectBase(locale)}?gdrive=error&msg=${msg}`,
      };
    }
  }

  async disconnect(): Promise<{ success: boolean }> {
    const cfg = await this.loadConfig();
    if (cfg.refreshTokenEnc) {
      try {
        const token = this.decryptToken(cfg.refreshTokenEnc);
        await fetch(
          `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`,
          { method: 'POST' },
        );
      } catch {
        // best-effort revoke
      }
    }
    await this.saveConfig({
      ...cfg,
      connected: false,
      enabled: false,
      refreshTokenEnc: undefined,
      email: undefined,
      displayName: undefined,
    });
    return { success: true };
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
    const cfg = await this.loadConfig();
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

    const next: StoredDriveBackupConfig = {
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
    await this.saveConfig(next);
    return this.getStatus();
  }

  async sendTestTelegramAlert(chatIdOverride?: string) {
    const cfg = await this.loadConfig();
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
      await this.saveConfig(cfg);
    }
    return { success: true, chatId, botUsername: this.telegram.getBotUsername() };
  }

  async getScheduleConfig(): Promise<{
    connected: boolean;
    enabled: boolean;
    interval: PlatformBackupInterval;
    sendHour: number;
  }> {
    const cfg = await this.loadConfig();
    return {
      connected: Boolean(cfg.connected && cfg.refreshTokenEnc),
      enabled: cfg.enabled,
      interval: cfg.interval,
      sendHour: cfg.sendHour,
    };
  }

  async runFullBackup(triggeredBy: 'MANUAL' | 'CRON' = 'MANUAL') {
    if (this.backupRunning) {
      throw new ConflictException('A full platform backup is already running.');
    }
    const cfg = await this.loadConfig();
    if (!cfg.connected || !cfg.refreshTokenEnc) {
      throw new BadRequestException(
        'Google Drive is not connected yet. Click "Connect Google Drive" first.',
      );
    }

    const pgDumpBin = this.findPgDumpBinary();
    if (!pgDumpBin) {
      throw new BadRequestException(
        'pg_dump binary not found on server. Install postgresql-client or set PG_DUMP_BIN.',
      );
    }

    const dbUrl = this.getPgDumpDatabaseUrl();
    if (!dbUrl) {
      throw new BadRequestException('DATABASE_URL is not configured.');
    }

    const passphrase = this.getEncryptionPassphrase();
    const shouldEncrypt = Boolean(cfg.encryptBackups && passphrase);

    this.backupRunning = true;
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
      await this.execPgDump(pgDumpBin, dbUrl, rawDumpPath);

      if (shouldEncrypt) {
        await this.encryptFileOpenSslCompatible(
          rawDumpPath,
          uploadPath,
          passphrase,
        );
        fs.unlinkSync(rawDumpPath);
      }

      const stat = fs.statSync(uploadPath);
      const sizeBytes = stat.size;

      const accessToken = await this.getFreshAccessToken(cfg);
      const folder = await this.ensureDriveFolder(
        accessToken,
        cfg.folderName || DEFAULT_FOLDER_NAME,
        cfg.folderId,
      );

      const uploaded = await this.uploadFileResumable(
        accessToken,
        uploadPath,
        finalFileName,
        folder.id,
        sizeBytes,
      );

      // Apply retention cleanup (best effort)
      await this.enforceRetention(accessToken, folder.id, cfg.retentionCount || 14);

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

      const freshCfg = await this.loadConfig();
      freshCfg.folderId = folder.id;
      freshCfg.folderUrl = folder.webViewLink;
      freshCfg.lastBackupAt = entry.createdAt;
      freshCfg.lastBackupStatus = 'SUCCESS';
      freshCfg.lastBackupError = null;
      freshCfg.lastBackupFileName = finalFileName;
      freshCfg.lastBackupSizeBytes = sizeBytes;
      freshCfg.lastBackupWebViewLink = uploaded.webViewLink;
      freshCfg.history = [entry, ...freshCfg.history].slice(0, 20);
      await this.saveConfig(freshCfg);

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

      const freshCfg = await this.loadConfig();
      freshCfg.lastBackupAt = entry.createdAt;
      freshCfg.lastBackupStatus = 'FAILED';
      freshCfg.lastBackupError = errMsg;
      freshCfg.history = [entry, ...freshCfg.history].slice(0, 20);
      await this.saveConfig(freshCfg);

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
      this.backupRunning = false;
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }

  private async getFreshAccessToken(cfg: StoredDriveBackupConfig): Promise<string> {
    if (!cfg.refreshTokenEnc) {
      throw new BadRequestException('Google Drive refresh token missing.');
    }
    const refreshToken = this.decryptToken(cfg.refreshTokenEnc);
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.getClientId(),
        client_secret: this.getClientSecret(),
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    const json = (await res.json()) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !json.access_token) {
      throw new BadRequestException(
        `Google Drive token refresh failed (${json.error_description || json.error || res.status}). Reconnect Google Drive in Super Admin.`,
      );
    }
    return json.access_token;
  }

  private async ensureDriveFolder(
    accessToken: string,
    folderName: string,
    existingFolderId?: string,
  ): Promise<{ id: string; webViewLink: string }> {
    if (existingFolderId) {
      const checkRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existingFolderId)}?fields=id,name,trashed,webViewLink`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (checkRes.ok) {
        const meta = (await checkRes.json()) as {
          id?: string;
          trashed?: boolean;
          webViewLink?: string;
        };
        if (meta.id && !meta.trashed) {
          return {
            id: meta.id,
            webViewLink:
              meta.webViewLink ||
              `https://drive.google.com/drive/folders/${meta.id}`,
          };
        }
      }
    }

    const escaped = folderName.replace(/'/g, "\\'");
    const q = `mimeType='application/vnd.google-apps.folder' and name='${escaped}' and trashed=false`;
    const searchRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,webViewLink)&pageSize=1`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (searchRes.ok) {
      const found = (await searchRes.json()) as {
        files?: Array<{ id: string; webViewLink?: string }>;
      };
      if (found.files?.[0]?.id) {
        const f = found.files[0];
        return {
          id: f.id,
          webViewLink:
            f.webViewLink || `https://drive.google.com/drive/folders/${f.id}`,
        };
      }
    }

    const createRes = await fetch(
      'https://www.googleapis.com/drive/v3/files?fields=id,webViewLink',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: folderName,
          mimeType: 'application/vnd.google-apps.folder',
        }),
      },
    );
    const created = (await createRes.json()) as {
      id?: string;
      webViewLink?: string;
      error?: { message?: string };
    };
    if (!createRes.ok || !created.id) {
      throw new BadRequestException(
        created.error?.message || 'Could not create Google Drive backup folder.',
      );
    }
    return {
      id: created.id,
      webViewLink:
        created.webViewLink ||
        `https://drive.google.com/drive/folders/${created.id}`,
    };
  }

  private async uploadFileResumable(
    accessToken: string,
    filePath: string,
    fileName: string,
    folderId: string,
    totalBytes: number,
  ): Promise<{ id: string; webViewLink: string }> {
    const initRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': 'application/octet-stream',
          'X-Upload-Content-Length': String(totalBytes),
        },
        body: JSON.stringify({
          name: fileName,
          parents: [folderId],
        }),
      },
    );
    const uploadUrl = initRes.headers.get('location');
    if (!initRes.ok || !uploadUrl) {
      const errText = await initRes.text().catch(() => '');
      throw new BadRequestException(
        `Google Drive upload init failed (${initRes.status}): ${errText.slice(0, 200)}`,
      );
    }

    const fd = fs.openSync(filePath, 'r');
    try {
      let offset = 0;
      let finalResponse: { id?: string; webViewLink?: string } | null = null;
      while (offset < totalBytes) {
        const end = Math.min(offset + UPLOAD_CHUNK_BYTES, totalBytes);
        const chunkLen = end - offset;
        const buf = Buffer.allocUnsafe(chunkLen);
        fs.readSync(fd, buf, 0, chunkLen, offset);

        const putRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Length': String(chunkLen),
            'Content-Range': `bytes ${offset}-${end - 1}/${totalBytes}`,
          },
          body: new Uint8Array(buf),
        });

        if (putRes.status === 308) {
          offset = end;
          continue;
        }
        if (putRes.ok) {
          finalResponse = (await putRes.json()) as {
            id?: string;
            webViewLink?: string;
          };
          break;
        }
        const errText = await putRes.text().catch(() => '');
        throw new BadRequestException(
          `Google Drive chunk upload failed (${putRes.status}): ${errText.slice(0, 200)}`,
        );
      }

      if (!finalResponse?.id) {
        throw new BadRequestException(
          'Google Drive upload finished without a file ID.',
        );
      }
      return {
        id: finalResponse.id,
        webViewLink:
          finalResponse.webViewLink ||
          `https://drive.google.com/file/d/${finalResponse.id}/view`,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  private async enforceRetention(
    accessToken: string,
    folderId: string,
    retentionCount: number,
  ): Promise<void> {
    try {
      const q = `'${folderId}' in parents and trashed=false`;
      const listRes = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&orderBy=createdTime%20desc&fields=files(id,name)&pageSize=100`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (!listRes.ok) return;
      const data = (await listRes.json()) as {
        files?: Array<{ id: string; name: string }>;
      };
      const files = data.files ?? [];
      const toDelete = files.slice(retentionCount);
      for (const f of toDelete) {
        await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${accessToken}` },
          },
        );
        this.logger.log(`Retention pruned old Drive backup: ${f.name}`);
      }
    } catch (err: any) {
      this.logger.warn(`Retention cleanup skipped: ${err.message}`);
    }
  }

  private findPgDumpBinary(): string | null {
    const envBin = process.env.PG_DUMP_BIN?.trim();
    if (envBin && fs.existsSync(envBin)) return envBin;

    if (process.platform === 'win32') {
      const pgBase = 'C:\\Program Files\\PostgreSQL';
      if (fs.existsSync(pgBase)) {
        const versions = fs
          .readdirSync(pgBase)
          .sort((a, b) => Number(b) - Number(a));
        for (const v of versions) {
          const candidate = path.join(pgBase, v, 'bin', 'pg_dump.exe');
          if (fs.existsSync(candidate)) return candidate;
        }
      }
      return null;
    }

    for (const candidate of ['/usr/bin/pg_dump', '/usr/local/bin/pg_dump']) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'pg_dump';
  }

  private getPgDumpDatabaseUrl(): string {
    const raw = (
      process.env.DATABASE_URL ||
      this.config.get<string>('DATABASE_URL') ||
      ''
    ).trim();
    if (!raw) return '';
    try {
      const u = new URL(raw);
      // Prisma appends ?schema=public which pg_dump rejects
      u.searchParams.delete('schema');
      return u.toString();
    } catch {
      return raw;
    }
  }

  private execPgDump(
    pgDumpBin: string,
    dbUrl: string,
    outputPath: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(
        pgDumpBin,
        [
          '--format=custom',
          '--compress=9',
          '--no-owner',
          '--no-acl',
          `--file=${outputPath}`,
          dbUrl,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let stderr = '';
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      proc.on('error', (err) => {
        reject(new Error(`Failed to run pg_dump: ${err.message}`));
      });
      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              `pg_dump exited with code ${code}: ${stderr.trim().slice(0, 400)}`,
            ),
          );
        }
      });
    });
  }

  /**
   * OpenSSL-compatible AES-256-CBC + PBKDF2-HMAC-SHA256 (100,000 iterations).
   * Decrypt on any Linux/Mac/Windows box with:
   * openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -md sha256 -in <file>.enc -out <file> -pass pass:<KEY>
   */
  private encryptFileOpenSslCompatible(
    inputPath: string,
    outputPath: string,
    passphrase: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const salt = crypto.randomBytes(8);
      const keyIv = crypto.pbkdf2Sync(passphrase, salt, 100_000, 48, 'sha256');
      const key = keyIv.subarray(0, 32);
      const iv = keyIv.subarray(32, 48);

      const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
      const input = fs.createReadStream(inputPath);
      const output = fs.createWriteStream(outputPath);

      output.write(Buffer.concat([Buffer.from('Salted__', 'ascii'), salt]));

      input.on('error', reject);
      cipher.on('error', reject);
      output.on('error', reject);
      output.on('finish', resolve);

      input.pipe(cipher).pipe(output);
    });
  }
}
