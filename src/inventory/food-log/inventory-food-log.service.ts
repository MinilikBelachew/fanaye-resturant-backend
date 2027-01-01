import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { InventoryAccessService } from '../access/inventory-access.service';
import { CreateFoodLogDto, InventoryListQueryDto } from '../dto/inventory.dto';
import { InventoryRecipesService } from '../recipes/inventory-recipes.service';

@Injectable()
export class InventoryFoodLogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
    private readonly recipes: InventoryRecipesService,
  ) {}

  async listMenu(userId: string) {
    const ctx = await this.access.requireFoodLogAccess(userId);
    const menu = await this.currentMenu(ctx.tenantId!, ctx.branchId!);
    const items = await this.prisma.menuItem.findMany({
      where: {
        tenantId: ctx.tenantId!,
        menuId: menu.id,
        status: 'ACTIVE',
        requiresPreparation: true,
        station: { status: 'ACTIVE', branchId: ctx.branchId! },
      },
      select: {
        id: true,
        name: true,
        menuCategoryId: true,
        category: { select: { id: true, name: true } },
        recipeLines: { select: { id: true }, take: 1 },
        imageKey: true,
        imageFile: { select: { path: true } },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    const names = [...new Set(items.map((item) => item.name))];
    const matchingIngredients =
      names.length === 0
        ? []
        : await this.prisma.inventoryIngredient.findMany({
            where: {
              tenantId: ctx.tenantId!,
              status: 'ACTIVE',
              name: { in: names, mode: 'insensitive' },
            },
            select: { name: true },
          });
    const ingredientNames = new Set(
      matchingIngredients.map((row) => row.name.toLowerCase()),
    );

    const categories = menu.categories.map((category) => ({
      id: category.id,
      name: category.name,
      count: items.filter((item) => item.menuCategoryId === category.id).length,
    }));

    return {
      data: {
        menuId: menu.id,
        categories,
        items: items.map((item) => ({
          id: item.id,
          name: item.name,
          categoryId: item.menuCategoryId,
          categoryName: item.category?.name ?? null,
          canDeplete:
            item.recipeLines.length > 0 ||
            ingredientNames.has(item.name.toLowerCase()),
          imageKey: item.imageKey,
          imageUrl: item.imageFile?.path
            ? item.imageFile.path.replace(/\\/g, '/')
            : null,
        })),
      },
    };
  }

  async listWorkers(userId: string) {
    const ctx = await this.access.requireFoodLogAccess(userId);
    const rows = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: { branchId: ctx.branchId!, status: 'ACTIVE' },
        },
      },
      select: {
        id: true,
        employeeDisplayName: true,
        jobTitle: true,
      },
      orderBy: { employeeDisplayName: 'asc' },
    });
    return {
      data: rows.map((row) => ({
        id: row.id,
        name: row.employeeDisplayName,
        jobTitle: row.jobTitle,
      })),
    };
  }

  async listLogs(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireFoodLogAccess(userId);
    const limit = Math.min(Math.max(query.limit ?? 40, 1), 100);
    const rows = await this.prisma.inventoryFoodLog.findMany({
      where: {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        ...(query.q?.trim()
          ? {
              OR: [
                {
                  menuItemName: {
                    contains: query.q.trim(),
                    mode: 'insensitive',
                  },
                },
                {
                  worker: {
                    employeeDisplayName: {
                      contains: query.q.trim(),
                      mode: 'insensitive',
                    },
                  },
                },
              ],
            }
          : {}),
      },
      include: {
        worker: { select: { employeeDisplayName: true } },
        loggedBy: { select: { employeeDisplayName: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return {
      data: rows.map((row) => this.toDto(row)),
    };
  }

  async create(userId: string, dto: CreateFoodLogDto) {
    const ctx = await this.access.requireFoodLogAccess(userId);
    const menu = await this.currentMenu(ctx.tenantId!, ctx.branchId!);
    const menuItem = await this.prisma.menuItem.findFirst({
      where: {
        id: dto.menuItemId,
        tenantId: ctx.tenantId!,
        menuId: menu.id,
        status: 'ACTIVE',
        requiresPreparation: true,
        station: { status: 'ACTIVE', branchId: ctx.branchId! },
      },
      select: {
        id: true,
        name: true,
        preparationStationId: true,
      },
    });
    if (!menuItem) {
      throw new NotFoundException(
        'That food is not on the current branch menu.',
      );
    }

    const worker = dto.workerMembershipId
      ? await this.prisma.tenantStaffMembership.findFirst({
          where: {
            id: dto.workerMembershipId,
            tenantId: ctx.tenantId!,
            status: 'ACTIVE',
            branchAssignments: {
              some: { branchId: ctx.branchId!, status: 'ACTIVE' },
            },
          },
          select: { id: true, employeeDisplayName: true },
        })
      : null;
    if (dto.workerMembershipId && !worker) {
      throw new UnprocessableEntityException(
        'Pick a worker assigned to this branch.',
      );
    }

    const reason = dto.reason ?? 'STAFF_MEAL';
    const noteParts = [
      `Food log: ${dto.quantity} × ${menuItem.name}`,
      worker?.employeeDisplayName,
      reason === 'MISSING' ? 'missing' : 'staff meal',
    ].filter(Boolean);
    if (dto.note?.trim()) noteParts.push(dto.note.trim());
    const ledgerNote = noteParts.join(' · ').slice(0, 255);

    const created = await this.prisma.$transaction(async (tx) => {
      const depleted = await this.recipes.depleteForFoodLog(tx, {
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
        menuItemId: menuItem.id,
        menuItemName: menuItem.name,
        quantity: dto.quantity,
        preparationStationId: menuItem.preparationStationId,
        membershipId: ctx.staffMembershipId ?? null,
        note: ledgerNote,
      });
      const log = await tx.inventoryFoodLog.create({
        data: {
          tenantId: ctx.tenantId!,
          branchId: ctx.branchId!,
          menuItemId: menuItem.id,
          menuItemName: menuItem.name,
          quantity: dto.quantity,
          reason,
          note: dto.note?.trim() || null,
          workerMembershipId: worker?.id ?? null,
          loggedByMembershipId: ctx.staffMembershipId ?? null,
        },
        include: {
          worker: { select: { employeeDisplayName: true } },
          loggedBy: { select: { employeeDisplayName: true } },
        },
      });
      return { log, depleted };
    });

    return {
      data: {
        ...this.toDto(created.log),
        depleted: created.depleted,
      },
    };
  }

  private async currentMenu(tenantId: string, branchId: string) {
    const menu = await this.prisma.menu.findFirst({
      where: { tenantId, branchId, status: 'ACTIVE' },
      include: {
        categories: {
          where: { status: 'ACTIVE' },
          orderBy: { sortOrder: 'asc' },
        },
      },
      orderBy: [{ items: { _count: 'desc' } }, { createdAt: 'asc' }],
    });
    if (!menu) {
      throw new NotFoundException('No current menu for this branch.');
    }
    return menu;
  }

  private toDto(row: {
    id: string;
    menuItemId: string | null;
    menuItemName: string;
    quantity: number;
    reason: string;
    note: string | null;
    createdAt: Date;
    worker: { employeeDisplayName: string } | null;
    loggedBy: { employeeDisplayName: string } | null;
  }) {
    return {
      id: row.id,
      menuItemId: row.menuItemId,
      menuItemName: row.menuItemName,
      quantity: row.quantity,
      reason: row.reason,
      note: row.note,
      workerName: row.worker?.employeeDisplayName ?? null,
      loggedByName: row.loggedBy?.employeeDisplayName ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
