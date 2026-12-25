import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateCategoryDto,
  UpdateCategoryDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';

@Injectable()
export class InventoryCategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
  ) {}

  async listCategories(userId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const rows = await this.prisma.inventoryCategory.findMany({
      where: {
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
        OR: [
          { branchId: null },
          ...(ctx.branchId ? [{ branchId: ctx.branchId }] : []),
        ],
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        _count: {
          select: {
            items: {
              where: { status: 'ACTIVE' },
            },
          },
        },
      },
    });

    return {
      data: rows.map((r) => ({
        id: r.id,
        tenantId: r.tenantId,
        branchId: r.branchId,
        name: r.name,
        amharicName: r.amharicName ?? null,
        code: r.code,
        description: r.description ?? null,
        sortOrder: r.sortOrder,
        status: r.status,
        itemCount: r._count.items,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  }

  async createCategory(userId: string, dto: CreateCategoryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'catalog',
    });
    const name = dto.name.trim();
    const code =
      dto.code?.trim().toUpperCase().replace(/\s+/g, '_') ||
      name
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '_')
        .slice(0, 50);

    const existing = await this.prisma.inventoryCategory.findFirst({
      where: {
        tenantId: ctx.tenantId!,
        OR: [{ code }, { name: { equals: name, mode: 'insensitive' } }],
      },
    });
    if (existing) {
      throw new ConflictException(
        'A category with this name or code already exists.',
      );
    }

    const created = await this.prisma.inventoryCategory.create({
      data: {
        tenantId: ctx.tenantId!,
        branchId: dto.branchId ?? null,
        name,
        amharicName: dto.amharicName?.trim() || null,
        code,
        description: dto.description?.trim() || null,
        sortOrder: dto.sortOrder ?? 0,
        status: 'ACTIVE',
      },
      include: {
        _count: { select: { items: true } },
      },
    });

    return {
      data: {
        id: created.id,
        tenantId: created.tenantId,
        branchId: created.branchId,
        name: created.name,
        amharicName: created.amharicName,
        code: created.code,
        description: created.description,
        sortOrder: created.sortOrder,
        status: created.status,
        itemCount: 0,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      },
    };
  }

  async updateCategory(userId: string, id: string, dto: UpdateCategoryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'catalog',
    });
    this.access.assertNotPurchaserMutation(ctx, 'categories');
    const category = await this.prisma.inventoryCategory.findFirst({
      where: { id, tenantId: ctx.tenantId! },
    });
    if (!category) {
      throw new NotFoundException('Inventory category not found.');
    }

    if (dto.name?.trim() && dto.name.trim() !== category.name) {
      const clash = await this.prisma.inventoryCategory.findFirst({
        where: {
          tenantId: ctx.tenantId!,
          name: { equals: dto.name.trim(), mode: 'insensitive' },
          NOT: { id },
        },
      });
      if (clash) {
        throw new ConflictException(
          'A category with that name already exists.',
        );
      }
    }

    const updated = await this.prisma.inventoryCategory.update({
      where: { id },
      data: {
        ...(dto.name?.trim() ? { name: dto.name.trim() } : {}),
        ...(dto.amharicName !== undefined
          ? { amharicName: dto.amharicName?.trim() || null }
          : {}),
        ...(dto.code?.trim()
          ? { code: dto.code.trim().toUpperCase().replace(/\s+/g, '_') }
          : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.status?.trim() ? { status: dto.status.trim() } : {}),
        ...(dto.branchId !== undefined
          ? { branchId: dto.branchId || null }
          : {}),
      },
      include: {
        _count: { select: { items: true } },
      },
    });

    return {
      data: {
        id: updated.id,
        tenantId: updated.tenantId,
        branchId: updated.branchId,
        name: updated.name,
        amharicName: updated.amharicName,
        code: updated.code,
        description: updated.description,
        sortOrder: updated.sortOrder,
        status: updated.status,
        itemCount: updated._count.items,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      },
    };
  }

  async deleteCategory(userId: string, id: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'catalog',
    });
    this.access.assertNotPurchaserMutation(ctx, 'categories');
    const category = await this.prisma.inventoryCategory.findFirst({
      where: { id, tenantId: ctx.tenantId! },
    });
    if (!category) {
      throw new NotFoundException('Inventory category not found.');
    }

    await this.prisma.inventoryIngredient.updateMany({
      where: { tenantId: ctx.tenantId!, categoryId: id },
      data: { categoryId: null },
    });

    await this.prisma.inventoryCategory.update({
      where: { id },
      data: { status: 'INACTIVE' },
    });

    return { success: true };
  }
}
