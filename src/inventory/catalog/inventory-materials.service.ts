import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { OpsEventTypeName } from '../../realtime/ops-events';
import { branchRoom, managerRoom, tenantRoom } from '../../realtime/ops-rooms';
import {
  CreateMaterialDto,
  MaterialListQueryDto,
  UpdateMaterialDto,
  UpsertMaterialBalanceDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryMaterialsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
    private readonly locations: InventoryLocationsService,
    private readonly opsNotify: OpsNotifyService,
  ) {}

  async listMaterials(userId: string, query: MaterialListQueryDto = {}) {
    const ctx = await this.access.requireMaterialAccess(userId, 'read');
    if (!ctx.branchId) {
      throw new BadRequestException('Select a branch to view materials.');
    }
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    const status = (query.status || 'ACTIVE').trim().toUpperCase();

    const where: Prisma.InventoryMaterialWhereInput = {
      tenantId: ctx.tenantId!,
      branchId: ctx.branchId,
      status,
      ...(query.category ? { category: query.category } : {}),
      ...(query.isReusable === 'true'
        ? { isReusable: true }
        : query.isReusable === 'false'
          ? { isReusable: false }
          : {}),
      ...(query.q?.trim()
        ? {
            OR: [
              { name: { contains: query.q.trim(), mode: 'insensitive' } },
              {
                amharicName: { contains: query.q.trim(), mode: 'insensitive' },
              },
              { code: { contains: query.q.trim(), mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, summary, rows] = await this.prisma.$transaction([
      this.prisma.inventoryMaterial.count({ where }),
      this.prisma.inventoryMaterialBalance.aggregate({
        where: {
          tenantId: ctx.tenantId!,
          branchId: ctx.branchId,
          material: where,
        },
        _sum: { onHandQty: true, issuedQty: true, lostQty: true },
      }),
      this.prisma.inventoryMaterial.findMany({
        where,
        orderBy: [
          { category: 'asc' },
          { sortOrder: 'asc' },
          { name: 'asc' },
          { id: 'asc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const balances = rows.length
      ? await this.prisma.inventoryMaterialBalance.findMany({
          where: {
            tenantId: ctx.tenantId!,
            materialId: { in: rows.map((r) => r.id) },
            ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
          },
        })
      : [];

    const totals = new Map<
      string,
      { onHandQty: number; issuedQty: number; lostQty: number }
    >();
    for (const b of balances) {
      const acc = totals.get(b.materialId) ?? {
        onHandQty: 0,
        issuedQty: 0,
        lostQty: 0,
      };
      acc.onHandQty += num(b.onHandQty);
      acc.issuedQty += num(b.issuedQty);
      acc.lostQty += num(b.lostQty);
      totals.set(b.materialId, acc);
    }

    return {
      data: rows.map((r) => this.toMaterialDto(r, totals.get(r.id))),
      summary: {
        totalItems: total,
        totalOnHand: Number(summary._sum.onHandQty ?? 0),
        totalIssued: Number(summary._sum.issuedQty ?? 0),
        totalLost: Number(summary._sum.lostQty ?? 0),
      },
      meta: {
        total,
        page,
        limit,
        hasMore: page * limit < total,
      },
    };
  }

  async createMaterial(userId: string, dto: CreateMaterialDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: true,
      action: 'manage',
    });
    const name = dto.name.trim();
    const code = await this.resolveMaterialCode(
      ctx.tenantId!,
      ctx.branchId!,
      dto.code?.trim() || name,
    );

    const clash = await this.prisma.inventoryMaterial.findFirst({
      where: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        OR: [{ code }, { name: { equals: name, mode: 'insensitive' } }],
      },
    });
    if (clash) {
      throw new ConflictException(
        'A material with this name or code already exists.',
      );
    }

    const created = await this.prisma.inventoryMaterial.create({
      data: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        name,
        amharicName: dto.amharicName?.trim() || null,
        code,
        category: (dto.category || 'OTHER').toUpperCase(),
        unit: dto.unit?.trim() || 'pcs',
        isReusable: dto.isReusable ?? true,
        imageUrl: dto.imageUrl?.trim() || null,
        description: dto.description?.trim() || null,
        sortOrder: dto.sortOrder ?? 0,
        status: 'ACTIVE',
      },
    });

    this.emitInventoryEvent(
      ctx.tenantId!,
      ctx.branchId,
      'inventory.material.created',
      `Material added: ${created.name}`,
      null,
      { materialId: created.id, code: created.code },
    );

    return { data: this.toMaterialDto(created) };
  }

  async updateMaterial(userId: string, id: string, dto: UpdateMaterialDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: true,
      action: 'manage',
    });
    const existing = await this.prisma.inventoryMaterial.findFirst({
      where: { id, tenantId: ctx.tenantId!, branchId: ctx.branchId! },
    });
    if (!existing) throw new NotFoundException('Material not found.');

    const nextName = dto.name?.trim();
    if (nextName && nextName !== existing.name) {
      const clash = await this.prisma.inventoryMaterial.findFirst({
        where: {
          tenantId: ctx.tenantId!,
          branchId: ctx.branchId!,
          name: { equals: nextName, mode: 'insensitive' },
          NOT: { id },
        },
      });
      if (clash) {
        throw new ConflictException(
          'A material with that name already exists.',
        );
      }
    }

    let code: string | undefined;
    if (dto.code?.trim() && dto.code.trim().toUpperCase() !== existing.code) {
      code = await this.resolveMaterialCode(
        ctx.tenantId!,
        ctx.branchId!,
        dto.code.trim(),
        id,
      );
    }

    const updated = await this.prisma.inventoryMaterial.update({
      where: { id },
      data: {
        ...(nextName ? { name: nextName } : {}),
        ...(dto.amharicName !== undefined
          ? { amharicName: dto.amharicName?.trim() || null }
          : {}),
        ...(code ? { code } : {}),
        ...(dto.category ? { category: dto.category.toUpperCase() } : {}),
        ...(dto.unit !== undefined ? { unit: dto.unit.trim() || 'pcs' } : {}),
        ...(dto.isReusable !== undefined ? { isReusable: dto.isReusable } : {}),
        ...(dto.imageUrl !== undefined
          ? { imageUrl: dto.imageUrl?.trim() || null }
          : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.status ? { status: dto.status.toUpperCase() } : {}),
      },
    });

    return { data: this.toMaterialDto(updated) };
  }

  async deleteMaterial(userId: string, id: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: true,
      action: 'manage',
    });
    const existing = await this.prisma.inventoryMaterial.findFirst({
      where: { id, tenantId: ctx.tenantId!, branchId: ctx.branchId! },
    });
    if (!existing) throw new NotFoundException('Material not found.');

    const openIssues = await this.prisma.orderMaterialIssueLine.count({
      where: {
        materialId: id,
        issue: {
          status: { in: ['PENDING', 'ISSUED', 'RETURNED', 'DISPUTED'] },
        },
      },
    });
    if (openIssues > 0) {
      throw new BadRequestException(
        'This material is still out on an open issue. Archive it after all returns are approved.',
      );
    }

    await this.prisma.inventoryMaterial.update({
      where: { id },
      data: { status: 'ARCHIVED' },
    });

    return { success: true };
  }

  /** Set the opening / counted on-hand quantity for a material at a location. */
  async upsertMaterialBalance(userId: string, dto: UpsertMaterialBalanceDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: true,
      action: 'manage',
    });
    const material = await this.prisma.inventoryMaterial.findFirst({
      where: {
        id: dto.materialId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
    });
    if (!material) throw new NotFoundException('Material not found.');

    const locationId = dto.locationId
      ? dto.locationId
      : (await this.locations.ensureDefaultLocation(ctx.tenantId!, ctx.branchId!)).id;

    const balance = await this.prisma.inventoryMaterialBalance.upsert({
      where: {
        locationId_materialId: { locationId, materialId: dto.materialId },
      },
      create: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId,
        locationId,
        materialId: dto.materialId,
        onHandQty: dec(dto.onHandQty ?? 0),
        issuedQty: dec(dto.issuedQty ?? 0),
        lostQty: dec(dto.lostQty ?? 0),
      },
      update: {
        ...(dto.onHandQty !== undefined
          ? { onHandQty: dec(dto.onHandQty) }
          : {}),
        ...(dto.issuedQty !== undefined
          ? { issuedQty: dec(dto.issuedQty) }
          : {}),
        ...(dto.lostQty !== undefined ? { lostQty: dec(dto.lostQty) } : {}),
      },
    });

    return {
      data: {
        id: balance.id,
        materialId: balance.materialId,
        locationId: balance.locationId,
        onHandQty: num(balance.onHandQty),
        issuedQty: num(balance.issuedQty),
        lostQty: num(balance.lostQty),
        updatedAt: balance.updatedAt.toISOString(),
      },
    };
  }

  private emitInventoryEvent(
    tenantId: string,
    branchId: string | null | undefined,
    type: OpsEventTypeName,
    title: string,
    body?: string | null,
    payload?: Record<string, unknown>,
  ) {
    try {
      this.opsNotify.broadcast({
        type,
        tenantId,
        branchId: branchId || '',
        severity: 'INFO',
        title,
        body,
        rooms: [
          tenantRoom(tenantId),
          ...(branchId ? [branchRoom(branchId), managerRoom(branchId)] : []),
        ],
        payload,
      });
    } catch {
      // Real-time broadcast should not block database operations
    }
  }

  private async resolveMaterialCode(
    tenantId: string,
    branchId: string,
    raw: string,
    ignoreId?: string,
  ): Promise<string> {
    const base =
      raw
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 50) || 'MATERIAL';
    let code = base;
    let n = 2;
    // Ensure uniqueness within the tenant + branch.
    for (;;) {
      const found = await this.prisma.inventoryMaterial.findFirst({
        where: {
          tenantId,
          branchId,
          code,
          ...(ignoreId ? { NOT: { id: ignoreId } } : {}),
        },
        select: { id: true },
      });
      if (!found) return code;
      code = `${base}_${n}`.slice(0, 60);
      n += 1;
    }
  }

  private toMaterialDto(
    m: {
      id: string;
      tenantId: string;
      branchId: string;
      name: string;
      amharicName: string | null;
      code: string;
      category: string;
      unit: string;
      isReusable: boolean;
      imageUrl: string | null;
      description: string | null;
      sortOrder: number;
      status: string;
      createdAt: Date;
      updatedAt: Date;
    },
    totals?: { onHandQty: number; issuedQty: number; lostQty: number },
  ) {
    return {
      id: m.id,
      tenantId: m.tenantId,
      branchId: m.branchId,
      name: m.name,
      amharicName: m.amharicName,
      code: m.code,
      category: m.category,
      unit: m.unit,
      isReusable: m.isReusable,
      imageUrl: m.imageUrl,
      description: m.description,
      sortOrder: m.sortOrder,
      status: m.status,
      onHandQty: totals?.onHandQty ?? 0,
      issuedQty: totals?.issuedQty ?? 0,
      lostQty: totals?.lostQty ?? 0,
      createdAt: m.createdAt.toISOString(),
      updatedAt: m.updatedAt.toISOString(),
    };
  }
}
