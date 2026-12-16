import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../database/prisma.service';
import { TenantExporterService } from '../backup/tenant-exporter.service';
import { TenantRestorerService } from '../backup/tenant-restorer.service';
import { AuthService } from '../auth/auth.service';
import { AuthCookiesService } from '../auth/auth-cookies.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AllConfigType } from '../config/config.type';
import { FileDriver } from '../files/config/file-config.type';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import {
  OutboxChangeDto,
  SyncOutboxService,
} from './sync-outbox.service';
import {
  buildDesktopLeaseExpiry,
  DESKTOP_DEVICE_LICENSE_KEY,
  getLocalHardwareFingerprint,
  readLocalDesktopLicense,
  signDesktopLicense,
  SignedDesktopLicense,
  verifyDesktopLicense,
  verifyDesktopLicenseSignature,
  writeLocalDesktopLicense,
} from './desktop-license.util';
import { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import * as crypto from 'crypto';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

export interface PullCloudDto {
  cloudUrl: string;
  tenantId: string;
  token?: string;
  downloadImages?: boolean;
}

export interface FirstTimeSetupDto {
  cloudUrl: string;
  email: string;
  password: string;
  downloadImages?: boolean;
}

export interface SyncConfigDto {
  cloudSyncUrl?: string;
  tenantId?: string;
  cloudSyncToken?: string;
  offlineSyncEnabled?: boolean;
}

export interface SyncPushPayload {
  tenantId?: string;
  outboxItems?: OutboxChangeDto[];
  shiftSessions?: any[];
  tableSessions?: any[];
  roomSessions?: any[];
  outsideOrders?: any[];
  orders?: any[];
  bills?: any[];
}

export interface SyncUploadFileDto {
  tenantId?: string;
  fileId: string;
  filename?: string;
  base64Data: string;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SYNC_ALLOWED_ROLES = new Set([
  'PLATFORM_SUPER_ADMIN',
  'OWNER_ADMIN',
  'MANAGER',
]);

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);
  private isSyncing = false;
  private syncQueued = false;
  private immediateSyncTimer: NodeJS.Timeout | null = null;
  private readonly deferredPullRetries = new Map<
    string,
    { item: OutboxChangeDto; attempts: number }
  >();
  private lastSyncedAt: Date | null = null;
  private lastPulledSeq = '0';

  // Runtime memory overrides
  private runtimeCloudSyncUrl: string | null = null;
  private runtimeTenantId: string | null = null;
  private runtimeCloudSyncToken: string | null = null;
  private runtimeOfflineSyncEnabled: boolean | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService<AllConfigType>,
    private readonly tenantExporter: TenantExporterService,
    private readonly tenantRestorer: TenantRestorerService,
    private readonly authService: AuthService,
    private readonly authCookiesService: AuthCookiesService,
    private readonly identityContext: IdentityContextService,
    private readonly jwtService: JwtService,
    private readonly syncOutboxService: SyncOutboxService,
    private readonly eventEmitter: EventEmitter2,
  ) {
    const persisted = this.loadPersistedSyncState();
    this.lastSyncedAt = persisted.lastSyncedAt;
    this.lastPulledSeq = persisted.lastPulledSeq;
  }

  private getSyncStatePath(): string {
    return path.resolve(process.cwd(), 'sync-state.json');
  }

  private loadPersistedSyncState(): {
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

  private persistSyncState(date: Date, pulledSeq?: string) {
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

  async requireLocalAdmin(userId?: string): Promise<void> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required.');
    }
    const ctx = await this.identityContext.getByUserId(String(userId));
    if (!ctx || !SYNC_ALLOWED_ROLES.has(ctx.roleCode)) {
      throw new ForbiddenException(
        'Only restaurant owners or managers can manage cloud sync.',
      );
    }
  }

  private async authenticateSyncRequest(
    req: ExpressRequest,
    targetTenantId?: string,
  ): Promise<{ actorUserId: string | null }> {
    if (!targetTenantId) {
      throw new BadRequestException('tenantId is required.');
    }

    const authHeader = req.headers.authorization;
    const bearer =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';
    const headerSyncToken =
      typeof req.headers['x-sync-token'] === 'string'
        ? req.headers['x-sync-token'].trim()
        : '';
    const token = bearer || headerSyncToken;

    if (!token) {
      throw new UnauthorizedException('Missing sync authentication token.');
    }

    const configuredSecret = this.getCloudSyncToken();
    if (configuredSecret && this.timingSafeEquals(token, configuredSecret)) {
      return { actorUserId: null };
    }

    const jwtSecret = this.configService.get('auth.secret', { infer: true });
    let payload: any;
    try {
      payload = await this.jwtService.verifyAsync(token, {
        secret: jwtSecret,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired sync token.');
    }

    if (payload?.scope === 'sync-node') {
      if (String(payload.tenantId) !== String(targetTenantId)) {
        throw new ForbiddenException(
          'Sync node token does not match tenant.',
        );
      }
      return { actorUserId: payload.id ? String(payload.id) : null };
    }

    if (!payload?.id) {
      throw new UnauthorizedException('Invalid sync token payload.');
    }

    const ctx = await this.identityContext.getByUserId(String(payload.id));
    if (!ctx || !SYNC_ALLOWED_ROLES.has(ctx.roleCode)) {
      throw new ForbiddenException('Insufficient role for tenant sync.');
    }
    if (
      ctx.roleCode !== 'PLATFORM_SUPER_ADMIN' &&
      String(ctx.tenantId) !== String(targetTenantId)
    ) {
      throw new ForbiddenException('Tenant mismatch for sync request.');
    }
    return { actorUserId: ctx.userId };
  }

  private signTenantLicensePayload(params: {
    tenantId: string;
    hardwareHash: string;
    deviceLabel: string;
    suspended?: boolean;
    suspendedReason?: string | null;
  }): SignedDesktopLicense {
    return signDesktopLicense({
      version: 2,
      tenantId: String(params.tenantId),
      hardwareHash: params.hardwareHash,
      deviceLabel: params.deviceLabel || 'POS-PC',
      issuedAt: new Date().toISOString(),
      suspended: Boolean(params.suspended),
      suspendedReason: params.suspendedReason || null,
      expiresAt: buildDesktopLeaseExpiry(),
    });
  }

  private async touchDesktopLicenseLastSeen(
    binding: { id: string; valueJson: any },
    boundData: Record<string, any>,
  ): Promise<void> {
    const prevSeen = boundData?.lastSeenAt
      ? Date.parse(String(boundData.lastSeenAt))
      : 0;
    if (prevSeen && Date.now() - prevSeen < 5 * 60 * 1000) {
      return;
    }
    await this.prisma.tenantEntitlement
      .update({
        where: { id: binding.id },
        data: {
          valueJson: {
            ...boundData,
            lastSeenAt: new Date().toISOString(),
          },
        },
      })
      .catch(() => { });
  }

  /**
   * Authorizes Cloud Sync requests (`export-tenant`, `push`) using:
   * 1. A static `CLOUD_SYNC_TOKEN` (if configured on the server), OR
   * 2. A valid `sync-node` JWT issued for `tenantId`, OR
   * 3. A valid user Bearer JWT belonging to `OWNER_ADMIN` / `MANAGER` of `tenantId`, or `PLATFORM_SUPER_ADMIN`.
   * Returns a long-lived `sync-node` JWT when authenticated as a user so offline nodes can keep syncing.
   */
  async authorizeRemoteTenantSync(
    req: ExpressRequest,
    targetTenantId?: string,
    bindDesktopLicense = false,
  ): Promise<{
    nodeSyncToken: string | null;
    signedLicenseHeader: string | null;
  }> {
    const { actorUserId } = await this.authenticateSyncRequest(
      req,
      targetTenantId,
    );

    const hardwareHash =
      typeof req.headers['x-hardware-hash'] === 'string'
        ? req.headers['x-hardware-hash'].trim()
        : '';
    const deviceLabel =
      typeof req.headers['x-device-label'] === 'string'
        ? req.headers['x-device-label'].trim().slice(0, 120)
        : 'POS-PC';

    const existingBinding = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId: String(targetTenantId),
        entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
        effectiveTo: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    const boundData = (existingBinding?.valueJson ?? {}) as {
      hardwareHash?: string;
      deviceLabel?: string;
      activatedAt?: string;
      suspended?: boolean;
      suspendedReason?: string;
      lastSeenAt?: string;
    };

    if (boundData?.suspended) {
      throw new ForbiddenException(
        boundData.suspendedReason ||
        'Offline POS access for this restaurant has been suspended by Super Admin.',
      );
    }

    let signedLicenseHeader: string | null = null;
    if (hardwareHash) {
      if (
        existingBinding &&
        boundData?.hardwareHash &&
        boundData.hardwareHash !== hardwareHash
      ) {
        throw new ForbiddenException(
          'This restaurant is already activated on another PC. Reset the Desktop Device License in Super Admin to activate a new computer.',
        );
      }

      if (
        !bindDesktopLicense &&
        (!existingBinding || !boundData?.hardwareHash)
      ) {
        throw new ForbiddenException(
          'Desktop device license is not bound or was reset. Re-activate this PC.',
        );
      }

      if (existingBinding && boundData?.hardwareHash === hardwareHash) {
        await this.touchDesktopLicenseLastSeen(existingBinding, boundData);
      }

      if (bindDesktopLicense) {
        const nowIso = new Date().toISOString();
        if (!existingBinding) {
          await this.prisma.tenantEntitlement.create({
            data: {
              tenantId: String(targetTenantId),
              entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
              valueJson: {
                hardwareHash,
                deviceLabel: deviceLabel || 'POS-PC',
                activatedAt: nowIso,
                lastSeenAt: nowIso,
                suspended: false,
              },
              effectiveFrom: new Date(),
              changedByUserId: actorUserId,
            },
          });
        } else if (!boundData?.hardwareHash) {
          await this.prisma.tenantEntitlement.update({
            where: { id: existingBinding.id },
            data: {
              valueJson: {
                ...boundData,
                hardwareHash,
                deviceLabel: deviceLabel || 'POS-PC',
                activatedAt: boundData.activatedAt || nowIso,
                lastSeenAt: nowIso,
                suspended: false,
              },
              changedByUserId: actorUserId,
            },
          });
        }

        try {
          const signed = this.signTenantLicensePayload({
            tenantId: String(targetTenantId),
            hardwareHash,
            deviceLabel: deviceLabel || 'POS-PC',
            suspended: false,
          });
          signedLicenseHeader = Buffer.from(
            JSON.stringify(signed),
            'utf8',
          ).toString('base64');
        } catch (err: any) {
          throw new InternalServerErrorException(
            err?.message || 'Unable to sign desktop license.',
          );
        }
      }
    }

    const jwtSecret = this.configService.get('auth.secret', { infer: true });
    const nodeSyncToken =
      bindDesktopLicense && actorUserId
        ? await this.jwtService.signAsync(
          {
            id: actorUserId,
            tenantId: String(targetTenantId),
            scope: 'sync-node',
          },
          { secret: jwtSecret, expiresIn: '365d' },
        )
        : null;

    return { nodeSyncToken, signedLicenseHeader };
  }

  /**
   * CLOUD SERVER ENDPOINT:
   * Issues a freshly signed Desktop License (Allowed or Suspended) so offline nodes stay in lockstep.
   */
  async checkDesktopLicenseStatus(
    req: ExpressRequest,
    targetTenantId?: string,
  ): Promise<{
    allowed: boolean;
    status: 'ALLOWED' | 'SUSPENDED' | 'UNBOUND' | 'MISMATCH';
    reason?: string;
    signedLicense?: SignedDesktopLicense | null;
  }> {
    await this.authenticateSyncRequest(req, targetTenantId);

    const hardwareHash =
      typeof req.headers['x-hardware-hash'] === 'string'
        ? req.headers['x-hardware-hash'].trim()
        : '';
    const deviceLabel =
      typeof req.headers['x-device-label'] === 'string'
        ? req.headers['x-device-label'].trim().slice(0, 120)
        : 'POS-PC';

    if (!hardwareHash) {
      throw new BadRequestException('x-hardware-hash header is required.');
    }

    const existingBinding = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId: String(targetTenantId),
        entitlementKey: DESKTOP_DEVICE_LICENSE_KEY,
        effectiveTo: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    const boundData = (existingBinding?.valueJson ?? {}) as {
      hardwareHash?: string;
      deviceLabel?: string;
      activatedAt?: string;
      suspended?: boolean;
      suspendedReason?: string;
      lastSeenAt?: string;
    };

    if (boundData?.suspended) {
      await this.touchDesktopLicenseLastSeen(existingBinding!, boundData);
      const targetHash = boundData.hardwareHash || hardwareHash;
      let signedLicense: SignedDesktopLicense | null = null;
      if (targetHash === hardwareHash) {
        try {
          signedLicense = this.signTenantLicensePayload({
            tenantId: String(targetTenantId),
            hardwareHash,
            deviceLabel: boundData.deviceLabel || deviceLabel,
            suspended: true,
            suspendedReason:
              boundData.suspendedReason ||
              'Offline POS access has been suspended by the platform administrator.',
          });
        } catch {
          signedLicense = null;
        }
      }
      return {
        allowed: false,
        status: 'SUSPENDED',
        reason:
          boundData.suspendedReason ||
          'Offline POS access has been suspended by the platform administrator.',
        signedLicense,
      };
    }

    if (!existingBinding || !boundData?.hardwareHash) {
      return {
        allowed: false,
        status: 'UNBOUND',
        reason:
          'Desktop device license is not bound or was reset. Re-activate this PC.',
        signedLicense: null,
      };
    }

    if (boundData.hardwareHash !== hardwareHash) {
      return {
        allowed: false,
        status: 'MISMATCH',
        reason:
          'This restaurant is activated on a different POS computer hardware ID.',
        signedLicense: null,
      };
    }

    await this.touchDesktopLicenseLastSeen(existingBinding, boundData);
    try {
      const signedLicense = this.signTenantLicensePayload({
        tenantId: String(targetTenantId),
        hardwareHash,
        deviceLabel: boundData.deviceLabel || deviceLabel,
        suspended: false,
      });
      return {
        allowed: true,
        status: 'ALLOWED',
        signedLicense,
      };
    } catch (err: any) {
      throw new InternalServerErrorException(
        err?.message || 'Unable to sign desktop license.',
      );
    }
  }

  private timingSafeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  /**
   * Updates runtime configuration and persists to .env
   */
  async updateConfig(dto: SyncConfigDto) {
    if (dto.cloudSyncUrl !== undefined)
      this.runtimeCloudSyncUrl = dto.cloudSyncUrl;
    if (dto.tenantId !== undefined) this.runtimeTenantId = dto.tenantId;
    if (dto.cloudSyncToken !== undefined)
      this.runtimeCloudSyncToken = dto.cloudSyncToken;
    if (dto.offlineSyncEnabled !== undefined)
      this.runtimeOfflineSyncEnabled = dto.offlineSyncEnabled;

    this.persistEnvConfig({
      CLOUD_SYNC_URL: this.getCloudSyncUrl(),
      TENANT_ID: this.getTenantId(),
      CLOUD_SYNC_TOKEN: this.getCloudSyncToken(),
      OFFLINE_SYNC_ENABLED: this.isOfflineSyncEnabled() ? 'true' : 'false',
    });

    await this.syncOutboxService.ensureOutboxTriggers(
      this.isOfflineSyncEnabled() ? 'DESKTOP' : 'CLOUD',
    );

    if (this.isOfflineSyncEnabled()) {
      this.eventEmitter.emit('sync.enabled');
    }

    return this.getSyncStatus();
  }

  private persistEnvConfig(vars: Record<string, string>) {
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

  /**
   * CLOUD SERVER ENDPOINT:
   * Exports full tenant data archive for the local offline client to pull.
   */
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

  /**
   * FIRST TIME SETUP (From Sign-In Page):
   * Validates manager credentials on the Cloud, downloads restaurant database + images,
   * creates local account, and logs the manager in immediately!
   */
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
    const token = dto.token || this.getCloudSyncToken();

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
    await this.updateConfig({
      cloudSyncUrl: cleanUrl,
      tenantId: dto.tenantId,
      cloudSyncToken: longLivedNodeToken,
      offlineSyncEnabled: true,
    });

    // Cache Cloudinary / remote images locally so they work without internet!
    let imagesCached = 0;
    if (dto.downloadImages !== false) {
      imagesCached = await this.cacheImagesForOffline(dto.tenantId);
    }

    const syncedAt = new Date();
    this.persistSyncState(syncedAt, latestCloudSeq);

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

  private async cacheRemoteFilesForChanges(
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

  /**
   * CLOUD SERVER ENDPOINT:
   * Receives base64 media file uploaded from an offline node, pushes it to Cloudinary
   * (or local Cloud storage if Cloudinary is not enabled), and upserts `file` preserving `fileId`.
   */
  async handleIncomingFileUpload(
    tenantId: string,
    dto: SyncUploadFileDto,
  ): Promise<{ success: boolean; file: { id: string; path: string } }> {
    if (!dto?.fileId || !UUID_PATTERN.test(dto.fileId)) {
      throw new BadRequestException('Valid fileId UUID is required.');
    }
    if (!dto?.base64Data || typeof dto.base64Data !== 'string') {
      throw new BadRequestException('base64Data is required.');
    }

    const buffer = Buffer.from(dto.base64Data, 'base64');
    // Align with /files max (~5MB): sync must not accept multi‑tens‑of‑MB base64 blobs.
    const maxSyncUploadBytes = 5 * 1024 * 1024;
    if (buffer.length === 0 || buffer.length > maxSyncUploadBytes) {
      throw new BadRequestException(
        'Uploaded file must be between 1 byte and 5 MB.',
      );
    }

    const rawName = path.basename(dto.filename || `${dto.fileId}.jpg`);
    const extMatch = rawName.match(/\.(jpg|jpeg|png|gif|webp|svg|bmp|tiff|pdf)$/i);
    const cleanExt = extMatch ? extMatch[1].toLowerCase() : 'jpg';

    const driver = this.configService.get('file.driver', { infer: true });
    const cloudName = this.configService.get('file.cloudinaryCloudName', {
      infer: true,
    });
    const apiKey = this.configService.get('file.cloudinaryApiKey', {
      infer: true,
    });
    const apiSecret = this.configService.get('file.cloudinaryApiSecret', {
      infer: true,
    });

    let uploadedPath: string;
    if (
      driver === FileDriver.CLOUDINARY &&
      cloudName &&
      apiKey &&
      apiSecret
    ) {
      cloudinary.config({
        cloud_name: cloudName,
        api_key: apiKey,
        api_secret: apiSecret,
      });

      const uploadResult = await new Promise<UploadApiResponse>(
        (resolve, reject) => {
          const uploadStream = cloudinary.uploader.upload_stream(
            {
              folder: 'restaurant',
              resource_type: 'auto',
            },
            (error, result) => {
              if (error) return reject(error);
              if (!result) {
                return reject(
                  new Error('Cloudinary upload returned empty response'),
                );
              }
              resolve(result);
            },
          );
          uploadStream.end(buffer);
        },
      );
      uploadedPath = uploadResult.secure_url;
    } else {
      const filesDir = path.resolve(process.cwd(), 'files');
      if (!fs.existsSync(filesDir)) {
        fs.mkdirSync(filesDir, { recursive: true });
      }
      const localName = `sync_${dto.fileId.replace(/-/g, '')}.${cleanExt}`;
      fs.writeFileSync(path.join(filesDir, localName), buffer);
      uploadedPath = `/backend/v1/files/${localName}`;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL app.sync_applying = 'true';`);
      await tx.file.upsert({
        where: { id: dto.fileId },
        create: { id: dto.fileId, path: uploadedPath },
        update: { path: uploadedPath },
      });
    });

    this.logger.log(
      `Relayed offline file ${dto.fileId} for tenant ${tenantId} -> ${uploadedPath}`,
    );

    return {
      success: true,
      file: { id: dto.fileId, path: uploadedPath },
    };
  }

  /**
   * RECEIVER (Runs on Contabo Cloud):
   * Applies outbox mutations (menus, catalog, media, inventory, sessions, orders, bills, finance, etc.)
   * and/or legacy payloads inside `app.sync_applying = 'true'`.
   */
  async handleIncomingPush(tenantId: string, payload: SyncPushPayload) {
    this.logger.log(`Received incoming sync push for tenant ${tenantId}`);
    let outboxApplied = 0;
    let outboxSkipped = 0;
    let ordersCount = 0;
    let billsCount = 0;

    if (Array.isArray(payload.outboxItems) && payload.outboxItems.length > 0) {
      const res = await this.syncOutboxService.applyOutboxBatch(
        tenantId,
        payload.outboxItems,
        'PUSH_TO_CLOUD',
      );
      outboxApplied = res.appliedCount;
      outboxSkipped = res.skippedCount;
    }

    const hasLegacyPayload = Boolean(
      payload.shiftSessions?.length ||
      payload.tableSessions?.length ||
      payload.roomSessions?.length ||
      payload.outsideOrders?.length ||
      payload.orders?.length ||
      payload.bills?.length,
    );

    if (hasLegacyPayload) {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL app.sync_applying = 'true';`);
          for (const shift of payload.shiftSessions ?? []) {
            const data = { ...shift, tenantId };
            await tx.shiftSession.upsert({
              where: { id: shift.id },
              create: data,
              update: {
                state: data.state,
                clockOutAt: data.clockOutAt,
                lateByMinutes: data.lateByMinutes,
                version: data.version,
              },
            });
          }

          for (const session of payload.tableSessions ?? []) {
            const data = { ...session, tenantId };
            await tx.tableSession.upsert({
              where: { id: session.id },
              create: data,
              update: {
                status: data.status,
                guestCount: data.guestCount,
                billRequestedAt: data.billRequestedAt,
                closedAt: data.closedAt,
                closedByMembershipId: data.closedByMembershipId,
                closeReason: data.closeReason,
                version: data.version,
              },
            });
          }

          for (const roomSession of payload.roomSessions ?? []) {
            const data = { ...roomSession, tenantId };
            await tx.roomSession.upsert({
              where: { id: roomSession.id },
              create: data,
              update: {
                status: data.status,
                billRequestedAt: data.billRequestedAt,
                closedAt: data.closedAt,
                closedByMembershipId: data.closedByMembershipId,
                version: data.version,
              },
            });
          }

          for (const outsideOrder of payload.outsideOrders ?? []) {
            const data = { ...outsideOrder, tenantId };
            await tx.outsideOrder.upsert({
              where: { id: outsideOrder.id },
              create: data,
              update: {
                status: data.status,
                closedAt: data.closedAt,
                closedByMembershipId: data.closedByMembershipId,
                version: data.version,
              },
            });
          }

          for (const order of payload.orders ?? []) {
            const { items = [], ...orderFields } = order;
            const orderData = { ...orderFields, tenantId };
            await tx.order.upsert({
              where: { id: order.id },
              create: orderData,
              update: {
                status: orderData.status,
                version: orderData.version,
              },
            });

            for (const item of items) {
              const { modifiers = [], ...itemFields } = item;
              const itemData = { ...itemFields, tenantId };
              await tx.orderItem.upsert({
                where: { id: item.id },
                create: itemData,
                update: {
                  state: itemData.state,
                  quantity: itemData.quantity,
                  acknowledgedAt: itemData.acknowledgedAt,
                  preparationStartedAt: itemData.preparationStartedAt,
                  readyAt: itemData.readyAt,
                  servedAt: itemData.servedAt,
                  cancelledAt: itemData.cancelledAt,
                  cancelledByMembershipId: itemData.cancelledByMembershipId,
                  cancellationReason: itemData.cancellationReason,
                  version: itemData.version,
                },
              });

              for (const mod of modifiers) {
                await tx.orderItemModifier.upsert({
                  where: { id: mod.id },
                  create: { ...mod, tenantId },
                  update: {},
                });
              }
            }
            ordersCount++;
          }

          for (const bill of payload.bills ?? []) {
            const { lines = [], payments = [], ...billFields } = bill;
            const billData = { ...billFields, tenantId };
            await tx.bill.upsert({
              where: { id: bill.id },
              create: billData,
              update: {
                status: billData.status,
                subtotalAmount: billData.subtotalAmount,
                cancelledAmount: billData.cancelledAmount,
                totalAmount: billData.totalAmount,
                amountPaid: billData.amountPaid,
                paidAt: billData.paidAt,
                closedAt: billData.closedAt,
                closedByMembershipId: billData.closedByMembershipId,
                reopenedAt: billData.reopenedAt,
                version: billData.version,
              },
            });

            for (const line of lines) {
              await tx.billLine.upsert({
                where: { id: line.id },
                create: { ...line, tenantId },
                update: {
                  quantity: line.quantity,
                  lineTotal: line.lineTotal,
                  chargeStatus: line.chargeStatus,
                },
              });
            }

            for (const payment of payments) {
              await tx.payment.upsert({
                where: { id: payment.id },
                create: { ...payment, tenantId },
                update: {
                  status: payment.status,
                  collectedAt: payment.collectedAt,
                  verifiedAt: payment.verifiedAt,
                  settledAt: payment.settledAt,
                  cancelledAt: payment.cancelledAt,
                  version: payment.version,
                },
              });
            }

            billsCount++;
          }
        },
        { timeout: 60_000, maxWait: 15_000 },
      );
    }

    return {
      success: true,
      outboxApplied,
      outboxSkipped,
      ordersSynced: ordersCount,
      billsSynced: billsCount,
      syncedAt: new Date().toISOString(),
    };
  }

  private async relayLocalFilesToCloud(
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

  /**
   * SENDER & PULLER (Runs on Local Offline PC):
   * Background two-way cycle:
   * 1) Push all pending local `sync_outbox` mutations (+ Cloudinary media relay) to Cloud
   * 2) Pull incremental Cloud `sync_outbox` changes (`afterSeq`) + cache remote Cloudinary photos locally
   */
  /**
   * Nudges a debounced sync cycle right away when local data changes.
   * If offline, runOfflineSyncCycle exits cleanly leaving rows PENDING for the 45s fallback.
   */
  triggerImmediateSync(delayMs = 1500): void {
    if (!this.isOfflineSyncEnabled()) return;
    if (this.isSyncing) {
      this.syncQueued = true;
      return;
    }
    if (this.immediateSyncTimer) {
      clearTimeout(this.immediateSyncTimer);
    }
    this.immediateSyncTimer = setTimeout(() => {
      this.immediateSyncTimer = null;
      this.runOfflineSyncCycle().catch(() => {});
    }, delayMs);
  }

  async runOfflineSyncCycle(): Promise<{
    status: string;
    message: string;
    pushedCount?: number;
    pulledCount?: number;
  }> {
    if (!this.isOfflineSyncEnabled()) {
      return {
        status: 'disabled',
        message: 'Offline sync is not enabled on this instance.',
      };
    }

    const cloudUrl = this.getCloudSyncUrl();
    const token = this.getCloudSyncToken();
    const tenantId = this.getTenantId();

    if (!cloudUrl || !tenantId) {
      return {
        status: 'skipped',
        message: 'Missing CLOUD_SYNC_URL or TENANT_ID.',
      };
    }

    if (this.isSyncing) {
      return { status: 'busy', message: 'Sync cycle already in progress.' };
    }

    this.isSyncing = true;
    try {
      // 1. Internet Check
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 6000);

      const healthRes = await fetch(`${cloudUrl}/backend/v1/health`, {
        signal: controller.signal,
      }).catch(() => null);

      clearTimeout(timeoutId);

      if (!healthRes || !healthRes.ok) {
        return {
          status: 'offline',
          message: 'Cloud server not reachable. Operating offline safely.',
        };
      }

      const { hardwareHash, deviceLabel } = getLocalHardwareFingerprint();
      const authHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'x-sync-token': token,
        'x-tenant-id': tenantId,
        'x-hardware-hash': hardwareHash,
        'x-device-label': deviceLabel,
      };

      // 1.5 License & Suspension Check-in (updates local signed license.json)
      const licenseCheckRes = await fetch(
        `${cloudUrl}/backend/v1/sync/license-check?tenantId=${encodeURIComponent(tenantId)}`,
        {
          method: 'GET',
          headers: authHeaders,
        },
      ).catch(() => null);

      if (licenseCheckRes && licenseCheckRes.ok) {
        const licData = (await licenseCheckRes.json().catch(() => null)) as {
          allowed?: boolean;
          status?: string;
          reason?: string;
          signedLicense?: SignedDesktopLicense | null;
        } | null;

        if (licData?.signedLicense) {
          const sigCheck = verifyDesktopLicenseSignature(
            licData.signedLicense,
            hardwareHash,
            tenantId,
          );
          if (sigCheck.valid) {
            writeLocalDesktopLicense(licData.signedLicense);
          }
        }

        if (licData && licData.allowed === false) {
          const msg =
            licData.reason ||
            'Offline access is suspended or unbound on Cloud.';
          this.logger.warn(`Cloud license check blocked sync: ${msg}`);
          return {
            status:
              licData.status === 'SUSPENDED' ? 'suspended' : 'error',
            message: msg,
          };
        }
      }

      let totalPushed = 0;
      let totalPulled = 0;

      // 2. PUSH PHASE: Drain local `sync_outbox` in batches
      for (let batchIdx = 0; batchIdx < 5; batchIdx++) {
        const pendingRows =
          await this.syncOutboxService.getPendingLocalOutbox(200);
        if (pendingRows.length === 0) break;

        const seqs = pendingRows.map((r) => r.seq);
        try {
          const relayedFileIds = await this.relayLocalFilesToCloud(
            pendingRows,
            cloudUrl,
            authHeaders,
            tenantId,
          );

          const outboxItems = pendingRows.filter(
            (r) =>
              !(
                r.tableName === 'file' &&
                r.operation === 'UPSERT' &&
                relayedFileIds.has(r.recordId)
              ),
          );

          if (outboxItems.length > 0) {
            const pushRes = await fetch(`${cloudUrl}/backend/v1/sync/push`, {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({
                tenantId,
                outboxItems,
              }),
            });

            if (!pushRes.ok) {
              const errText = await pushRes
                .text()
                .catch(() => pushRes.statusText);
              await this.syncOutboxService.markOutboxError(seqs, errText);
              this.logger.warn(
                `Cloud sync push rejected (${pushRes.status}): ${errText}`,
              );
              return {
                status: 'error',
                message: `Cloud rejected sync push (${pushRes.status}): ${errText}`,
              };
            }
          }

          await this.syncOutboxService.markOutboxSynced(seqs);
          totalPushed += pendingRows.length;

          if (pendingRows.length < 200) break;
        } catch (batchErr: any) {
          await this.syncOutboxService.markOutboxError(
            seqs,
            batchErr?.message || 'Push batch failed',
          );
          return {
            status: 'error',
            message: batchErr?.message || 'Push batch failed',
          };
        }
      }

      // 3. PULL PHASE: Fetch Cloud changes since `lastPulledSeq`
      let nextSeq = this.lastPulledSeq;
      for (let pageIdx = 0; pageIdx < 5; pageIdx++) {
        const pullUrl = `${cloudUrl}/backend/v1/sync/pull-changes?tenantId=${encodeURIComponent(tenantId)}&afterSeq=${encodeURIComponent(nextSeq)}&limit=200`;
        const pullRes = await fetch(pullUrl, {
          method: 'GET',
          headers: authHeaders,
        });

        if (!pullRes.ok) {
          const errText = await pullRes.text().catch(() => pullRes.statusText);
          this.logger.warn(
            `Cloud incremental pull failed (${pullRes.status}): ${errText}`,
          );
          break;
        }

        const pullData = (await pullRes.json()) as {
          changes: OutboxChangeDto[];
          nextSeq: string;
          hasMore: boolean;
        };

        const changes = Array.isArray(pullData?.changes)
          ? pullData.changes
          : [];
        if (changes.length > 0) {
          await this.cacheRemoteFilesForChanges(changes);
          const protectedKeys =
            await this.syncOutboxService.getLocalPendingKeys();
          const applied = await this.syncOutboxService.applyOutboxBatch(
            tenantId,
            changes,
            'PULL_TO_DESKTOP',
            protectedKeys,
          );
          totalPulled += applied.appliedCount;

          for (const deferred of applied.deferredItems) {
            const key = `${deferred.tableName}::${deferred.recordId}`;
            const existing = this.deferredPullRetries.get(key);
            const attempts = (existing?.attempts ?? 0) + 1;
            if (attempts <= 3) {
              this.deferredPullRetries.set(key, { item: deferred, attempts });
            } else {
              this.deferredPullRetries.delete(key);
              this.logger.warn(
                `Dropped deferred pull item ${key} after ${attempts - 1} failed retries.`,
              );
            }
          }
        }

        if (pullData?.nextSeq && /^\d+$/.test(String(pullData.nextSeq))) {
          nextSeq = String(pullData.nextSeq);
        }

        if (!pullData?.hasMore) break;
      }

      // Retry any previously deferred pull items now that newer parent rows may have arrived
      if (this.deferredPullRetries.size > 0) {
        const retryEntries = Array.from(this.deferredPullRetries.entries());
        const retryItems = retryEntries.map(([, v]) => v.item);
        const protectedKeys =
          await this.syncOutboxService.getLocalPendingKeys();
        const retried = await this.syncOutboxService.applyOutboxBatch(
          tenantId,
          retryItems,
          'PULL_TO_DESKTOP',
          protectedKeys,
        );
        totalPulled += retried.appliedCount;

        const stillFailedKeys = new Set(
          retried.deferredItems.map((d) => `${d.tableName}::${d.recordId}`),
        );
        for (const [key, entry] of retryEntries) {
          if (!stillFailedKeys.has(key)) {
            this.deferredPullRetries.delete(key);
          } else if (entry.attempts >= 3) {
            this.deferredPullRetries.delete(key);
            this.logger.warn(
              `Dropped deferred pull item ${key} after 3 failed retries.`,
            );
          } else {
            this.deferredPullRetries.set(key, {
              item: entry.item,
              attempts: entry.attempts + 1,
            });
          }
        }
      }

      const syncCompletedAt = new Date();
      this.persistSyncState(syncCompletedAt, nextSeq);

      if (totalPushed > 0 || totalPulled > 0) {
        this.logger.log(
          `Two-way sync complete: pushed ${totalPushed} local changes, pulled ${totalPulled} cloud changes.`,
        );
      }

      return {
        status: 'success',
        pushedCount: totalPushed,
        pulledCount: totalPulled,
        message: `Synced: pushed ${totalPushed} local changes and pulled ${totalPulled} cloud updates.`,
      };
    } catch (err: any) {
      this.logger.warn(`Sync attempt notice: ${err.message}`);
      return { status: 'error', message: err.message };
    } finally {
      this.isSyncing = false;
      if (this.syncQueued) {
        this.syncQueued = false;
        this.triggerImmediateSync(250);
      }
    }
  }

  /**
   * Status summary for the Manager UI
   */
  async getSyncStatus() {
    const cloudUrl = this.getCloudSyncUrl();
    const tenantId = this.getTenantId();
    const isEnabled = this.isOfflineSyncEnabled();

    let isCloudReachable = false;
    if (cloudUrl) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(`${cloudUrl}/backend/v1/health`, {
          signal: controller.signal,
        }).catch(() => null);
        clearTimeout(timeoutId);
        isCloudReachable = Boolean(res && res.ok);
      } catch {
        isCloudReachable = false;
      }
    }

    let pendingOrdersCount = 0;
    let pendingBillsCount = 0;
    let outboxStats = {
      pendingOutboxCount: 0,
      failedOutboxCount: 0,
      lastSyncError: null as string | null,
      pendingByCategory: {
        menusAndCatalog: 0,
        ordersAndBills: 0,
        filesAndMedia: 0,
        other: 0,
      },
    };

    try {
      outboxStats = await this.syncOutboxService.getOutboxStatusStats();
    } catch {
      // quiet fallback
    }

    if (tenantId) {
      try {
        const sinceDate =
          this.lastSyncedAt || new Date(Date.now() - 24 * 60 * 60 * 1000);
        pendingOrdersCount = await this.prisma.order.count({
          where: { tenantId, updatedAt: { gte: sinceDate } },
        });
        pendingBillsCount = await this.prisma.bill.count({
          where: { tenantId, updatedAt: { gte: sinceDate } },
        });
      } catch {
        // quiet fallback
      }
    }

    return {
      offlineSyncEnabled: isEnabled,
      cloudSyncUrl: cloudUrl,
      tenantId: tenantId,
      cloudReachable: isCloudReachable,
      lastSyncedAt: this.lastSyncedAt ? this.lastSyncedAt.toISOString() : null,
      lastPulledSeq: this.lastPulledSeq,
      pendingOrdersCount,
      pendingBillsCount,
      ...outboxStats,
      localServerIp: this.getLocalIpAddress(),
      availableIps: this.getAllLocalIpAddresses(),
    };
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
