import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { TenantExporterService } from '../../backup/tenant-exporter.service';
import { TenantRestorerService } from '../../backup/tenant-restorer.service';
import { AuthService } from '../../auth/auth.service';
import { AuthCookiesService } from '../../auth/auth-cookies.service';
import { SyncOutboxService } from '../sync-outbox.service';
import {
  getLocalHardwareFingerprint,
  readLocalDesktopLicense,
  SignedDesktopLicense,
  verifyDesktopLicense,
  writeLocalDesktopLicense,
} from '../desktop-license.util';
import { Response as ExpressResponse } from 'express';
import {
  FirstTimeSetupDto,
  PullCloudDto,
} from '../shared/sync.dto';
import { SyncFilesService } from '../files/sync-files.service';
import { SyncStateService } from '../state/sync-state.service';
import { SyncStatusService } from '../status/sync-status.service';

@Injectable()
export class SyncSetupService {
  private readonly logger = new Logger('SyncService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantExporter: TenantExporterService,
    private readonly tenantRestorer: TenantRestorerService,
    private readonly authService: AuthService,
    private readonly authCookiesService: AuthCookiesService,
    private readonly syncOutboxService: SyncOutboxService,
    private readonly state: SyncStateService,
    private readonly files: SyncFilesService,
    private readonly status: SyncStatusService,
  ) {}

  async exportTenantData(tenantId: string) {
    const seqRows: { max_seq: string }[] = await this.prisma.$queryRawUnsafe(
      `SELECT COALESCE(MAX(seq), 0)::text AS max_seq FROM public.sync_outbox;`,
    );
    const exported = await this.tenantExporter.exportTenantData(tenantId);
    return {
      ...exported,
      latestSeq: seqRows[0]?.max_seq || '0',
    };
  }

  async firstTimeSetup(dto: FirstTimeSetupDto, res: ExpressResponse) {
    if (!dto.cloudUrl || !dto.email || !dto.password) {
      throw new BadRequestException(
        'Cloud URL, Manager Email, and Password are required.',
      );
    }

    let cleanUrl = dto.cloudUrl.replace(/\/+$/, '');
    cleanUrl = cleanUrl.replace(/\/(backend|api)(\/v1)?$/i, '');

    this.logger.log(
      `Initiating First-Time Setup via Cloud: ${cleanUrl} for ${dto.email}...`,
    );

    // 1. Authenticate against Cloud Server
    let cloudLoginRes: Response;
    try {
      cloudLoginRes = await fetch(`${cleanUrl}/backend/v1/auth/email/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: dto.email, password: dto.password }),
      });
    } catch (err: any) {
      throw new BadRequestException(
        `Cannot reach Cloud server at ${cleanUrl}: ${err.message}`,
      );
    }

    if (!cloudLoginRes.ok) {
      const errData: any = await cloudLoginRes.json().catch(() => null);
      if (errData?.errors?.password) {
        throw new UnauthorizedException(
          'Incorrect password for this cloud manager account.',
        );
      }
      if (errData?.errors?.email) {
        throw new UnauthorizedException(
          `Cloud account not found for email: ${dto.email}`,
        );
      }
      if (cloudLoginRes.status === 404) {
        throw new BadRequestException(
          `Cloud server reached at ${cleanUrl}, but API endpoint was not found (404).`,
        );
      }
      throw new UnauthorizedException(
        'Invalid Cloud Manager Email or Password.',
      );
    }

    const cloudData: any = await cloudLoginRes.json();
    const tenantId = cloudData?.context?.tenantId;
    const cloudToken = cloudData?.token;

    if (!tenantId) {
      throw new BadRequestException(
        'Your account is not assigned to an active restaurant tenant on the Cloud.',
      );
    }

    this.logger.log(
      `Cloud authenticated! Tenant ID: ${tenantId}. Pulling restaurant database...`,
    );

    // 2. Download and restore full restaurant database & images
    await this.pullAllFromCloud({
      cloudUrl: cleanUrl,
      tenantId,
      token: cloudToken,
      downloadImages: dto.downloadImages !== false,
    });

    // 3. Now that the user exists in the local database, validate local login & issue local session
    const localSession = await this.authService.validateLogin({
      email: dto.email,
      password: dto.password,
    });

    // Set cookies for immediate local authorization
    this.authCookiesService.setRefreshCookie(
      res,
      localSession.refreshToken,
      true,
    );

    const responseResult = { ...localSession };
    delete (responseResult as any).refreshToken;
    return responseResult;
  }

  /**
   * LOCAL OFFLINE CLIENT:
   * 1-Click Initial Setup: Connects to Cloud, pulls all menus, tables, staff, and caches Cloudinary images locally.
   */
  async pullAllFromCloud(dto: PullCloudDto) {
    if (!dto.cloudUrl || !dto.tenantId) {
      throw new BadRequestException('Both cloudUrl and tenantId are required.');
    }

    const existingLicense = readLocalDesktopLicense();
    if (
      existingLicense?.tenantId &&
      existingLicense.tenantId !== dto.tenantId
    ) {
      throw new ForbiddenException(
        'This PC is already licensed to another restaurant. Uninstall and clear app data to switch restaurants.',
      );
    }

    const { hardwareHash, deviceLabel } = getLocalHardwareFingerprint();

    let cleanUrl = dto.cloudUrl.replace(/\/+$/, '');
    cleanUrl = cleanUrl.replace(/\/(backend|api)(\/v1)?$/i, '');
    const exportEndpoint = `${cleanUrl}/backend/v1/sync/export-tenant/${dto.tenantId}`;
    const token = dto.token || this.state.getCloudSyncToken();

    this.logger.log(
      `Connecting to Cloud at ${cleanUrl} to fetch all tenant data for ${dto.tenantId}...`,
    );

    const headers: Record<string, string> = {
      'x-hardware-hash': hardwareHash,
      'x-device-label': deviceLabel,
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
      headers['x-sync-token'] = token;
    }

    let response: Response;
    try {
      response = await fetch(exportEndpoint, { headers });
    } catch (err: any) {
      throw new BadRequestException(
        `Cannot reach cloud server at ${cleanUrl}: ${err.message}`,
      );
    }

    if (!response.ok) {
      const errBody = await response.json().catch(() => null);
      throw new BadRequestException(
        errBody?.message ||
        `Cloud server returned error (${response.status}): ${response.statusText}`,
      );
    }

    const longLivedNodeToken =
      response.headers.get('x-sync-node-token')?.trim() || token;
    const latestCloudSeq =
      response.headers.get('x-sync-latest-seq')?.trim() || '0';

    const licenseHeader = response.headers.get('x-desktop-license')?.trim();
    let parsedLicense: SignedDesktopLicense | null = null;
    if (licenseHeader) {
      try {
        parsedLicense = JSON.parse(
          Buffer.from(licenseHeader, 'base64').toString('utf8'),
        ) as SignedDesktopLicense;
        const verified = verifyDesktopLicense(
          parsedLicense,
          hardwareHash,
          dto.tenantId,
        );
        if (!verified.valid) {
          throw new ForbiddenException(
            verified.reason || 'Invalid desktop license returned by Cloud.',
          );
        }
      } catch (err: any) {
        if (err instanceof ForbiddenException) throw err;
        throw new BadRequestException('Malformed desktop license from Cloud.');
      }
    } else if (process.env.OFFLINE_DESKTOP === 'true') {
      throw new BadRequestException(
        'Cloud server did not return a signed desktop license. Ensure DESKTOP_LICENSE_PRIVATE_KEY is configured on Cloud.',
      );
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    this.logger.log(
      `Received archive (${buffer.length} bytes). Restoring into local database...`,
    );

    const restoreResult = await this.tenantRestorer.restoreFromArchive(
      buffer,
      dto.tenantId,
    );

    await this.syncOutboxService.clearLocalOutboxBeforeRestore();

    if (parsedLicense) {
      writeLocalDesktopLicense(parsedLicense);
    }

    // Save configuration (persist long-lived node token if issued by cloud)
    await this.status.updateConfig({
      cloudSyncUrl: cleanUrl,
      tenantId: dto.tenantId,
      cloudSyncToken: longLivedNodeToken,
      offlineSyncEnabled: true,
    });

    // Cache Cloudinary / remote images locally so they work without internet!
    let imagesCached = 0;
    if (dto.downloadImages !== false) {
      imagesCached = await this.files.cacheImagesForOffline(dto.tenantId);
    }

    const syncedAt = new Date();
    this.state.persistSyncState(syncedAt, latestCloudSeq);

    return {
      success: true,
      message: `Successfully synchronized "${restoreResult.tenantName}"! All menus, staff, and tables are active.`,
      tenantId: restoreResult.tenantId,
      tenantName: restoreResult.tenantName,
      statementsExecuted: restoreResult.statementsCount,
      imagesCachedCount: imagesCached,
      syncedAt: syncedAt.toISOString(),
    };
  }
}
