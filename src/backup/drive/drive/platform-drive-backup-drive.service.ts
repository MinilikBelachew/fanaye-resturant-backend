import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import { UPLOAD_CHUNK_BYTES } from '../shared/platform-drive-backup.constants';
import { PlatformDriveBackupCryptoService } from '../shared/platform-drive-backup-crypto.service';
import { StoredDriveBackupConfig } from '../shared/platform-drive-backup.types';

@Injectable()
export class PlatformDriveBackupDriveService {
  private readonly logger = new Logger('PlatformDriveBackupService');

  constructor(private readonly crypto: PlatformDriveBackupCryptoService) {}

  async getFreshAccessToken(cfg: StoredDriveBackupConfig): Promise<string> {
    if (!cfg.refreshTokenEnc) {
      throw new BadRequestException('Google Drive refresh token missing.');
    }
    const refreshToken = this.crypto.decryptToken(cfg.refreshTokenEnc);
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.crypto.getClientId(),
        client_secret: this.crypto.getClientSecret(),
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

  async ensureDriveFolder(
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

  async uploadFileResumable(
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

  async enforceRetention(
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
}
