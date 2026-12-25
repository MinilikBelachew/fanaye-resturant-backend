import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import {
  QrMenuConfigDto,
  UpdateQrMenuConfigDto,
} from './dto/qr-menu-config.dto';
import {
  PublicActiveSessionDto,
  PublicTableMenuResponseDto,
} from './dto/public-table-menu-response.dto';
import { GuestOrderDto, GuestOrderResponseDto } from './dto/guest-order.dto';
import {
  ServiceRequestDto,
  ServiceRequestResponseDto,
} from './dto/service-request.dto';
import { SiteService } from '../site/site.service';
import { InventoryService } from '../inventory/inventory.service';
import { QrMenuAdminService } from './admin/qr-menu-admin.service';
import { QrMenuGuestService } from './guest/qr-menu-guest.service';
import { QrMenuReadsService } from './reads/qr-menu-reads.service';

@Injectable()
export class QrMenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly sites: SiteService,
    private readonly inventory: InventoryService,
    private readonly reads: QrMenuReadsService,
    private readonly guest: QrMenuGuestService,
    private readonly admin: QrMenuAdminService,
  ) {}

  async getPublicTableMenu(
    slug: string,
    tableId: string,
  ): Promise<PublicTableMenuResponseDto> {
    return this.reads.getPublicTableMenu(slug, tableId);
  }

  /**
   * Lightweight poll target for guest tables — session/order status only.
   * Avoids re-downloading the full menu every few seconds.
   */
  async getPublicTableSession(
    slug: string,
    tableId: string,
  ): Promise<{ activeSession: PublicActiveSessionDto | null }> {
    return this.reads.getPublicTableSession(slug, tableId);
  }

  async submitGuestOrder(
    slug: string,
    tableId: string,
    dto: GuestOrderDto,
  ): Promise<GuestOrderResponseDto> {
    return this.guest.submitGuestOrder(slug, tableId, dto);
  }

  async submitServiceRequest(
    slug: string,
    tableId: string,
    dto: ServiceRequestDto,
  ): Promise<ServiceRequestResponseDto> {
    return this.guest.submitServiceRequest(slug, tableId, dto);
  }

  async getAdminConfig(userId: string): Promise<QrMenuConfigDto> {
    return this.admin.getAdminConfig(userId);
  }

  async updateAdminConfig(
    userId: string,
    dto: UpdateQrMenuConfigDto,
  ): Promise<QrMenuConfigDto> {
    return this.admin.updateAdminConfig(userId, dto);
  }

  async updatePublicSlug(userId: string, slug: string) {
    return this.admin.updatePublicSlug(userId, slug);
  }

  async getTablesQrData(userId: string) {
    return this.admin.getTablesQrData(userId);
  }
}
