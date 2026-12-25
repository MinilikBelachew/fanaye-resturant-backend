import { BadRequestException, Injectable } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../../database/prisma.service';
import { MARKET_REPORTER_ROLE_CODE } from '../../identity/identity.constants';
import { MarketPricesAccessService } from '../access/market-prices-access.service';
import {
  CreateMarketReporterDto,
  UpdateMarketReporterStatusDto,
  UpdatePlatformRolePermissionsDto,
} from '../dto/market-prices.dto';
import {
  MARKET_REPORTER_PERMISSIONS_CATALOG,
  SUPER_ADMIN_ROLES,
} from '../shared/market-prices.constants';

@Injectable()
export class MarketPricesReportersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: MarketPricesAccessService,
  ) {}

  async listReporters(userId: string) {
    await this.access.assertSuperAdmin(userId);
    const rows = await this.prisma.platformUserRole.findMany({
      where: { roleCode: MARKET_REPORTER_ROLE_CODE },
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            phone: true,
            email: true,
            accountStatus: true,
            createdAt: true,
          },
        },
      },
      orderBy: { grantedAt: 'desc' },
    });

    return rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      displayName: r.user.displayName,
      phone: r.user.phone,
      email: r.user.email,
      status: r.status,
      accountStatus: r.user.accountStatus,
      grantedAt: r.grantedAt.toISOString(),
    }));
  }

  async createReporter(userId: string, dto: CreateMarketReporterDto) {
    const actor = await this.access.assertSuperAdmin(userId);
    const phone = dto.phone.trim();
    const email = dto.email?.trim() || null;
    const passwordHash = await bcrypt.hash(dto.password.trim(), 10);

    const existingUser = await this.prisma.appUser.findFirst({
      where: {
        OR: [{ phone }, ...(email ? [{ email }] : [])],
      },
      include: { platformRoles: true },
    });

    if (existingUser) {
      const alreadySuper = existingUser.platformRoles.some((r) =>
        SUPER_ADMIN_ROLES.has(r.roleCode),
      );
      if (alreadySuper) {
        throw new BadRequestException(
          'This user is already a Platform Super Admin.',
        );
      }

      const roleRow = await this.prisma.platformUserRole.upsert({
        where: {
          userId_roleCode: {
            userId: existingUser.id,
            roleCode: MARKET_REPORTER_ROLE_CODE,
          },
        },
        update: {
          status: 'ACTIVE',
          grantedByUserId: actor.ctx.userId,
        },
        create: {
          userId: existingUser.id,
          roleCode: MARKET_REPORTER_ROLE_CODE,
          status: 'ACTIVE',
          grantedByUserId: actor.ctx.userId,
        },
      });

      return {
        id: roleRow.id,
        userId: existingUser.id,
        displayName: existingUser.displayName,
        phone: existingUser.phone,
        email: existingUser.email,
        status: roleRow.status,
      };
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const user = await tx.appUser.create({
        data: {
          displayName: dto.displayName.trim(),
          phone,
          email,
          accountStatus: 'ACTIVE',
        },
      });

      await tx.userCredential.create({
        data: {
          userId: user.id,
          passwordHash,
          authProvider: 'email',
        },
      });

      const roleRow = await tx.platformUserRole.create({
        data: {
          userId: user.id,
          roleCode: MARKET_REPORTER_ROLE_CODE,
          status: 'ACTIVE',
          grantedByUserId: actor.ctx.userId,
        },
      });

      return { user, roleRow };
    });

    return {
      id: created.roleRow.id,
      userId: created.user.id,
      displayName: created.user.displayName,
      phone: created.user.phone,
      email: created.user.email,
      status: created.roleRow.status,
    };
  }

  async updateReporterStatus(
    userId: string,
    roleId: string,
    dto: UpdateMarketReporterStatusDto,
  ) {
    await this.access.assertSuperAdmin(userId);
    const updated = await this.prisma.platformUserRole.update({
      where: { id: roleId },
      data: { status: dto.status },
    });
    return { id: updated.id, status: updated.status };
  }

  async getPlatformRolePermissions(userId: string, roleCode: string) {
    await this.access.assertSuperAdmin(userId);
    const rows = await this.prisma.platformRolePermission.findMany({
      where: { roleCode },
    });
    const enabledByCode = new Map(
      rows.map((r) => [r.permissionCode, r.enabled]),
    );

    return {
      roleCode,
      permissions: MARKET_REPORTER_PERMISSIONS_CATALOG.map((item) => ({
        permissionCode: item.code,
        label: item.label,
        description: item.description,
        enabled: enabledByCode.get(item.code) ?? false,
      })),
    };
  }

  async updatePlatformRolePermissions(
    userId: string,
    roleCode: string,
    dto: UpdatePlatformRolePermissionsDto,
  ) {
    await this.access.assertSuperAdmin(userId);
    for (const perm of dto.permissions) {
      await this.prisma.platformRolePermission.upsert({
        where: {
          roleCode_permissionCode: {
            roleCode,
            permissionCode: perm.permissionCode,
          },
        },
        update: { enabled: perm.enabled },
        create: {
          roleCode,
          permissionCode: perm.permissionCode,
          enabled: perm.enabled,
        },
      });
    }
    return this.getPlatformRolePermissions(userId, roleCode);
  }
}
