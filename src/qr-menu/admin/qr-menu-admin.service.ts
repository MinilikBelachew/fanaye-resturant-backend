import {
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import {
  QrMenuConfigDto,
  UpdateQrMenuConfigDto,
} from '../dto/qr-menu-config.dto';
import { SiteService } from '../../site/site.service';
import { DEFAULT_CONFIG } from '../shared/qr-menu.constants';

@Injectable()
export class QrMenuAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly sites: SiteService,
  ) {}

  async getAdminConfig(userId: string): Promise<QrMenuConfigDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('Tenant context required.');
    }

    const site = await this.sites.ensureSiteForTenant(context.tenantId);
    const raw = (site.qrMenuConfigJson as Record<string, unknown>) || {};
    return {
      ...DEFAULT_CONFIG,
      ...raw,
    };
  }

  async updateAdminConfig(
    userId: string,
    dto: UpdateQrMenuConfigDto,
  ): Promise<QrMenuConfigDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('Tenant context required.');
    }

    const site = await this.sites.ensureSiteForTenant(context.tenantId);
    const existing = (site.qrMenuConfigJson as Record<string, unknown>) || {};
    const merged = { ...existing, ...dto };
    const updated = await this.prisma.tenantSite.update({
      where: { id: site.id },
      data: {
        qrMenuConfigJson: merged as unknown as Prisma.InputJsonValue,
      },
    });

    const raw = (updated.qrMenuConfigJson as Record<string, unknown>) || {};
    return {
      ...DEFAULT_CONFIG,
      ...raw,
    };
  }

  async updatePublicSlug(userId: string, slug: string) {
    return this.sites.updatePublicSlug(userId, slug);
  }

  async getTablesQrData(userId: string) {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('Tenant context required.');
    }

    const site = await this.sites.ensureSiteForTenant(context.tenantId);
    const slug = site.slug;

    const membership = context.staffMembershipId
      ? await this.prisma.tenantStaffMembership.findUnique({
          where: { id: context.staffMembershipId },
          include: {
            branchAssignments: {
              where: { status: 'ACTIVE' },
              select: { branchId: true },
            },
          },
        })
      : null;

    const assignedBranchIds =
      membership?.branchAssignments.map((a) => a.branchId) ?? [];

    // Owner / no single branch assignment / multi-branch → tenant-wide tables.
    // Single-branch manager → only their branch.
    const managesAllBranches =
      context.roleCode === 'OWNER_ADMIN' || assignedBranchIds.length !== 1;

    const scopedBranchId = managesAllBranches
      ? null
      : (assignedBranchIds[0] ?? context.branchId);

    const tables = await this.prisma.diningTable.findMany({
      where: {
        tenantId: context.tenantId,
        archivedAt: null,
        ...(scopedBranchId ? { branchId: scopedBranchId } : {}),
      },
      include: {
        location: true,
        branch: true,
      },
      orderBy: [
        { branch: { name: 'asc' } },
        { sortOrder: 'asc' },
        { displayName: 'asc' },
      ],
    });

    return {
      slug,
      managesAllBranches,
      tables: tables.map((t) => ({
        id: t.id,
        displayName: t.displayName,
        displayNumber: t.displayNumber,
        locationName: t.location.name,
        // UI-only for multi-branch managers — never required for print.
        branchName: managesAllBranches ? t.branch.name : null,
        status: t.status,
        qrRelativeUrl: `/r/${slug}/t/${t.id}`,
        qrFullUrl: `${slug}/t/${t.id}`,
      })),
    };
  }
}
