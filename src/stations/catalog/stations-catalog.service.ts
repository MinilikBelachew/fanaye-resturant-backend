import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { OpsEventType } from '../../realtime/ops-events';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { managerRoom, stationRoom } from '../../realtime/ops-rooms';
import { StationsAccessService } from '../access/stations-access.service';
import { CreateStationDto } from '../dto/create-station.dto';
import { UpdateStationDto } from '../dto/update-station.dto';
import { StationManagementResponseDto } from '../dto/station-response.dto';
import { StationsSettingsService } from '../settings/stations-settings.service';
import { ACTIVE_COOKING } from '../shared/stations-constants';
import {
  normalizeWorkflowMode,
  slugify,
  startOfLocalDay,
} from '../shared/stations-format';

@Injectable()
export class StationsCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StationsAccessService,
    private readonly opsNotify: OpsNotifyService,
    private readonly settings: StationsSettingsService,
  ) {}

  async listStations(userId: string): Promise<StationManagementResponseDto[]> {
    const context = await this.access.requireBranch(userId);
    const stations = await this.prisma.preparationStation.findMany({
      where: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });

    const activeCounts = await this.prisma.orderItem.groupBy({
      by: ['currentPreparationStationId'],
      where: {
        branchId: context.branchId!,
        state: { in: ACTIVE_COOKING },
        cancelledAt: null,
        NOT: [
          { tableSession: { closedAt: { not: null } } },
          { roomSession: { closedAt: { not: null } } },
          { outsideOrder: { closedAt: { not: null } } },
        ],
      },
      _count: {
        _all: true,
      },
    });

    const menuCounts = await this.prisma.menuItem.groupBy({
      by: ['preparationStationId'],
      where: {
        tenantId: context.tenantId!,
        status: { in: ['ACTIVE', 'DRAFT'] },
      },
      _count: {
        _all: true,
      },
    });

    const today = startOfLocalDay();
    const todayTickets = await this.prisma.orderItem.groupBy({
      by: ['currentPreparationStationId'],
      where: {
        branchId: context.branchId!,
        businessDate: today,
        cancelledAt: null,
      },
      _count: { _all: true },
    });

    const assignments = await this.prisma.stationStaffAssignment.findMany({
      where: {
        branchId: context.branchId!,
        status: 'ACTIVE',
        releasedAt: null,
      },
      include: {
        membership: { select: { employeeDisplayName: true } },
      },
      orderBy: { assignedAt: 'asc' },
    });

    const countMap = new Map<string, number>();
    for (const c of activeCounts) {
      if (!c.currentPreparationStationId) continue;
      countMap.set(c.currentPreparationStationId, c._count._all);
    }
    const menuCountMap = new Map<string, number>();
    for (const c of menuCounts) {
      if (!c.preparationStationId) continue;
      menuCountMap.set(c.preparationStationId, c._count._all);
    }
    const todayMap = new Map<string, number>();
    for (const c of todayTickets) {
      if (!c.currentPreparationStationId) continue;
      todayMap.set(c.currentPreparationStationId, c._count._all);
    }
    const ownerMap = new Map<string, string[]>();
    for (const a of assignments) {
      const list = ownerMap.get(a.stationId) ?? [];
      const name = a.membership.employeeDisplayName?.trim();
      if (name && !list.includes(name)) list.push(name);
      ownerMap.set(a.stationId, list);
    }

    return stations.map((s) => ({
      id: s.id,
      name: s.name,
      code: s.code,
      status: s.status,
      enabled: s.status === 'ACTIVE',
      workflowMode: normalizeWorkflowMode(s.workflowMode),
      directOrderEnabled: Boolean(s.directOrderEnabled),
      defaultDelayThresholdMinutes: s.defaultDelayThresholdMinutes,
      avgPrepMin: s.defaultDelayThresholdMinutes ?? 10,
      sortOrder: s.sortOrder,
      ticketCount: countMap.get(s.id) ?? 0,
      menuItemCount: menuCountMap.get(s.id) ?? 0,
      ownerNames: ownerMap.get(s.id) ?? [],
      ticketsToday: todayMap.get(s.id) ?? 0,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
  }

  async createStation(
    userId: string,
    dto: CreateStationDto,
  ): Promise<StationManagementResponseDto> {
    const context = await this.access.requireManager(userId);

    const baseCode = dto.code?.trim() || slugify(dto.name);
    let code = baseCode || 'station';

    const existingWithCode = await this.prisma.preparationStation.findFirst({
      where: { branchId: context.branchId!, code },
    });
    if (existingWithCode) {
      code = `${baseCode}-${Date.now().toString(36).slice(-4)}`;
    }

    const status =
      dto.status?.toUpperCase() === 'INACTIVE' ||
      dto.status?.toUpperCase() === 'DISABLED'
        ? 'INACTIVE'
        : 'ACTIVE';

    const workflowMode = normalizeWorkflowMode(dto.workflowMode);

    const station = await this.prisma.preparationStation.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        name: dto.name.trim(),
        code,
        status,
        workflowMode,
        directOrderEnabled: dto.directOrderEnabled ?? false,
        defaultDelayThresholdMinutes: dto.defaultDelayThresholdMinutes ?? 10,
        sortOrder: dto.sortOrder ?? 0,
      },
    });

    if (station.status === 'ACTIVE') {
      const settings = await this.prisma.branchSettings.findUnique({
        where: { branchId: context.branchId! },
        select: { stationInventoryEnabled: true },
      });
      if (settings?.stationInventoryEnabled) {
        await this.settings.ensureStationInventoryLocations(
          context.tenantId!,
          context.branchId!,
        );
      }
    }

    return {
      id: station.id,
      name: station.name,
      code: station.code,
      status: station.status,
      enabled: station.status === 'ACTIVE',
      workflowMode: normalizeWorkflowMode(station.workflowMode),
      directOrderEnabled: Boolean(station.directOrderEnabled),
      defaultDelayThresholdMinutes: station.defaultDelayThresholdMinutes,
      avgPrepMin: station.defaultDelayThresholdMinutes ?? 10,
      sortOrder: station.sortOrder,
      ticketCount: 0,
      menuItemCount: 0,
      createdAt: station.createdAt,
      updatedAt: station.updatedAt,
    };
  }

  async updateStation(
    userId: string,
    stationId: string,
    dto: UpdateStationDto,
  ): Promise<StationManagementResponseDto> {
    const context = await this.access.requireManager(userId);

    const existing = await this.prisma.preparationStation.findFirst({
      where: { id: stationId, branchId: context.branchId! },
    });
    if (!existing) {
      throw new NotFoundException('Station not found.');
    }

    let code = existing.code;
    const trimmedCode = dto.code?.trim();
    if (trimmedCode && trimmedCode !== existing.code) {
      const codeConflict = await this.prisma.preparationStation.findFirst({
        where: {
          branchId: context.branchId!,
          code: { equals: trimmedCode, mode: 'insensitive' },
          id: { not: stationId },
        },
      });
      if (codeConflict) {
        throw new ConflictException('A station with this code already exists.');
      }
      code = trimmedCode;
    }

    let status = existing.status;
    if (dto.status !== undefined) {
      status =
        dto.status.toUpperCase() === 'INACTIVE' ||
        dto.status.toUpperCase() === 'DISABLED'
          ? 'INACTIVE'
          : 'ACTIVE';
    }

    const workflowMode =
      dto.workflowMode !== undefined
        ? normalizeWorkflowMode(dto.workflowMode)
        : normalizeWorkflowMode(existing.workflowMode);

    const updated = await this.prisma.preparationStation.update({
      where: { id: stationId },
      data: {
        name: dto.name?.trim() ?? existing.name,
        code,
        status,
        workflowMode,
        directOrderEnabled:
          dto.directOrderEnabled !== undefined
            ? dto.directOrderEnabled
            : existing.directOrderEnabled,
        defaultDelayThresholdMinutes:
          dto.defaultDelayThresholdMinutes !== undefined
            ? dto.defaultDelayThresholdMinutes
            : existing.defaultDelayThresholdMinutes,
        sortOrder:
          dto.sortOrder !== undefined ? dto.sortOrder : existing.sortOrder,
      },
    });

    if (existing.name !== updated.name) {
      await this.prisma.inventoryLocation.updateMany({
        where: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          stationId: updated.id,
          type: 'STATION_STORE',
        },
        data: {
          name: `${updated.name} store`.slice(0, 120),
        },
      });
    }

    if (existing.status !== updated.status || existing.name !== updated.name) {
      const statusChanged = existing.status !== updated.status;
      this.opsNotify.broadcast({
        type: OpsEventType.STATION_STATUS_CHANGED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'INFO',
        title: statusChanged
          ? updated.status === 'ACTIVE'
            ? `${updated.name} is online`
            : `${updated.name} is offline`
          : `Station renamed to ${updated.name}`,
        body: statusChanged
          ? updated.status === 'ACTIVE'
            ? 'Station can accept tickets again.'
            : 'Station tickets and menu items are paused.'
          : `${existing.name} is now ${updated.name}.`,
        rooms: [stationRoom(updated.id), managerRoom(context.branchId!)],
        relatedEntityType: 'PreparationStation',
        relatedEntityId: updated.id,
        payload: {
          stationId: updated.id,
          stationName: updated.name,
          status: updated.status,
          enabled: updated.status === 'ACTIVE',
        },
      });
    }

    const activeCount = await this.prisma.orderItem.count({
      where: {
        branchId: context.branchId!,
        currentPreparationStationId: stationId,
        state: { in: ACTIVE_COOKING },
        cancelledAt: null,
      },
    });
    const menuItemCount = await this.prisma.menuItem.count({
      where: {
        preparationStationId: stationId,
        status: { in: ['ACTIVE', 'DRAFT'] },
      },
    });

    return {
      id: updated.id,
      name: updated.name,
      code: updated.code,
      status: updated.status,
      enabled: updated.status === 'ACTIVE',
      workflowMode: normalizeWorkflowMode(updated.workflowMode),
      directOrderEnabled: Boolean(updated.directOrderEnabled),
      defaultDelayThresholdMinutes: updated.defaultDelayThresholdMinutes,
      avgPrepMin: updated.defaultDelayThresholdMinutes ?? 10,
      sortOrder: updated.sortOrder,
      ticketCount: activeCount,
      menuItemCount,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  async deleteStation(
    userId: string,
    stationId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.access.requireManager(userId);

    const existing = await this.prisma.preparationStation.findFirst({
      where: { id: stationId, branchId: context.branchId! },
      include: {
        _count: {
          select: {
            currentOrderItems: true,
            originalOrderItems: true,
            menuItems: true,
            dailyCloseLines: true,
            productionExceptions: true,
            staff: true,
            fallbackFrom: true,
            fallbackTo: true,
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException('Station not found.');
    }

    const hasReferences =
      existing._count.currentOrderItems > 0 ||
      existing._count.originalOrderItems > 0 ||
      existing._count.menuItems > 0 ||
      existing._count.dailyCloseLines > 0 ||
      existing._count.productionExceptions > 0 ||
      existing._count.staff > 0 ||
      existing._count.fallbackFrom > 0 ||
      existing._count.fallbackTo > 0;

    if (hasReferences) {
      await this.prisma.preparationStation.update({
        where: { id: stationId },
        data: { status: 'INACTIVE' },
      });
      return {
        success: true,
        message:
          'Station has associated menu items, orders, or history and was deactivated.',
      };
    }

    await this.prisma.preparationStation.delete({
      where: { id: stationId },
    });

    return {
      success: true,
      message: 'Station deleted successfully.',
    };
  }
}
