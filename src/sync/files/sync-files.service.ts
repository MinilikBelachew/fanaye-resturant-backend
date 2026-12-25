import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { OutboxChangeDto } from '../sync-outbox.service';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class SyncFilesService {
  private readonly logger = new Logger('SyncService');

  constructor(private readonly prisma: PrismaService) {}

  private async downloadRemoteFileToLocal(
    fileId: string,
    imageUrl: string,
  ): Promise<string | null> {
    try {
      const filesDir = path.resolve(process.cwd(), 'files');
      if (!fs.existsSync(filesDir)) {
        fs.mkdirSync(filesDir, { recursive: true });
      }

      const res = await fetch(imageUrl);
      if (!res.ok) return null;

      const arrayBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrayBuf);

      const urlParts = imageUrl.split('?')[0].split('.');
      const ext = urlParts.length > 1 ? urlParts[urlParts.length - 1] : 'jpg';
      const cleanExt = ext.replace(/[^a-zA-Z0-9]/g, '').slice(0, 4) || 'jpg';
      const localFileName = `img_${fileId.replace(/-/g, '')}.${cleanExt}`;
      const localFilePath = path.join(filesDir, localFileName);

      fs.writeFileSync(localFilePath, buf);
      return `/backend/v1/files/${localFileName}`;
    } catch (err: any) {
      this.logger.warn(`Failed to cache image ${imageUrl}: ${err.message}`);
      return null;
    }
  }

  /**
   * Pre-downloads Cloudinary & online images to local disk (./files/)
   * and maps them to local endpoints (/backend/v1/files/:filename) without triggering outbox echoes.
   */
  async cacheImagesForOffline(tenantId: string): Promise<number> {
    this.logger.log(
      `Caching remote images locally for tenant ${tenantId}...`,
    );
    let cachedCount = 0;

    const remoteFiles = await this.prisma.file.findMany({
      where: {
        path: { startsWith: 'http' },
      },
    });

    for (const file of remoteFiles) {
      const localPath = await this.downloadRemoteFileToLocal(
        file.id,
        file.path,
      );
      if (!localPath) continue;

      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL app.sync_applying = 'true';`);
        await tx.file.update({
          where: { id: file.id },
          data: { path: localPath },
        });
      });

      cachedCount++;
    }

    this.logger.log(
      `Cached ${cachedCount} remote images into local ./files directory.`,
    );
    return cachedCount;
  }

  async cacheRemoteFilesForChanges(
    changes: OutboxChangeDto[],
  ): Promise<void> {
    for (const item of changes) {
      if (
        item.tableName === 'file' &&
        item.operation === 'UPSERT' &&
        typeof item.payload?.path === 'string' &&
        item.payload.path.startsWith('http')
      ) {
        const localPath = await this.downloadRemoteFileToLocal(
          String(item.payload.id || item.recordId),
          item.payload.path,
        );
        if (localPath) {
          item.payload = { ...item.payload, path: localPath };
        }
      }
    }
  }

  async relayLocalFilesToCloud(
    pendingRows: OutboxChangeDto[],
    cloudUrl: string,
    headers: Record<string, string>,
    tenantId: string,
  ): Promise<Set<string>> {
    const relayedFileIds = new Set<string>();
    const filesDir = path.resolve(process.cwd(), 'files');

    // Deduplicate latest local file upserts in batch
    const fileMap = new Map<string, OutboxChangeDto>();
    for (const row of pendingRows) {
      if (row.tableName === 'file') {
        if (row.operation === 'UPSERT') {
          fileMap.set(row.recordId, row);
        } else {
          fileMap.delete(row.recordId);
        }
      }
    }

    for (const [fileId, row] of fileMap.entries()) {
      const cleanPath = String(row.payload?.path || '').replace(/\\/g, '/');
      if (!cleanPath.startsWith('/backend/v1/files/')) continue;

      const fileName = cleanPath.split('/').pop() || '';
      if (!fileName) continue;
      const diskPath = path.join(filesDir, fileName);
      if (!fs.existsSync(diskPath)) {
        this.logger.warn(
          `Skipping missing local file during cloud relay: ${diskPath}`,
        );
        continue;
      }

      const buf = fs.readFileSync(diskPath);
      const uploadRes = await fetch(`${cloudUrl}/backend/v1/sync/upload-file`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          tenantId,
          fileId,
          filename: fileName,
          base64Data: buf.toString('base64'),
        }),
      });

      if (!uploadRes.ok) {
        const errText = await uploadRes
          .text()
          .catch(() => uploadRes.statusText);
        throw new Error(
          `Cloud file upload failed for ${fileName} (${uploadRes.status}): ${errText}`,
        );
      }

      relayedFileIds.add(fileId);
    }

    return relayedFileIds;
  }
}
