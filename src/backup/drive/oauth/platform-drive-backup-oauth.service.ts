import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DEFAULT_FOLDER_NAME, DRIVE_SCOPE } from '../shared/platform-drive-backup.constants';
import { PlatformDriveBackupConfigService } from '../shared/platform-drive-backup-config.service';
import { PlatformDriveBackupCryptoService } from '../shared/platform-drive-backup-crypto.service';
import { StoredDriveBackupConfig } from '../shared/platform-drive-backup.types';
import { PlatformDriveBackupDriveService } from '../drive/platform-drive-backup-drive.service';

@Injectable()
export class PlatformDriveBackupOauthService {
  private readonly logger = new Logger('PlatformDriveBackupService');

  constructor(
    private readonly configStore: PlatformDriveBackupConfigService,
    private readonly crypto: PlatformDriveBackupCryptoService,
    private readonly drive: PlatformDriveBackupDriveService,
  ) {}

  getAuthUrl(userId: string, locale = 'en'): { url: string; redirectUri: string } {
    const clientId = this.crypto.getClientId();
    const clientSecret = this.crypto.getClientSecret();
    if (!clientId || !clientSecret) {
      throw new BadRequestException(
        'Google Drive OAuth is not configured on this server (missing GDRIVE_BACKUP_CLIENT_ID / GDRIVE_BACKUP_CLIENT_SECRET).',
      );
    }
    const redirectUri = this.crypto.getRedirectUri();
    const state = this.crypto.signState({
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
      const verified = this.crypto.verifyState(state);
      locale = verified.locale;

      if (!code) {
        throw new BadRequestException('Missing authorization code from Google.');
      }

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: this.crypto.getClientId(),
          client_secret: this.crypto.getClientSecret(),
          redirect_uri: this.crypto.getRedirectUri(),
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

      const existing = await this.configStore.loadConfig();
      const refreshToken =
        tokenJson.refresh_token ||
        (existing.refreshTokenEnc
          ? this.crypto.decryptToken(existing.refreshTokenEnc)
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
      const folder = await this.drive.ensureDriveFolder(
        tokenJson.access_token,
        folderName,
        existing.folderId,
      );

      const next: StoredDriveBackupConfig = {
        ...existing,
        connected: true,
        email: aboutJson.user?.emailAddress || existing.email,
        displayName: aboutJson.user?.displayName || existing.displayName,
        refreshTokenEnc: this.crypto.encryptToken(refreshToken),
        folderId: folder.id,
        folderName,
        folderUrl: folder.webViewLink,
        connectedAt: new Date().toISOString(),
      };
      await this.configStore.saveConfig(next);

      return {
        redirectUrl: `${this.crypto.getFrontendRedirectBase(locale)}?gdrive=connected`,
      };
    } catch (err: any) {
      this.logger.error(`Google Drive OAuth callback failed: ${err.message}`);
      const msg = encodeURIComponent(err.message || 'OAuth failed');
      return {
        redirectUrl: `${this.crypto.getFrontendRedirectBase(locale)}?gdrive=error&msg=${msg}`,
      };
    }
  }

  async disconnect(): Promise<{ success: boolean }> {
    const cfg = await this.configStore.loadConfig();
    if (cfg.refreshTokenEnc) {
      try {
        const token = this.crypto.decryptToken(cfg.refreshTokenEnc);
        await fetch(
          `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`,
          { method: 'POST' },
        );
      } catch {
        // best-effort revoke
      }
    }
    await this.configStore.saveConfig({
      ...cfg,
      connected: false,
      enabled: false,
      refreshTokenEnc: undefined,
      email: undefined,
      displayName: undefined,
    });
    return { success: true };
  }
}
