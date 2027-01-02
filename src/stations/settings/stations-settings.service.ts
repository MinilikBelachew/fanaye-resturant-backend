import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  loadRoleAccessGrants,
  setRoleAccessGrant,
  type RoleAccessGrantKey,
  type RoleAccessGrants,
} from '../../common/role-access-grants';
import { StationsAccessService } from '../access/stations-access.service';

@Injectable()
export class StationsSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StationsAccessService,
  ) {}

  async getKitchenSoundEnabled(
    tenantId: string,
    branchId: string,
  ): Promise<boolean> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: { tenantId, entitlementKey: 'KITCHEN_SOUND_BY_BRANCH' },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, boolean> | null) ?? {};
    return Boolean(map[branchId]);
  }

  async getKitchenSoundPreset(
    tenantId: string,
    branchId: string,
  ): Promise<string> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: { tenantId, entitlementKey: 'KITCHEN_SOUND_PRESET_BY_BRANCH' },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, string> | null) ?? {};
    return map[branchId] || 'chime';
  }

  async getKitchenVoiceAnnounceEnabled(
    tenantId: string,
    branchId: string,
  ): Promise<boolean> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: { tenantId, entitlementKey: 'KITCHEN_VOICE_ANNOUNCE_BY_BRANCH' },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, boolean> | null) ?? {};
    return Boolean(map[branchId]);
  }

  async getCashierMayDecideBillCancellations(
    tenantId: string,
    branchId: string,
  ): Promise<boolean> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId,
        entitlementKey: 'CASHIER_DECIDE_BILL_CANCELLATIONS_BY_BRANCH',
      },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, boolean> | null) ?? {};
    return Boolean(map[branchId]);
  }

  async getWaiterDetailHistoryEnabled(
    tenantId: string,
    branchId: string,
  ): Promise<boolean> {
    const row = await this.prisma.tenantEntitlement.findFirst({
      where: { tenantId, entitlementKey: 'WAITER_DETAIL_HISTORY_BY_BRANCH' },
      orderBy: { createdAt: 'desc' },
    });
    const map = (row?.valueJson as Record<string, boolean> | null) ?? {};
    if (!(branchId in map)) return true;
    return Boolean(map[branchId]);
  }

  async getChefSettings(userId: string, branchId?: string) {
    const context = await this.access.requireBranch(userId);
    const targetBranchId = branchId || context.branchId!;
    const [
      settings,
      kitchenOrderSoundEnabled,
      kitchenOrderSoundPreset,
      kitchenOrderVoiceAnnounceEnabled,
      waiterDetailHistoryEnabled,
      roleAccess,
    ] = await Promise.all([
      this.prisma.branchSettings.findUnique({
        where: { branchId: targetBranchId },
        select: {
          chefAssignmentEnabled: true,
          stationInventoryEnabled: true,
          blockOrdersOnZeroStock: true,
          allowMultipleSessionsPerTable: true,
          waiterCanGenerateBill: true,
          dispatcherCanGenerateBill: true,
          customerCreditEnabled: true,
          waiterFloorMode: true,
          businessDayCutoffHour: true,
        },
      }),
      this.getKitchenSoundEnabled(context.tenantId!, targetBranchId),
      this.getKitchenSoundPreset(context.tenantId!, targetBranchId),
      this.getKitchenVoiceAnnounceEnabled(context.tenantId!, targetBranchId),
      this.getWaiterDetailHistoryEnabled(context.tenantId!, targetBranchId),
      loadRoleAccessGrants(this.prisma, context.tenantId!, targetBranchId),
    ]);
    return {
      branchId: targetBranchId,
      chefAssignmentEnabled: settings?.chefAssignmentEnabled ?? false,
      stationInventoryEnabled: settings?.stationInventoryEnabled ?? false,
      blockOrdersOnZeroStock: settings?.blockOrdersOnZeroStock ?? false,
      allowMultipleSessionsPerTable:
        settings?.allowMultipleSessionsPerTable ?? false,
      waiterCanGenerateBill: settings?.waiterCanGenerateBill ?? false,
      dispatcherCanGenerateBill: settings?.dispatcherCanGenerateBill ?? false,
      customerCreditEnabled: settings?.customerCreditEnabled ?? false,
      waiterFloorMode:
        settings?.waiterFloorMode === 'ROSTER' ? 'ROSTER' : 'SHIFT',
      businessDayCutoffHour: Math.max(
        0,
        Math.min(23, settings?.businessDayCutoffHour ?? 0),
      ),
      kitchenOrderSoundEnabled,
      kitchenOrderSoundPreset,
      kitchenOrderVoiceAnnounceEnabled,
      waiterDetailHistoryEnabled,
      ...roleAccess,
    };
  }

  async updateChefSettings(
    userId: string,
    dto: {
      branchId?: string;
      chefAssignmentEnabled?: boolean;
      stationInventoryEnabled?: boolean;
      blockOrdersOnZeroStock?: boolean;
      allowMultipleSessionsPerTable?: boolean;
      kitchenOrderSoundEnabled?: boolean;
      kitchenOrderSoundPreset?: string;
      kitchenOrderVoiceAnnounceEnabled?: boolean;
      waiterDetailHistoryEnabled?: boolean;
      waiterCanGenerateBill?: boolean;
      dispatcherCanGenerateBill?: boolean;
      customerCreditEnabled?: boolean;
      waiterFloorMode?: 'SHIFT' | 'ROSTER';
      businessDayCutoffHour?: number;
    } & Partial<RoleAccessGrants>,
  ) {
    const context = await this.access.requireBranch(userId);
    if (context.roleCode !== 'OWNER_ADMIN' && context.roleCode !== 'MANAGER') {
      throw new ForbiddenException('Manager or Owner access required.');
    }
    const targetBranchId = dto.branchId || context.branchId!;
    if (dto.branchId && dto.branchId !== context.branchId) {
      const targetBranch = await this.prisma.branch.findFirst({
        where: { id: dto.branchId, tenantId: context.tenantId! },
        select: { id: true },
      });
      if (!targetBranch) {
        throw new ForbiddenException('Branch does not belong to your restaurant.');
      }
    }

    const existingSettings = await this.prisma.branchSettings.findUnique({
      where: { branchId: targetBranchId },
      select: {
        chefAssignmentEnabled: true,
        stationInventoryEnabled: true,
        blockOrdersOnZeroStock: true,
        allowMultipleSessionsPerTable: true,
        waiterCanGenerateBill: true,
        dispatcherCanGenerateBill: true,
        customerCreditEnabled: true,
        waiterFloorMode: true,
        businessDayCutoffHour: true,
      },
    });
    let chefAssignmentEnabled =
      existingSettings?.chefAssignmentEnabled ?? false;
    let stationInventoryEnabled =
      existingSettings?.stationInventoryEnabled ?? false;
    let blockOrdersOnZeroStock =
      existingSettings?.blockOrdersOnZeroStock ?? false;
    let allowMultipleSessionsPerTable =
      existingSettings?.allowMultipleSessionsPerTable ?? false;
    let waiterCanGenerateBill =
      existingSettings?.waiterCanGenerateBill ?? false;
    let dispatcherCanGenerateBill =
      existingSettings?.dispatcherCanGenerateBill ?? false;
    let customerCreditEnabled =
      existingSettings?.customerCreditEnabled ?? false;
    let waiterFloorMode: 'SHIFT' | 'ROSTER' =
      existingSettings?.waiterFloorMode === 'ROSTER' ? 'ROSTER' : 'SHIFT';
    let businessDayCutoffHour = Math.max(
      0,
      Math.min(23, existingSettings?.businessDayCutoffHour ?? 0),
    );

    const nextFloorMode =
      dto.waiterFloorMode === 'ROSTER' || dto.waiterFloorMode === 'SHIFT'
        ? dto.waiterFloorMode
        : undefined;
    const nextCutoffHour =
      dto.businessDayCutoffHour !== undefined
        ? Math.max(0, Math.min(23, Math.floor(dto.businessDayCutoffHour)))
        : undefined;

    if (
      dto.chefAssignmentEnabled !== undefined ||
      dto.stationInventoryEnabled !== undefined ||
      dto.blockOrdersOnZeroStock !== undefined ||
      dto.allowMultipleSessionsPerTable !== undefined ||
      dto.waiterCanGenerateBill !== undefined ||
      dto.dispatcherCanGenerateBill !== undefined ||
      dto.customerCreditEnabled !== undefined ||
      nextFloorMode !== undefined ||
      nextCutoffHour !== undefined
    ) {
      const updated = await this.prisma.branchSettings.upsert({
        where: { branchId: targetBranchId },
        create: {
          branchId: targetBranchId,
          tenantId: context.tenantId!,
          chefAssignmentEnabled:
            dto.chefAssignmentEnabled !== undefined
              ? Boolean(dto.chefAssignmentEnabled)
              : chefAssignmentEnabled,
          stationInventoryEnabled:
            dto.stationInventoryEnabled !== undefined
              ? Boolean(dto.stationInventoryEnabled)
              : stationInventoryEnabled,
          blockOrdersOnZeroStock:
            dto.blockOrdersOnZeroStock !== undefined
              ? Boolean(dto.blockOrdersOnZeroStock)
              : blockOrdersOnZeroStock,
          allowMultipleSessionsPerTable:
            dto.allowMultipleSessionsPerTable !== undefined
              ? Boolean(dto.allowMultipleSessionsPerTable)
              : allowMultipleSessionsPerTable,
          waiterCanGenerateBill:
            dto.waiterCanGenerateBill !== undefined
              ? Boolean(dto.waiterCanGenerateBill)
              : waiterCanGenerateBill,
          dispatcherCanGenerateBill:
            dto.dispatcherCanGenerateBill !== undefined
              ? Boolean(dto.dispatcherCanGenerateBill)
              : dispatcherCanGenerateBill,
          customerCreditEnabled:
            dto.customerCreditEnabled !== undefined
              ? Boolean(dto.customerCreditEnabled)
              : customerCreditEnabled,
          waiterFloorMode: nextFloorMode ?? waiterFloorMode,
          businessDayCutoffHour: nextCutoffHour ?? businessDayCutoffHour,
        },
        update: {
          ...(dto.chefAssignmentEnabled !== undefined
            ? { chefAssignmentEnabled: Boolean(dto.chefAssignmentEnabled) }
            : {}),
          ...(dto.stationInventoryEnabled !== undefined
            ? {
                stationInventoryEnabled: Boolean(dto.stationInventoryEnabled),
              }
            : {}),
          ...(dto.blockOrdersOnZeroStock !== undefined
            ? {
                blockOrdersOnZeroStock: Boolean(dto.blockOrdersOnZeroStock),
              }
            : {}),
          ...(dto.allowMultipleSessionsPerTable !== undefined
            ? {
                allowMultipleSessionsPerTable: Boolean(
                  dto.allowMultipleSessionsPerTable,
                ),
              }
            : {}),
          ...(dto.waiterCanGenerateBill !== undefined
            ? {
                waiterCanGenerateBill: Boolean(dto.waiterCanGenerateBill),
              }
            : {}),
          ...(dto.dispatcherCanGenerateBill !== undefined
            ? {
                dispatcherCanGenerateBill: Boolean(
                  dto.dispatcherCanGenerateBill,
                ),
              }
            : {}),
          ...(dto.customerCreditEnabled !== undefined
            ? {
                customerCreditEnabled: Boolean(dto.customerCreditEnabled),
              }
            : {}),
          ...(nextFloorMode !== undefined
            ? { waiterFloorMode: nextFloorMode }
            : {}),
          ...(nextCutoffHour !== undefined
            ? { businessDayCutoffHour: nextCutoffHour }
            : {}),
        },
        select: {
          chefAssignmentEnabled: true,
          stationInventoryEnabled: true,
          blockOrdersOnZeroStock: true,
          allowMultipleSessionsPerTable: true,
          waiterCanGenerateBill: true,
          dispatcherCanGenerateBill: true,
          customerCreditEnabled: true,
          waiterFloorMode: true,
          businessDayCutoffHour: true,
        },
      });
      chefAssignmentEnabled = updated.chefAssignmentEnabled;
      stationInventoryEnabled = updated.stationInventoryEnabled;
      blockOrdersOnZeroStock = updated.blockOrdersOnZeroStock;
      allowMultipleSessionsPerTable = updated.allowMultipleSessionsPerTable;
      waiterCanGenerateBill = updated.waiterCanGenerateBill;
      dispatcherCanGenerateBill = updated.dispatcherCanGenerateBill;
      customerCreditEnabled = updated.customerCreditEnabled;
      waiterFloorMode =
        updated.waiterFloorMode === 'ROSTER' ? 'ROSTER' : 'SHIFT';
      businessDayCutoffHour = Math.max(
        0,
        Math.min(23, updated.businessDayCutoffHour ?? 0),
      );
    }

    if (stationInventoryEnabled) {
      await this.ensureStationInventoryLocations(
        context.tenantId!,
        targetBranchId,
      );
    }

    if (dto.kitchenOrderSoundEnabled !== undefined) {
      const existingRow = await this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId: context.tenantId!,
          entitlementKey: 'KITCHEN_SOUND_BY_BRANCH',
        },
        orderBy: { createdAt: 'desc' },
      });
      const prevMap =
        (existingRow?.valueJson as Record<string, boolean> | null) ?? {};
      const nextMap = {
        ...prevMap,
        [targetBranchId]: Boolean(dto.kitchenOrderSoundEnabled),
      };
      if (existingRow) {
        await this.prisma.tenantEntitlement.update({
          where: { id: existingRow.id },
          data: { valueJson: nextMap, changedByUserId: userId },
        });
      } else {
        await this.prisma.tenantEntitlement.create({
          data: {
            tenantId: context.tenantId!,
            entitlementKey: 'KITCHEN_SOUND_BY_BRANCH',
            valueJson: nextMap,
            effectiveFrom: new Date(),
            changedByUserId: userId,
          },
        });
      }
    }

    if (dto.kitchenOrderSoundPreset !== undefined) {
      const allowed = [
        'chime',
        'loud_bell',
        'double_ding',
        'urgent_pulse',
        'mega_siren',
        'triple_gong',
      ];
      const safePreset = allowed.includes(dto.kitchenOrderSoundPreset)
        ? dto.kitchenOrderSoundPreset
        : 'chime';
      const existingRow = await this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId: context.tenantId!,
          entitlementKey: 'KITCHEN_SOUND_PRESET_BY_BRANCH',
        },
        orderBy: { createdAt: 'desc' },
      });
      const prevMap =
        (existingRow?.valueJson as Record<string, string> | null) ?? {};
      const nextMap = {
        ...prevMap,
        [targetBranchId]: safePreset,
      };
      if (existingRow) {
        await this.prisma.tenantEntitlement.update({
          where: { id: existingRow.id },
          data: { valueJson: nextMap, changedByUserId: userId },
        });
      } else {
        await this.prisma.tenantEntitlement.create({
          data: {
            tenantId: context.tenantId!,
            entitlementKey: 'KITCHEN_SOUND_PRESET_BY_BRANCH',
            valueJson: nextMap,
            effectiveFrom: new Date(),
            changedByUserId: userId,
          },
        });
      }
    }

    if (dto.waiterDetailHistoryEnabled !== undefined) {
      const existingRow = await this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId: context.tenantId!,
          entitlementKey: 'WAITER_DETAIL_HISTORY_BY_BRANCH',
        },
        orderBy: { createdAt: 'desc' },
      });
      const prevMap =
        (existingRow?.valueJson as Record<string, boolean> | null) ?? {};
      const nextMap = {
        ...prevMap,
        [targetBranchId]: Boolean(dto.waiterDetailHistoryEnabled),
      };
      if (existingRow) {
        await this.prisma.tenantEntitlement.update({
          where: { id: existingRow.id },
          data: { valueJson: nextMap, changedByUserId: userId },
        });
      } else {
        await this.prisma.tenantEntitlement.create({
          data: {
            tenantId: context.tenantId!,
            entitlementKey: 'WAITER_DETAIL_HISTORY_BY_BRANCH',
            valueJson: nextMap,
            effectiveFrom: new Date(),
            changedByUserId: userId,
          },
        });
      }
    }

    if (dto.kitchenOrderVoiceAnnounceEnabled !== undefined) {
      const existingRow = await this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId: context.tenantId!,
          entitlementKey: 'KITCHEN_VOICE_ANNOUNCE_BY_BRANCH',
        },
        orderBy: { createdAt: 'desc' },
      });
      const prevMap =
        (existingRow?.valueJson as Record<string, boolean> | null) ?? {};
      const nextMap = {
        ...prevMap,
        [targetBranchId]: Boolean(dto.kitchenOrderVoiceAnnounceEnabled),
      };
      if (existingRow) {
        await this.prisma.tenantEntitlement.update({
          where: { id: existingRow.id },
          data: { valueJson: nextMap, changedByUserId: userId },
        });
      } else {
        await this.prisma.tenantEntitlement.create({
          data: {
            tenantId: context.tenantId!,
            entitlementKey: 'KITCHEN_VOICE_ANNOUNCE_BY_BRANCH',
            valueJson: nextMap,
            effectiveFrom: new Date(),
            changedByUserId: userId,
          },
        });
      }
    }

    const roleAccessKeys: RoleAccessGrantKey[] = [
      'cashierMayDecideBillCancellations',
      'cashierMayAssignTables',
      'cashierMayFinance',
      'cashierMayInventory',
      'cashierMayMenu',
      'cashierMayReports',
      'cashierMayPayroll',
      'cashierMaySettings',
      'cashierMayStaffHr',
      'cashierMayScheduling',
      'cashierMayStations',
      'cashierMayReservations',
      'cashierMayPromotions',
      'cashierMayAudit',
      'cashierMayMultiBranch',
      'supervisorMayAssignTables',
      'supervisorMayManageFloor',
      'supervisorMayFinance',
      'supervisorMayInventory',
      'supervisorMayMenu',
      'supervisorMayReports',
      'supervisorMayPayroll',
      'supervisorMaySettings',
      'supervisorMayStaffHr',
      'supervisorMayScheduling',
      'supervisorMayStations',
      'supervisorMayApprovals',
      'supervisorMayReservations',
      'supervisorMayPromotions',
      'supervisorMayAudit',
      'supervisorMayMultiBranch',
      'fnbMayViewInventoryCost',
      'storekeeperMayViewInventoryCost',
    ];
    for (const key of roleAccessKeys) {
      const value = dto[key];
      if (value === undefined) continue;
      await setRoleAccessGrant(this.prisma, {
        tenantId: context.tenantId!,
        branchId: targetBranchId,
        key,
        value: Boolean(value),
        changedByUserId: userId,
      });
    }

    const [
      kitchenOrderSoundEnabled,
      kitchenOrderSoundPreset,
      kitchenOrderVoiceAnnounceEnabled,
      waiterDetailHistoryEnabled,
      roleAccess,
    ] = await Promise.all([
      this.getKitchenSoundEnabled(context.tenantId!, targetBranchId),
      this.getKitchenSoundPreset(context.tenantId!, targetBranchId),
      this.getKitchenVoiceAnnounceEnabled(context.tenantId!, targetBranchId),
      this.getWaiterDetailHistoryEnabled(context.tenantId!, targetBranchId),
      loadRoleAccessGrants(this.prisma, context.tenantId!, targetBranchId),
    ]);

    return {
      branchId: targetBranchId,
      chefAssignmentEnabled,
      stationInventoryEnabled,
      blockOrdersOnZeroStock,
      allowMultipleSessionsPerTable,
      waiterCanGenerateBill,
      dispatcherCanGenerateBill,
      customerCreditEnabled,
      waiterFloorMode,
      businessDayCutoffHour,
      kitchenOrderSoundEnabled,
      kitchenOrderSoundPreset,
      kitchenOrderVoiceAnnounceEnabled,
      waiterDetailHistoryEnabled,
      ...roleAccess,
    };
  }

  async ensureStationInventoryLocations(
    tenantId: string,
    branchId: string,
  ): Promise<void> {
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, tenantId },
      select: { id: true, name: true, displayCode: true },
    });
    if (!branch) return;

    const existingDefault = await this.prisma.inventoryLocation.findFirst({
      where: { tenantId, branchId, isDefault: true, status: 'ACTIVE' },
      select: { id: true },
    });
    if (!existingDefault) {
      await this.prisma.inventoryLocation.create({
        data: {
          tenantId,
          branchId,
          code: `BRANCH_${branch.displayCode}`.slice(0, 40),
          name: `${branch.name} store`.slice(0, 120),
          type: 'BRANCH_STORE',
          isDefault: true,
          status: 'ACTIVE',
        },
      });
    }

    const stations = await this.prisma.preparationStation.findMany({
      where: { tenantId, branchId, status: 'ACTIVE' },
      select: { id: true, name: true, code: true },
    });
    for (const station of stations) {
      const existing = await this.prisma.inventoryLocation.findFirst({
        where: {
          tenantId,
          branchId,
          stationId: station.id,
          type: 'STATION_STORE',
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (existing) continue;
      const code = `ST_${station.id.replace(/-/g, '').slice(0, 14)}_${branchId.replace(/-/g, '').slice(0, 8)}`.toUpperCase();
      await this.prisma.inventoryLocation.create({
        data: {
          tenantId,
          branchId,
          stationId: station.id,
          code: code.slice(0, 40),
          name: `${station.name} store`.slice(0, 120),
          type: 'STATION_STORE',
          isDefault: false,
          status: 'ACTIVE',
        },
      });
    }
  }

  async listBranchChefs(userId: string, branchId?: string) {
    const context = await this.access.requireBranch(userId);
    const targetBranchId = branchId || context.branchId!;

    const [chefs, activeItems] = await Promise.all([
      this.prisma.tenantStaffMembership.findMany({
        where: {
          tenantId: context.tenantId!,
          status: 'ACTIVE',
          branchAssignments: {
            some: { branchId: targetBranchId, status: 'ACTIVE' },
          },
          roleAssignments: {
            some: {
              status: 'ACTIVE',
              role: { code: 'CHEF' },
            },
          },
        },
        select: {
          id: true,
          employeeDisplayName: true,
          jobTitle: true,
          workingDays: true,
        },
        orderBy: { employeeDisplayName: 'asc' },
      }),
      this.prisma.orderItem.groupBy({
        by: ['assignedChefMembershipId'],
        where: {
          tenantId: context.tenantId!,
          branchId: targetBranchId,
          cancelledAt: null,
          assignedChefMembershipId: { not: null },
          state: { in: ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'] },
        },
        _count: { id: true },
      }),
    ]);

    const activeMap = new Map(
      activeItems.map((row) => [
        row.assignedChefMembershipId!,
        row._count.id,
      ]),
    );

    return chefs.map((chef) => ({
      membershipId: chef.id,
      displayName: chef.employeeDisplayName,
      specialty: chef.jobTitle ?? null,
      workingDays: chef.workingDays,
      avatarUrl: null,
      activeItemCount: activeMap.get(chef.id) ?? 0,
    }));
  }

  async getChefReport(
    userId: string,
    filters: {
      fromDate?: string;
      toDate?: string;
      chefId?: string;
      stationId?: string;
    },
  ) {
    const context = await this.access.requireBranch(userId);
    if (context.roleCode !== 'OWNER_ADMIN' && context.roleCode !== 'MANAGER') {
      throw new ForbiddenException('Manager or Owner access required.');
    }

    const now = new Date();
    const start = filters.fromDate
      ? new Date(`${filters.fromDate}T00:00:00.000Z`)
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const end = filters.toDate
      ? new Date(`${filters.toDate}T23:59:59.999Z`)
      : new Date(
          Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate(),
            23,
            59,
            59,
            999,
          ),
        );

    const items = await this.prisma.orderItem.findMany({
      where: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        cancelledAt: null,
        assignedChefMembershipId: filters.chefId
          ? filters.chefId
          : { not: null },
        ...(filters.stationId
          ? { currentPreparationStationId: filters.stationId }
          : {}),
        confirmedAt: { gte: start, lte: end },
      },
      select: {
        id: true,
        itemNameSnapshot: true,
        stationNameSnapshot: true,
        quantity: true,
        state: true,
        expectedPrepMinutesSnapshot: true,
        queuedAt: true,
        confirmedAt: true,
        preparationStartedAt: true,
        readyAt: true,
        assignedChefMembershipId: true,
        assignedChef: {
          select: { id: true, employeeDisplayName: true, jobTitle: true },
        },
      },
      orderBy: { confirmedAt: 'desc' },
      take: 2000,
    });

    type DishBucket = {
      itemName: string;
      stationName: string;
      totalQuantity: number;
      ticketCount: number;
      completedCount: number;
      prepSecondsSum: number;
      prepSamples: number;
      delayedCount: number;
    };

    type ChefBucket = {
      chefMembershipId: string;
      chefName: string;
      specialty: string | null;
      totalQuantity: number;
      ticketCount: number;
      completedCount: number;
      prepSecondsSum: number;
      prepSamples: number;
      delayedCount: number;
      dishes: Map<string, DishBucket>;
    };

    const chefMap = new Map<string, ChefBucket>();

    for (const row of items) {
      const cId = row.assignedChefMembershipId!;
      const cName = row.assignedChef?.employeeDisplayName ?? 'Chef';
      let bucket = chefMap.get(cId);
      if (!bucket) {
        bucket = {
          chefMembershipId: cId,
          chefName: cName,
          specialty: row.assignedChef?.jobTitle ?? null,
          totalQuantity: 0,
          ticketCount: 0,
          completedCount: 0,
          prepSecondsSum: 0,
          prepSamples: 0,
          delayedCount: 0,
          dishes: new Map(),
        };
        chefMap.set(cId, bucket);
      }

      const isCompleted = row.state === 'READY' || row.state === 'SERVED';
      const prepStart = row.preparationStartedAt ?? row.queuedAt ?? row.confirmedAt;
      const prepSec =
        row.readyAt && prepStart
          ? Math.max(
              0,
              Math.floor((row.readyAt.getTime() - prepStart.getTime()) / 1000),
            )
          : null;
      const expectedSec = (row.expectedPrepMinutesSnapshot ?? 0) * 60;
      const isDelayed =
        prepSec !== null && expectedSec > 0 && prepSec > expectedSec;

      bucket.totalQuantity += row.quantity;
      bucket.ticketCount += 1;
      if (isCompleted) bucket.completedCount += 1;
      if (prepSec !== null) {
        bucket.prepSecondsSum += prepSec;
        bucket.prepSamples += 1;
      }
      if (isDelayed) bucket.delayedCount += 1;

      const dishKey = `${row.itemNameSnapshot}__${row.stationNameSnapshot}`;
      let dish = bucket.dishes.get(dishKey);
      if (!dish) {
        dish = {
          itemName: row.itemNameSnapshot,
          stationName: row.stationNameSnapshot,
          totalQuantity: 0,
          ticketCount: 0,
          completedCount: 0,
          prepSecondsSum: 0,
          prepSamples: 0,
          delayedCount: 0,
        };
        bucket.dishes.set(dishKey, dish);
      }
      dish.totalQuantity += row.quantity;
      dish.ticketCount += 1;
      if (isCompleted) dish.completedCount += 1;
      if (prepSec !== null) {
        dish.prepSecondsSum += prepSec;
        dish.prepSamples += 1;
      }
      if (isDelayed) dish.delayedCount += 1;
    }

    const chefs = Array.from(chefMap.values())
      .map((c) => ({
        chefMembershipId: c.chefMembershipId,
        chefName: c.chefName,
        specialty: c.specialty,
        totalQuantity: c.totalQuantity,
        ticketCount: c.ticketCount,
        completedCount: c.completedCount,
        avgPrepMinutes:
          c.prepSamples > 0
            ? Math.round((c.prepSecondsSum / c.prepSamples / 60) * 10) / 10
            : null,
        delayedCount: c.delayedCount,
        dishes: Array.from(c.dishes.values())
          .map((d) => ({
            itemName: d.itemName,
            stationName: d.stationName,
            totalQuantity: d.totalQuantity,
            ticketCount: d.ticketCount,
            completedCount: d.completedCount,
            avgPrepMinutes:
              d.prepSamples > 0
                ? Math.round((d.prepSecondsSum / d.prepSamples / 60) * 10) / 10
                : null,
            delayedCount: d.delayedCount,
          }))
          .sort((a, b) => b.totalQuantity - a.totalQuantity),
      }))
      .sort((a, b) => b.totalQuantity - a.totalQuantity);

    return {
      fromDate: start.toISOString().slice(0, 10),
      toDate: end.toISOString().slice(0, 10),
      totalItems: items.reduce((s, r) => s + r.quantity, 0),
      chefs,
    };
  }
}
