import { Injectable } from '@nestjs/common';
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
import { SyncOutboxService } from './sync-outbox.service';
import { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { SyncAccessService } from './access/sync-access.service';
import { SyncCloudService } from './cloud/sync-cloud.service';
import { SyncCycleService } from './cycle/sync-cycle.service';
import { SyncFilesService } from './files/sync-files.service';
import { SyncSetupService } from './setup/sync-setup.service';
import { SyncStateService } from './state/sync-state.service';
import { SyncStatusService } from './status/sync-status.service';
import {
  FirstTimeSetupDto,
  PullCloudDto,
  SyncConfigDto,
  SyncPushPayload,
  SyncUploadFileDto,
} from './shared/sync.dto';

export {
  FirstTimeSetupDto,
  PullCloudDto,
  SyncConfigDto,
  SyncPushPayload,
  SyncUploadFileDto,
} from './shared/sync.dto';

@Injectable()
export class SyncService {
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
    private readonly state: SyncStateService,
    private readonly access: SyncAccessService,
    private readonly setup: SyncSetupService,
    private readonly cloud: SyncCloudService,
    private readonly files: SyncFilesService,
    private readonly cycle: SyncCycleService,
    private readonly status: SyncStatusService,
  ) {}

  isOfflineSyncEnabled(): boolean {
    return this.state.isOfflineSyncEnabled();
  }

  getCloudSyncUrl(): string {
    return this.state.getCloudSyncUrl();
  }

  getCloudSyncToken(): string {
    return this.state.getCloudSyncToken();
  }

  getTenantId(): string {
    return this.state.getTenantId();
  }

  async requireLocalAdmin(userId?: string): Promise<void> {
    return this.access.requireLocalAdmin(userId);
  }

  async authorizeRemoteTenantSync(
    req: ExpressRequest,
    targetTenantId?: string,
    bindDesktopLicense = false,
  ) {
    return this.access.authorizeRemoteTenantSync(
      req,
      targetTenantId,
      bindDesktopLicense,
    );
  }

  async checkDesktopLicenseStatus(
    req: ExpressRequest,
    targetTenantId?: string,
  ) {
    return this.access.checkDesktopLicenseStatus(req, targetTenantId);
  }

  async updateConfig(dto: SyncConfigDto) {
    return this.status.updateConfig(dto);
  }

  async exportTenantData(tenantId: string) {
    return this.setup.exportTenantData(tenantId);
  }

  async firstTimeSetup(dto: FirstTimeSetupDto, res: ExpressResponse) {
    return this.setup.firstTimeSetup(dto, res);
  }

  async pullAllFromCloud(dto: PullCloudDto) {
    return this.setup.pullAllFromCloud(dto);
  }

  async cacheImagesForOffline(tenantId: string): Promise<number> {
    return this.files.cacheImagesForOffline(tenantId);
  }

  async handleIncomingFileUpload(tenantId: string, dto: SyncUploadFileDto) {
    return this.cloud.handleIncomingFileUpload(tenantId, dto);
  }

  async handleIncomingPush(tenantId: string, payload: SyncPushPayload) {
    return this.cloud.handleIncomingPush(tenantId, payload);
  }

  triggerImmediateSync(delayMs = 1500): void {
    return this.cycle.triggerImmediateSync(delayMs);
  }

  async runOfflineSyncCycle() {
    return this.cycle.runOfflineSyncCycle();
  }

  async getSyncStatus() {
    return this.status.getSyncStatus();
  }

  getLocalIpAddress(): string {
    return this.state.getLocalIpAddress();
  }

  getAllLocalIpAddresses(): { name: string; ip: string }[] {
    return this.state.getAllLocalIpAddresses();
  }
}
