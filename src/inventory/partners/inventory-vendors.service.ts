import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateVendorDto,
  InventoryListQueryDto,
  UpdateVendorDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { pageOf } from '../inventory-page';

@Injectable()
export class InventoryVendorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
  ) {}

  async listVendors(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const { page, limit, skip } = pageOf(query);

    const centralScope =
      (await this.access.hasCentralInventoryScope(ctx)) ||
      (await this.access.isCrossBranchPurchaser(ctx));
    let branchFilter: Prisma.VendorWhereInput = {};
    if (query.scope === 'CENTRAL') {
      branchFilter = { branchId: null };
    } else if (query.branchId && centralScope) {
      if (query.scope === 'BRANCH_ONLY') {
        branchFilter = { branchId: query.branchId };
      } else {
        branchFilter = {
          OR: [{ branchId: null }, { branchId: query.branchId }],
        };
      }
    } else if (!centralScope && ctx.branchId) {
      branchFilter = {
        OR: [{ branchId: null }, { branchId: ctx.branchId }],
      };
    }

    const term = { contains: query.q?.trim(), mode: 'insensitive' as const };
    const where: Prisma.VendorWhereInput = {
      tenantId: ctx.tenantId!,
      status: query.status || undefined,
      type: query.type || undefined,
      AND: [
        branchFilter,
        ...(query.scope === 'BRANCH_ONLY' && query.branchId
          ? [{ branchId: query.branchId }]
          : []),
      ],
      ...(term.contains
        ? {
            OR: [
              { name: term },
              { contactPerson: term },
              { phone: term },
              { address: term },
              { branch: { name: term } },
            ],
          }
        : {}),
    };
    const [rows, total, central] = await this.prisma.$transaction([
      this.prisma.vendor.findMany({
        where,
        orderBy: [{ status: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
        include: {
          branch: { select: { id: true, name: true, displayCode: true } },
        },
      }),
      this.prisma.vendor.count({ where }),
      this.prisma.vendor.count({ where: { AND: [where, { branchId: null }] } }),
    ]);
    return {
      data: rows.map((v) => this.toVendorDto(v)),
      meta: {
        page,
        limit,
        total,
        central,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async createVendor(userId: string, dto: CreateVendorDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['manage', 'receive', 'purchase'],
    });
    this.access.assertVendorManageAccess(
      ctx,
      'Only owners, store managers, managers, or purchasers can register vendors.',
    );

    const centralScope =
      (await this.access.hasCentralInventoryScope(ctx)) ||
      (await this.access.isCrossBranchPurchaser(ctx));
    let targetBranchId: string | null = null;
    if (!centralScope && ctx.branchId) {
      targetBranchId = ctx.branchId;
    } else if (dto.branchId) {
      const branch = await this.prisma.branch.findFirst({
        where: { id: dto.branchId, tenantId: ctx.tenantId! },
      });
      if (!branch) throw new NotFoundException('Branch not found.');
      targetBranchId = branch.id;
    } else if (dto.branchId === null) {
      targetBranchId = null;
    } else if (!centralScope && ctx.branchId) {
      targetBranchId = ctx.branchId;
    }

    const vendor = await this.prisma.vendor.create({
      data: {
        tenantId: ctx.tenantId!,
        branchId: targetBranchId,
        type: dto.type,
        name: dto.name.trim(),
        contactPerson: dto.contactPerson?.trim() || null,
        phone: dto.phone?.trim() || null,
        address: dto.address?.trim() || null,
        createdByMembershipId: ctx.staffMembershipId,
      },
      include: {
        branch: { select: { id: true, name: true, displayCode: true } },
      },
    });
    return { data: this.toVendorDto(vendor) };
  }

  async updateVendor(userId: string, vendorId: string, dto: UpdateVendorDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
    });
    this.access.assertNotPurchaserMutation(ctx, 'vendors');
    this.access.assertVendorManageAccess(
      ctx,
      'Only owners, store managers, or managers can update vendors.',
    );
    const existing = await this.prisma.vendor.findFirst({
      where: { id: vendorId, tenantId: ctx.tenantId! },
    });
    if (!existing) throw new NotFoundException('Vendor not found.');

    let targetBranchId: string | null | undefined = undefined;
    if (dto.branchId !== undefined) {
      if (dto.branchId) {
        const branch = await this.prisma.branch.findFirst({
          where: { id: dto.branchId, tenantId: ctx.tenantId! },
        });
        if (!branch) throw new NotFoundException('Branch not found.');
        targetBranchId = branch.id;
      } else {
        targetBranchId = null;
      }
    }

    const vendor = await this.prisma.vendor.update({
      where: { id: vendorId },
      data: {
        ...(dto.type ? { type: dto.type } : {}),
        ...(dto.name ? { name: dto.name.trim() } : {}),
        ...(dto.contactPerson !== undefined
          ? { contactPerson: dto.contactPerson?.trim() || null }
          : {}),
        ...(dto.phone !== undefined
          ? { phone: dto.phone?.trim() || null }
          : {}),
        ...(dto.address !== undefined
          ? { address: dto.address?.trim() || null }
          : {}),
        ...(dto.status ? { status: dto.status } : {}),
        ...(targetBranchId !== undefined ? { branchId: targetBranchId } : {}),
      },
      include: {
        branch: { select: { id: true, name: true, displayCode: true } },
      },
    });
    return { data: this.toVendorDto(vendor) };
  }

  async deleteVendor(userId: string, vendorId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
    });
    this.access.assertNotPurchaserMutation(ctx, 'vendors');
    this.access.assertVendorManageAccess(
      ctx,
      'Only owners, store managers, or managers can delete vendors.',
    );
    const existing = await this.prisma.vendor.findFirst({
      where: { id: vendorId, tenantId: ctx.tenantId! },
    });
    if (!existing) throw new NotFoundException('Vendor not found.');
    const usage = await this.prisma.inventoryLedgerEntry.count({
      where: { vendorId },
    });
    if (usage > 0) {
      throw new BadRequestException(
        'This vendor has purchase history. Deactivate it instead of deleting.',
      );
    }
    await this.prisma.vendor.delete({ where: { id: vendorId } });
    return { data: { id: vendorId } };
  }

  private toVendorDto(v: {
    id: string;
    type: string;
    name: string;
    contactPerson: string | null;
    phone: string | null;
    address: string | null;
    status: string;
    branchId?: string | null;
    branch?: { id: string; name: string; displayCode?: string | null } | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: v.id,
      type: v.type,
      name: v.name,
      contactPerson: v.contactPerson,
      phone: v.phone,
      address: v.address,
      status: v.status,
      branchId: v.branchId ?? null,
      branch: v.branch
        ? {
            id: v.branch.id,
            name: v.branch.name,
            displayCode: v.branch.displayCode ?? null,
          }
        : null,
      createdAt: v.createdAt.toISOString(),
      updatedAt: v.updatedAt.toISOString(),
    };
  }
}
