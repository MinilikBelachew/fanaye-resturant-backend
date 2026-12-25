import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../../casl/casl.service';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';

@Injectable()
export class MenuAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async requireModifierGroupIds(
    tx: Prisma.TransactionClient,
    context: AuthContextDto,
    menuId: string,
    groupIds: string[],
  ) {
    if (groupIds.length === 0) return;
    const uniqueIds = [...new Set(groupIds)];
    const found = await tx.modifierGroup.findMany({
      where: {
        id: { in: uniqueIds },
        tenantId: context.tenantId!,
        menuId,
        status: 'ACTIVE',
      },
      select: { id: true },
    });
    if (found.length !== uniqueIds.length) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { modifierGroupIds: 'invalid' },
      });
    }
  }

  async requireStation(context: AuthContextDto, stationId: string) {
    const station = await this.prisma.preparationStation.findFirst({
      where: {
        id: stationId,
        branchId: context.branchId!,
        status: 'ACTIVE',
      },
    });
    if (!station) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { preparationStationId: 'invalid' },
      });
    }
    return station;
  }

  async resolveMenu(context: AuthContextDto, menuId?: string) {
    if (menuId) {
      const menu = await this.prisma.menu.findFirst({
        where: {
          id: menuId,
          tenantId: context.tenantId!,
          status: 'ACTIVE',
          branchId: context.branchId!,
        },
      });
      if (!menu) throw new NotFoundException('Menu not found.');
      return menu;
    }
    let menu = await this.prisma.menu.findFirst({
      where: {
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchId: context.branchId!,
      },
      orderBy: [{ items: { _count: 'desc' } }, { createdAt: 'asc' }],
    });
    if (!menu) {
      menu = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1));`,
          `menu:${context.tenantId!}`,
        );
        const existing = await tx.menu.findFirst({
          where: {
            tenantId: context.tenantId!,
            status: 'ACTIVE',
            branchId: context.branchId!,
          },
          orderBy: [{ items: { _count: 'desc' } }, { createdAt: 'asc' }],
        });
        if (existing) return existing;

        return tx.menu.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            name: 'Main Menu',
            status: 'ACTIVE',
            periods: {
              create: [
                {
                  tenantId: context.tenantId!,
                  name: 'All day',
                  startLocalTime: new Date('1970-01-01T07:00:00.000Z'),
                  endLocalTime: new Date('1970-01-01T23:00:00.000Z'),
                  daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
                  status: 'ACTIVE',
                  sortOrder: 0,
                },
              ],
            },
            categories: {
              create: [
                {
                  tenantId: context.tenantId!,
                  name: 'Kitchen',
                  sortOrder: 0,
                  status: 'ACTIVE',
                },
                {
                  tenantId: context.tenantId!,
                  name: 'Barista',
                  sortOrder: 1,
                  status: 'ACTIVE',
                },
                {
                  tenantId: context.tenantId!,
                  name: 'Cakes',
                  sortOrder: 2,
                  status: 'ACTIVE',
                },
                {
                  tenantId: context.tenantId!,
                  name: 'Soft Drinks',
                  sortOrder: 3,
                  status: 'ACTIVE',
                },
              ],
            },
          },
        });
      });
    }
    return menu;
  }

  async findItem(context: AuthContextDto, menuItemId: string) {
    const item = await this.prisma.menuItem.findFirst({
      where: {
        id: menuItemId,
        tenantId: context.tenantId!,
      },
      include: this.itemInclude(),
    });
    if (!item) throw new NotFoundException('Menu item not found.');
    return item;
  }

  itemInclude() {
    return {
      category: true,
      station: true,
      imageFile: true,
      recipeLines: {
        include: { ingredient: true },
        orderBy: { sortOrder: 'asc' as const },
      },
      modifiers: {
        include: {
          group: {
            include: {
              options: {
                where: { status: 'ACTIVE' },
                orderBy: { sortOrder: 'asc' as const },
              },
            },
          },
        },
      },
    };
  }

  async requireFile(fileId: string) {
    const file = await this.prisma.file.findUnique({ where: { id: fileId } });
    if (!file) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { imageFileId: 'invalid' },
      });
    }
    return file;
  }

  async requireAdmin(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Menu',
      'Menu admin is for managers.',
    );
    return context;
  }
}
