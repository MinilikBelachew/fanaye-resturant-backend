import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import {
  CreateMainLocationDto,
  UpdateLocationDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryLocationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
  ) {}

  /** Default BRANCH_STORE for a branch; creates one if missing. */
  async ensureDefaultLocation(
    tenantId: string,
    branchId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const existing = await db.inventoryLocation.findFirst({
      where: { tenantId, branchId, isDefault: true, status: 'ACTIVE' },
    });
    if (existing) return existing;

    const branch = await db.branch.findFirst({
      where: { id: branchId, tenantId },
      select: { name: true, displayCode: true },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found for inventory location.');
    }

    const code = `BRANCH_${branch.displayCode}`.slice(0, 40);
    return db.inventoryLocation.upsert({
      where: { tenantId_code: { tenantId, code } },
      update: { status: 'ACTIVE', isDefault: true },
      create: {
        tenantId,
        branchId,
        code,
        name: `${branch.name} store`.slice(0, 120),
        type: 'BRANCH_STORE',
        isDefault: true,
        status: 'ACTIVE',
      },
    });
  }

  async getNetworkStatus(userId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const [main, featureCentralOn, central] = await Promise.all([
      this.access.findMainWarehouse(ctx.tenantId!),
      this.access.isCentralWarehouseFeatureEnabled(ctx.tenantId!),
      this.access.hasCentralInventoryScope(ctx),
    ]);
    const isOwner = ctx.roleCode === 'OWNER_ADMIN';
    let locationCount = 0;
    if (central) {
      locationCount = await this.prisma.inventoryLocation.count({
        where: { tenantId: ctx.tenantId!, status: 'ACTIVE' },
      });
    } else if (ctx.branchId) {
      locationCount = 1;
    }
    return {
      data: {
        hasMainWarehouse: Boolean(main),
        mode: main ? 'NETWORK' : 'SIMPLE',
        mainLocation: central && main ? this.toLocationDto(main) : null,
        activeLocationCount: locationCount,
        scope: central ? ('TENANT' as const) : ('BRANCH' as const),
        canManageLocations: central,
        canEnableMain: isOwner && featureCentralOn && !main,
        canDisableMain: central && Boolean(main),
        canOperateCentral: central,
      },
    };
  }

  async listLocations(userId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'read',
    });
    const [central, crossBranchPurchaser, main] = await Promise.all([
      this.access.hasCentralInventoryScope(ctx),
      this.access.isCrossBranchPurchaser(ctx),
      this.access.findMainWarehouse(ctx.tenantId!),
    ]);

    if (!central && !crossBranchPurchaser) {
      if (!ctx.branchId) {
        return {
          data: [],
          meta: {
            hasMainWarehouse: Boolean(main),
            mode: main ? 'NETWORK' : 'SIMPLE',
            scope: 'BRANCH' as const,
            canManageLocations: false,
            stationInventoryEnabled: false,
          },
        };
      }
      const stationInvOn = await this.isStationInventoryEnabled(
        ctx.branchId,
      );
      const store = await this.ensureDefaultLocation(
        ctx.tenantId!,
        ctx.branchId,
      );
      if (
        (ctx.roleCode === 'MANAGER' || ctx.roleCode === 'FNB_MANAGER') &&
        stationInvOn
      ) {
        await this.ensureStationLocationsForBranch(
          ctx.tenantId!,
          ctx.branchId,
        );
        const branchLocations = await this.prisma.inventoryLocation.findMany({
          where: {
            tenantId: ctx.tenantId!,
            branchId: ctx.branchId,
            type: { in: ['BRANCH_STORE', 'STATION_STORE'] },
            status: 'ACTIVE',
          },
          orderBy: [{ type: 'asc' }, { name: 'asc' }],
          include: {
            branch: { select: { id: true, name: true, displayCode: true } },
            station: { select: { id: true, name: true, code: true } },
          },
        });
        return {
          data: branchLocations.map((r) => this.toLocationDto(r)),
          meta: {
            hasMainWarehouse: Boolean(main),
            mode: main ? 'NETWORK' : 'SIMPLE',
            scope: 'BRANCH' as const,
            canManageLocations: false,
            stationInventoryEnabled: true,
          },
        };
      }

      const row = await this.prisma.inventoryLocation.findFirst({
        where: { id: store.id },
        include: {
          branch: { select: { id: true, name: true, displayCode: true } },
          station: { select: { id: true, name: true, code: true } },
        },
      });
      return {
        data: row ? [this.toLocationDto(row)] : [],
        meta: {
          hasMainWarehouse: Boolean(main),
          mode: main ? 'NETWORK' : 'SIMPLE',
          scope: 'BRANCH' as const,
          canManageLocations: false,
          stationInventoryEnabled: stationInvOn,
        },
      };
    }

    const rows = await this.prisma.inventoryLocation.findMany({
      where: { tenantId: ctx.tenantId!, status: 'ACTIVE' },
      orderBy: [{ type: 'asc' }, { name: 'asc' }],
      include: {
        branch: { select: { id: true, name: true, displayCode: true } },
        station: { select: { id: true, name: true, code: true } },
      },
    });
    const branchStationInvOn = ctx.branchId
      ? await this.isStationInventoryEnabled(ctx.branchId)
      : false;
    return {
      data: rows.map((r) => this.toLocationDto(r)),
      meta: {
        hasMainWarehouse: Boolean(main),
        mode: main ? 'NETWORK' : 'SIMPLE',
        scope: central ? ('TENANT' as const) : ('BRANCH' as const),
        canManageLocations: central,
        stationInventoryEnabled: branchStationInvOn,
      },
    };
  }

  /**
   * Opt into network inventory: create one MAIN_WAREHOUSE for the tenant.
   * Simple restaurants never need this.
   */
  async createMainWarehouse(userId: string, dto: CreateMainLocationDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'manage',
      message: 'Only owners or store managers can enable the main warehouse.',
    });
    if (ctx.roleCode !== 'OWNER_ADMIN') {
      throw new ForbiddenException(
        'Only the restaurant owner can enable the main warehouse.',
      );
    }
    if (!(await this.access.isCentralWarehouseFeatureEnabled(ctx.tenantId!))) {
      throw new ForbiddenException(
        'Central warehouse feature is disabled for this restaurant.',
      );
    }

    const existing = await this.access.findMainWarehouse(ctx.tenantId!);
    if (existing) {
      throw new ConflictException(
        'A main warehouse already exists for this restaurant group.',
      );
    }

    const code = (dto.code?.trim() || 'MAIN').toUpperCase().slice(0, 40);
    const name = (dto.name?.trim() || 'Main warehouse').slice(0, 120);

    const inactiveMain = await this.prisma.inventoryLocation.findFirst({
      where: {
        tenantId: ctx.tenantId!,
        type: 'MAIN_WAREHOUSE',
        status: { not: 'ACTIVE' },
      },
      orderBy: { createdAt: 'asc' },
      include: {
        branch: { select: { id: true, name: true, displayCode: true } },
      },
    });
    if (inactiveMain) {
      const reactivated = await this.prisma.inventoryLocation.update({
        where: { id: inactiveMain.id },
        data: {
          status: 'ACTIVE',
          name: name || inactiveMain.name,
          code: inactiveMain.code || code,
        },
        include: {
          branch: { select: { id: true, name: true, displayCode: true } },
        },
      });
      return {
        data: this.toLocationDto(reactivated),
        meta: { hasMainWarehouse: true, mode: 'NETWORK' as const },
      };
    }

    const clash = await this.prisma.inventoryLocation.findFirst({
      where: { tenantId: ctx.tenantId!, code },
    });
    if (clash) {
      throw new ConflictException(
        `Location code "${code}" is already in use. Pick another code.`,
      );
    }

    const created = await this.prisma.inventoryLocation.create({
      data: {
        tenantId: ctx.tenantId!,
        branchId: null,
        code,
        name,
        type: 'MAIN_WAREHOUSE',
        isDefault: false,
        status: 'ACTIVE',
      },
      include: {
        branch: { select: { id: true, name: true, displayCode: true } },
      },
    });

    return {
      data: this.toLocationDto(created),
      meta: { hasMainWarehouse: true, mode: 'NETWORK' as const },
    };
  }

  /**
   * Turn off network mode: deactivate MAIN_WAREHOUSE so only restaurant stores remain.
   * Requires zero on-hand at main and no in-flight SENT transfers from main.
   */
  async disableMainWarehouse(userId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'manage',
      message: 'Only owners or store managers can turn off the main warehouse.',
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can turn off the main warehouse.',
    );

    const main = await this.access.findMainWarehouse(ctx.tenantId!);
    if (!main) {
      throw new BadRequestException('Main warehouse is already off.');
    }

    const openTransfers = await this.prisma.inventoryTransfer.count({
      where: {
        tenantId: ctx.tenantId!,
        fromLocationId: main.id,
        status: 'SENT',
      },
    });
    if (openTransfers > 0) {
      throw new BadRequestException(
        `Cannot turn off main warehouse while ${openTransfers} transfer(s) are still waiting for restaurant accept/reject.`,
      );
    }

    const balances = await this.prisma.inventoryStockBalance.findMany({
      where: { tenantId: ctx.tenantId!, locationId: main.id },
      select: { onHandQty: true },
    });
    const remaining = balances.reduce((sum, b) => sum + num(b.onHandQty), 0);
    if (remaining > 0) {
      throw new BadRequestException(
        `Main warehouse still has stock (${remaining}). Send or waste it to restaurant stores first, then turn off.`,
      );
    }

    const openAsks = await this.prisma.inventorySupplyRequest.count({
      where: {
        tenantId: ctx.tenantId!,
        toLocationId: main.id,
        status: 'SUBMITTED',
      },
    });
    if (openAsks > 0) {
      throw new BadRequestException(
        `Cannot turn off while ${openAsks} supply request(s) are still pending. Approve or reject them first.`,
      );
    }

    const updated = await this.prisma.inventoryLocation.update({
      where: { id: main.id },
      data: { status: 'INACTIVE' },
      include: {
        branch: { select: { id: true, name: true, displayCode: true } },
      },
    });

    return {
      data: this.toLocationDto(updated),
      meta: { hasMainWarehouse: false, mode: 'SIMPLE' as const },
    };
  }

  /** Owner / store manager: rename a store (name, optional code). */
  async updateLocation(
    userId: string,
    locationId: string,
    dto: UpdateLocationDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'manage',
      message: 'Only owners or store managers can edit stores.',
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can edit stores.',
    );

    const location = await this.prisma.inventoryLocation.findFirst({
      where: {
        id: locationId,
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
      },
    });
    if (!location) {
      throw new NotFoundException('Inventory location not found.');
    }

    const name = dto.name?.trim();
    const code = dto.code?.trim()
      ? dto.code.trim().toUpperCase().slice(0, 40)
      : undefined;
    if (!name && !code) {
      throw new BadRequestException('Provide a name or code to update.');
    }

    if (code && code !== location.code) {
      const clash = await this.prisma.inventoryLocation.findFirst({
        where: {
          tenantId: ctx.tenantId!,
          code,
          NOT: { id: location.id },
        },
      });
      if (clash) {
        throw new ConflictException(
          `Location code "${code}" is already in use.`,
        );
      }
    }

    const updated = await this.prisma.inventoryLocation.update({
      where: { id: location.id },
      data: {
        ...(name ? { name: name.slice(0, 120) } : {}),
        ...(code ? { code } : {}),
      },
      include: {
        branch: { select: { id: true, name: true, displayCode: true } },
      },
    });

    return { data: this.toLocationDto(updated) };
  }

  async resolveLocationForWrite(
    ctx: AuthContextDto,
    locationId: string | undefined,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    if (!(await this.access.hasCentralInventoryScope(ctx))) {
      if (!ctx.branchId) {
        throw new ForbiddenException('No restaurant branch on this account.');
      }
      const stationInvOn = await this.isStationInventoryEnabled(
        ctx.branchId,
        db,
      );
      if (
        (ctx.roleCode === 'MANAGER' || ctx.roleCode === 'FNB_MANAGER') &&
        stationInvOn &&
        locationId
      ) {
        await this.ensureStationLocationsForBranch(
          ctx.tenantId!,
          ctx.branchId,
          db,
        );
        const loc = await db.inventoryLocation.findFirst({
          where: {
            id: locationId,
            tenantId: ctx.tenantId!,
            branchId: ctx.branchId,
            type: { in: ['BRANCH_STORE', 'STATION_STORE'] },
            status: 'ACTIVE',
          },
        });
        if (!loc) {
          throw new ForbiddenException(
            'You can only manage stores in your branch.',
          );
        }
        return loc;
      }

      const branchStore = await this.ensureDefaultLocation(
        ctx.tenantId!,
        ctx.branchId,
        db,
      );
      if (locationId && locationId !== branchStore.id) {
        throw new ForbiddenException(
          'You can only stock your restaurant store.',
        );
      }
      return branchStore;
    }

    if (locationId) {
      const location = await db.inventoryLocation.findFirst({
        where: {
          id: locationId,
          tenantId: ctx.tenantId!,
          status: 'ACTIVE',
        },
      });
      if (!location) {
        throw new NotFoundException('Inventory location not found.');
      }
      return location;
    }

    if (!ctx.branchId) {
      const fallbackLocation = await db.inventoryLocation.findFirst({
        where: {
          tenantId: ctx.tenantId!,
          status: 'ACTIVE',
        },
        orderBy: [{ type: 'asc' }, { createdAt: 'asc' }],
      });
      if (fallbackLocation) {
        return fallbackLocation;
      }
      throw new BadRequestException(
        'No branch on this account. Pass locationId or assign a branch.',
      );
    }
    return this.ensureDefaultLocation(ctx.tenantId!, ctx.branchId, db);
  }

  /** Force branch managers onto their restaurant store (or station shelves for F&B). */
  async resolveScopedLocationId(
    ctx: AuthContextDto,
    requestedLocationId?: string | null,
  ): Promise<string | null> {
    if (
      (await this.access.hasCentralInventoryScope(ctx)) ||
      (await this.access.isCrossBranchPurchaser(ctx))
    ) {
      return requestedLocationId || null;
    }
    if (!ctx.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    const stationInvOn = await this.isStationInventoryEnabled(ctx.branchId);
    if (
      (ctx.roleCode === 'MANAGER' || ctx.roleCode === 'FNB_MANAGER') &&
      stationInvOn &&
      requestedLocationId
    ) {
      await this.ensureStationLocationsForBranch(ctx.tenantId!, ctx.branchId);
      const loc = await this.prisma.inventoryLocation.findFirst({
        where: {
          id: requestedLocationId,
          tenantId: ctx.tenantId!,
          branchId: ctx.branchId,
          type: { in: ['BRANCH_STORE', 'STATION_STORE'] },
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (!loc) {
        throw new ForbiddenException(
          'You can only view inventory for your restaurant branch.',
        );
      }
      return loc.id;
    }
    const store = await this.ensureDefaultLocation(ctx.tenantId!, ctx.branchId);
    if (requestedLocationId && requestedLocationId !== store.id) {
      throw new ForbiddenException(
        'You can only view inventory for your restaurant store.',
      );
    }
    return store.id;
  }

  async resolveLocationForPurchase(
    ctx: AuthContextDto,
    locationId: string | undefined,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const canPickAny =
      (await this.access.hasCentralInventoryScope(ctx)) ||
      (await this.access.isCrossBranchPurchaser(ctx));
    if (!canPickAny) {
      if (!ctx.branchId) {
        throw new ForbiddenException('No restaurant branch on this account.');
      }
      const branchStore = await this.ensureDefaultLocation(
        ctx.tenantId!,
        ctx.branchId,
        db,
      );
      if (locationId && locationId !== branchStore.id) {
        throw new ForbiddenException(
          'You can only submit purchases for your restaurant store.',
        );
      }
      return branchStore;
    }

    if (locationId) {
      const location = await db.inventoryLocation.findFirst({
        where: {
          id: locationId,
          tenantId: ctx.tenantId!,
          status: 'ACTIVE',
        },
      });
      if (!location) {
        throw new NotFoundException('Inventory location not found.');
      }
      return location;
    }

    const main = await db.inventoryLocation.findFirst({
      where: {
        tenantId: ctx.tenantId!,
        type: 'MAIN_WAREHOUSE',
        status: 'ACTIVE',
      },
    });
    if (main) return main;

    if (ctx.branchId) {
      return this.ensureDefaultLocation(ctx.tenantId!, ctx.branchId, db);
    }
    const fallback = await db.inventoryLocation.findFirst({
      where: { tenantId: ctx.tenantId!, status: 'ACTIVE' },
      orderBy: [{ type: 'asc' }, { createdAt: 'asc' }],
    });
    if (!fallback) {
      throw new BadRequestException('No active inventory store found.');
    }
    return fallback;
  }

  async isStationInventoryEnabled(
    branchId: string | null | undefined,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<boolean> {
    if (!branchId) return false;
    const settings = await db.branchSettings.findUnique({
      where: { branchId },
      select: { stationInventoryEnabled: true },
    });
    return settings?.stationInventoryEnabled ?? false;
  }

  async findStationStoreForStation(
    tenantId: string,
    branchId: string,
    stationId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const existing = await db.inventoryLocation.findFirst({
      where: {
        tenantId,
        branchId,
        stationId,
        type: 'STATION_STORE',
        status: 'ACTIVE',
      },
    });
    if (existing) return existing;

    const station = await db.preparationStation.findFirst({
      where: { id: stationId, tenantId, branchId, status: 'ACTIVE' },
      select: { id: true, name: true },
    });
    if (!station) return null;

    const code = `ST_${station.id.replace(/-/g, '').slice(0, 14)}_${branchId.replace(/-/g, '').slice(0, 8)}`
      .toUpperCase()
      .slice(0, 40);
    return db.inventoryLocation.upsert({
      where: { tenantId_code: { tenantId, code } },
      update: { status: 'ACTIVE', stationId: station.id },
      create: {
        tenantId,
        branchId,
        stationId: station.id,
        code,
        name: `${station.name} store`.slice(0, 120),
        type: 'STATION_STORE',
        isDefault: false,
        status: 'ACTIVE',
      },
    });
  }

  async ensureStationLocationsForBranch(
    tenantId: string,
    branchId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    await this.ensureDefaultLocation(tenantId, branchId, db);
    const stations = await db.preparationStation.findMany({
      where: { tenantId, branchId, status: 'ACTIVE' },
      select: { id: true, name: true },
    });
    for (const st of stations) {
      await this.findStationStoreForStation(tenantId, branchId, st.id, db);
    }
  }

  toLocationDto(row: {
    id: string;
    code: string;
    name: string;
    type: string;
    isDefault?: boolean;
    status?: string;
    branchId: string | null;
    stationId?: string | null;
    createdAt?: Date;
    updatedAt?: Date;
    branch?: {
      id: string;
      name: string;
      displayCode?: string | null;
    } | null;
    station?: {
      id: string;
      name: string;
      code?: string | null;
    } | null;
  }) {
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      type: row.type,
      isDefault: row.isDefault ?? false,
      status: row.status ?? 'ACTIVE',
      branchId: row.branchId,
      stationId: row.stationId ?? null,
      station: row.station
        ? {
            id: row.station.id,
            name: row.station.name,
            code: row.station.code ?? null,
          }
        : null,
      branch: row.branch
        ? {
            id: row.branch.id,
            name: row.branch.name,
            displayCode: row.branch.displayCode ?? '',
          }
        : null,
      createdAt: (row.createdAt ?? new Date(0)).toISOString(),
      updatedAt: (row.updatedAt ?? new Date(0)).toISOString(),
    };
  }
}
