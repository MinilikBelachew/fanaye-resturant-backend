import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BillingService } from '../billing/billing.service';
import { cancelCharge, lockSeat } from '../billing/financial-guard';
import { CaslService } from '../casl/casl.service';
import {
  businessDateUtc,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../common/business-date';
import { resolveStationDirectOrderShift } from '../common/waiter-floor-access';
import {
  loadRoleAccessGrants,
  setRoleAccessGrant,
  type RoleAccessGrantKey,
  type RoleAccessGrants,
} from '../common/role-access-grants';
import { DailyCloseService } from '../daily-close/daily-close.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import { InventoryService } from '../inventory/inventory.service';
import { OpsEventType } from '../realtime/ops-events';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import {
  branchRoom,
  managerRoom,
  staffRoom,
  stationRoom,
} from '../realtime/ops-rooms';
import { OrderSlaQueueService } from '../orders/queues/order-sla.queue';
import { ExpectedVersionDto } from './dto/expected-version.dto';
import { ReportCannotPrepareDto } from './dto/report-cannot-prepare.dto';
import {
  StationQueueItemDto,
  StationQueueResponseDto,
} from './dto/station-queue-response.dto';
import {
  CreateStationDto,
  STATION_WORKFLOW_MODES,
  type StationWorkflowMode,
} from './dto/create-station.dto';
import { UpdateStationDto } from './dto/update-station.dto';
import { StationManagementResponseDto } from './dto/station-response.dto';
import {
  SetStationItemLimitDto,
  StationMenuItemDto,
  StationMenuResponseDto,
} from './dto/station-menu.dto';
import {
  StationDetailResponseDto,
  StationHistoryResponseDto,
} from './dto/station-detail.dto';
import { CreateStationDirectOrderDto } from './dto/station-direct-order.dto';

const DEFAULT_STATES = [
  'WAITING_BUTCHER',
  'QUEUED',
  'ACKNOWLEDGED',
  'IN_PREPARATION',
  'READY',
  'CANNOT_PREPARE',
];

const ACTIVE_COOKING = ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'];
const WAITING_BUTCHER = 'WAITING_BUTCHER';
/** Station queue only returns tickets queued within this window. */
const QUEUE_WINDOW_HOURS = 24;
/** Hard cap so a bad day can't ship thousands of rows to the KDS. */
const QUEUE_MAX_ITEMS = 300;
/** Hard stale threshold — ticket belongs under Exceptions, not a live rush. */
const STALE_EXCEPTION_SECONDS = 4 * 60 * 60;
const HISTORY_STATES = [
  'QUEUED',
  'ACKNOWLEDGED',
  'IN_PREPARATION',
  'READY',
  'SERVED',
  'CANCELLED',
  'CANNOT_PREPARE',
];

@Injectable()
export class StationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly orderSlaQueue: OrderSlaQueueService,
    private readonly casl: CaslService,
    private readonly dailyClose: DailyCloseService,
    private readonly inventory: InventoryService,
    private readonly billing: BillingService,
  ) {}

  async listStations(userId: string): Promise<StationManagementResponseDto[]> {
    const context = await this.requireBranch(userId);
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
      countMap.set(c.currentPreparationStationId, c._count._all);
    }
    const menuCountMap = new Map<string, number>();
    for (const c of menuCounts) {
      menuCountMap.set(c.preparationStationId, c._count._all);
    }
    const todayMap = new Map<string, number>();
    for (const c of todayTickets) {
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
    const context = await this.requireManager(userId);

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
        await this.ensureStationInventoryLocations(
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
    const context = await this.requireManager(userId);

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
    const context = await this.requireManager(userId);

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

  async getStationDetail(
    userId: string,
    stationId: string,
  ): Promise<StationDetailResponseDto> {
    const context = await this.requireManager(userId);
    const station = await this.prisma.preparationStation.findFirst({
      where: { id: stationId, branchId: context.branchId! },
    });
    if (!station) {
      throw new NotFoundException('Station not found.');
    }

    const today = startOfLocalDay();

    const [openTickets, ticketsToday, servedToday, menuItemCount, owners] =
      await Promise.all([
        this.prisma.orderItem.count({
          where: {
            branchId: context.branchId!,
            currentPreparationStationId: stationId,
            state: { in: ACTIVE_COOKING },
            cancelledAt: null,
            NOT: [
              { tableSession: { closedAt: { not: null } } },
              { roomSession: { closedAt: { not: null } } },
              { outsideOrder: { closedAt: { not: null } } },
            ],
          },
        }),
        this.prisma.orderItem.count({
          where: {
            branchId: context.branchId!,
            currentPreparationStationId: stationId,
            businessDate: today,
            cancelledAt: null,
          },
        }),
        this.prisma.orderItem.count({
          where: {
            branchId: context.branchId!,
            currentPreparationStationId: stationId,
            businessDate: today,
            state: { in: ['READY', 'SERVED'] },
            cancelledAt: null,
          },
        }),
        this.prisma.menuItem.count({
          where: {
            tenantId: context.tenantId!,
            preparationStationId: stationId,
            status: { in: ['ACTIVE', 'DRAFT'] },
          },
        }),
        this.prisma.stationStaffAssignment.findMany({
          where: {
            stationId,
            branchId: context.branchId!,
            status: 'ACTIVE',
            releasedAt: null,
          },
          include: {
            membership: { select: { id: true, employeeDisplayName: true } },
          },
          orderBy: { assignedAt: 'asc' },
        }),
      ]);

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
      owners: owners.map((o) => ({
        membershipId: o.membership.id,
        displayName: o.membership.employeeDisplayName,
        assignedAt: o.assignedAt,
      })),
      openTickets,
      ticketsToday,
      menuItemCount,
      servedToday,
      createdAt: station.createdAt,
      updatedAt: station.updatedAt,
    };
  }

  async getStationHistory(
    userId: string,
    stationId: string,
    opts?: {
      q?: string;
      state?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<StationHistoryResponseDto> {
    const context = await this.requireBranch(userId);
    const station = await this.prisma.preparationStation.findFirst({
      where: { id: stationId, branchId: context.branchId! },
    });
    if (!station) {
      throw new NotFoundException('Station not found.');
    }
    this.assertStationQueueAccess(context, station.id);

    const { period, rangeStart, rangeEnd, periodLabel } = resolveHistoryRange(
      opts?.period,
      opts?.fromDate,
      opts?.toDate,
    );

    const page = Math.max(1, Number(opts?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(opts?.limit) || 20));
    const skip = (page - 1) * limit;

    const stateFilter = opts?.state?.trim().toUpperCase();
    const q = opts?.q?.trim();

    const dateWhere: Prisma.OrderItemWhereInput =
      rangeStart && rangeEnd
        ? { businessDate: { gte: rangeStart, lte: rangeEnd } }
        : {};

    const baseWhere: Prisma.OrderItemWhereInput = {
      branchId: context.branchId!,
      currentPreparationStationId: stationId,
      ...dateWhere,
    };

    const stateWhere: Prisma.OrderItemWhereInput =
      stateFilter === 'UNFINISHED'
        ? { state: { in: ACTIVE_COOKING } }
        : stateFilter === 'MISSED'
          ? {
              state: { in: ACTIVE_COOKING },
              OR: [
                { tableSession: { closedAt: { not: null } } },
                { roomSession: { closedAt: { not: null } } },
                { outsideOrder: { closedAt: { not: null } } },
              ],
            }
          : stateFilter && HISTORY_STATES.includes(stateFilter)
            ? { state: stateFilter }
            : {};

    const searchWhere: Prisma.OrderItemWhereInput = q
      ? {
          OR: [
            { itemNameSnapshot: { contains: q, mode: 'insensitive' } },
            { specialInstruction: { contains: q, mode: 'insensitive' } },
            {
              tableSession: {
                table: {
                  OR: [
                    { displayName: { contains: q, mode: 'insensitive' } },
                    {
                      displayNumber: {
                        contains: q,
                        mode: 'insensitive',
                      },
                    },
                  ],
                },
              },
            },
            {
              outsideOrder: {
                destinationName: { contains: q, mode: 'insensitive' },
              },
            },
            {
              order: {
                createdBy: {
                  employeeDisplayName: {
                    contains: q,
                    mode: 'insensitive',
                  },
                },
              },
            },
          ],
        }
      : {};

    const where: Prisma.OrderItemWhereInput = {
      AND: [baseWhere, stateWhere, searchWhere],
    };

    const [
      total,
      rows,
      summaryTotal,
      summaryCompleted,
      summaryUnfinished,
      summaryMissedClosed,
      summaryCancelled,
    ] = await Promise.all([
      this.prisma.orderItem.count({ where }),
      this.prisma.orderItem.findMany({
        where,
        orderBy: [{ confirmedAt: 'desc' }],
        skip,
        take: limit,
        include: {
          tableSession: {
            include: {
              table: {
                select: { displayName: true, displayNumber: true },
              },
            },
          },
          roomSession: {
            include: {
              hotelRoom: { select: { roomNumber: true } },
            },
          },
          outsideOrder: {
            select: {
              destinationName: true,
              customerName: true,
              closedAt: true,
            },
          },
          order: {
            include: {
              createdBy: { select: { employeeDisplayName: true } },
            },
          },
        },
      }),
      this.prisma.orderItem.count({ where: baseWhere }),
      this.prisma.orderItem.count({
        where: { ...baseWhere, state: { in: ['READY', 'SERVED'] } },
      }),
      this.prisma.orderItem.count({
        where: { ...baseWhere, state: { in: ACTIVE_COOKING } },
      }),
      this.prisma.orderItem.count({
        where: {
          ...baseWhere,
          state: { in: ACTIVE_COOKING },
          OR: [
            { tableSession: { closedAt: { not: null } } },
            { roomSession: { closedAt: { not: null } } },
            { outsideOrder: { closedAt: { not: null } } },
          ],
        },
      }),
      this.prisma.orderItem.count({
        where: { ...baseWhere, state: { in: ['CANCELLED', 'CANNOT_PREPARE'] } },
      }),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      stationId,
      stationName: station.name,
      workflowMode: normalizeWorkflowMode(station.workflowMode),
      period,
      periodLabel,
      summary: {
        total: summaryTotal,
        completed: summaryCompleted,
        unfinished: summaryUnfinished,
        missedClosed: summaryMissedClosed,
        cancelled: summaryCancelled,
      },
      data: rows.map((item) => {
        const tableDisplayName = callPickupLabel(
          item.tableSession,
          item.roomSession,
          item.outsideOrder,
        );
        const seatingClosed = Boolean(
          item.tableSession?.closedAt ||
            item.roomSession?.closedAt ||
            item.outsideOrder?.closedAt,
        );
        let prepMinutes: number | null = null;
        if (item.readyAt && item.preparationStartedAt) {
          prepMinutes = Math.max(
            0,
            Math.round(
              (item.readyAt.getTime() - item.preparationStartedAt.getTime()) /
                60000,
            ),
          );
        } else if (item.readyAt && item.queuedAt) {
          prepMinutes = Math.max(
            0,
            Math.round(
              (item.readyAt.getTime() - item.queuedAt.getTime()) / 60000,
            ),
          );
        }
        return {
          id: item.id,
          itemName: item.itemNameSnapshot,
          quantity: item.quantity,
          state: item.state,
          tableDisplayName,
          waiterName: item.order?.createdBy?.employeeDisplayName ?? null,
          specialInstruction: item.specialInstruction,
          businessDate: localYmd(item.businessDate),
          confirmedAt: item.confirmedAt,
          queuedAt: item.queuedAt,
          readyAt: item.readyAt,
          servedAt: item.servedAt,
          version: item.version,
          seatingClosed,
          prepMinutes,
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async listQueue(
    userId: string,
    stationId: string,
    stateQuery?: string,
    pageRaw?: number,
    limitRaw?: number,
  ): Promise<StationQueueResponseDto> {
    const context = await this.requireBranch(userId);
    const station = await this.prisma.preparationStation.findFirst({
      where: {
        id: stationId,
        branchId: context.branchId!,
      },
    });
    if (!station) {
      throw new NotFoundException('Station not found.');
    }
    this.assertStationQueueAccess(context, station.id);

    const workflowMode = normalizeWorkflowMode(station.workflowMode);

    if (station.status !== 'ACTIVE') {
      return {
        stationId: station.id,
        stationName: station.name,
        stationCode: station.code,
        workflowMode,
        directOrderEnabled: Boolean(station.directOrderEnabled),
        stationOffline: true,
        data: [],
      };
    }

    const states = parseStates(stateQuery);
    const since = new Date(Date.now() - QUEUE_WINDOW_HOURS * 60 * 60_000);
    const page = Math.max(1, Number(pageRaw) || 1);
    const limit = Math.min(
      QUEUE_MAX_ITEMS,
      Math.max(1, Number(limitRaw) || QUEUE_MAX_ITEMS),
    );

    const [items, branchSettings] = await Promise.all([
      this.prisma.orderItem.findMany({
        where: {
          branchId: context.branchId!,
          currentPreparationStationId: station.id,
          cancelledAt: null,
          state: { in: states },
          // Live work only: recent tickets whose seating is still open.
          OR: [
            { queuedAt: { gte: since } },
            { queuedAt: null, confirmedAt: { gte: since } },
          ],
          NOT: [
            { tableSession: { closedAt: { not: null } } },
            { roomSession: { closedAt: { not: null } } },
            { outsideOrder: { closedAt: { not: null } } },
          ],
        },
        include: ticketInclude,
        orderBy: [{ queuedAt: 'desc' }, { confirmedAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.branchSettings.findUnique({
        where: { branchId: context.branchId! },
        select: { chefAssignmentEnabled: true },
      }),
    ]);

    return {
      stationId: station.id,
      stationName: station.name,
      stationCode: station.code,
      workflowMode,
      directOrderEnabled: Boolean(station.directOrderEnabled),
      stationOffline: false,
      chefAssignmentEnabled: branchSettings?.chefAssignmentEnabled ?? false,
      data: items.map(toTicketDto),
    };
  }

  private async getKitchenSoundEnabled(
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

  private async getKitchenSoundPreset(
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

  private async getKitchenVoiceAnnounceEnabled(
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

  private async getCashierMayDecideBillCancellations(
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

  async getChefSettings(userId: string, branchId?: string) {
    const context = await this.requireBranch(userId);
    const targetBranchId = branchId || context.branchId!;
    const [
      settings,
      kitchenOrderSoundEnabled,
      kitchenOrderSoundPreset,
      kitchenOrderVoiceAnnounceEnabled,
      roleAccess,
    ] = await Promise.all([
      this.prisma.branchSettings.findUnique({
        where: { branchId: targetBranchId },
        select: {
          chefAssignmentEnabled: true,
          stationInventoryEnabled: true,
          waiterCanGenerateBill: true,
          dispatcherCanGenerateBill: true,
          waiterFloorMode: true,
          businessDayCutoffHour: true,
        },
      }),
      this.getKitchenSoundEnabled(context.tenantId!, targetBranchId),
      this.getKitchenSoundPreset(context.tenantId!, targetBranchId),
      this.getKitchenVoiceAnnounceEnabled(context.tenantId!, targetBranchId),
      loadRoleAccessGrants(this.prisma, context.tenantId!, targetBranchId),
    ]);
    return {
      branchId: targetBranchId,
      chefAssignmentEnabled: settings?.chefAssignmentEnabled ?? false,
      stationInventoryEnabled: settings?.stationInventoryEnabled ?? false,
      waiterCanGenerateBill: settings?.waiterCanGenerateBill ?? false,
      dispatcherCanGenerateBill: settings?.dispatcherCanGenerateBill ?? false,
      waiterFloorMode:
        settings?.waiterFloorMode === 'ROSTER' ? 'ROSTER' : 'SHIFT',
      businessDayCutoffHour: Math.max(
        0,
        Math.min(23, settings?.businessDayCutoffHour ?? 0),
      ),
      kitchenOrderSoundEnabled,
      kitchenOrderSoundPreset,
      kitchenOrderVoiceAnnounceEnabled,
      ...roleAccess,
    };
  }

  async updateChefSettings(
    userId: string,
    dto: {
      branchId?: string;
      chefAssignmentEnabled?: boolean;
      stationInventoryEnabled?: boolean;
      kitchenOrderSoundEnabled?: boolean;
      kitchenOrderSoundPreset?: string;
      kitchenOrderVoiceAnnounceEnabled?: boolean;
      waiterCanGenerateBill?: boolean;
      dispatcherCanGenerateBill?: boolean;
      waiterFloorMode?: 'SHIFT' | 'ROSTER';
      businessDayCutoffHour?: number;
    } & Partial<RoleAccessGrants>,
  ) {
    const context = await this.requireBranch(userId);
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
        waiterCanGenerateBill: true,
        dispatcherCanGenerateBill: true,
        waiterFloorMode: true,
        businessDayCutoffHour: true,
      },
    });
    let chefAssignmentEnabled =
      existingSettings?.chefAssignmentEnabled ?? false;
    let stationInventoryEnabled =
      existingSettings?.stationInventoryEnabled ?? false;
    let waiterCanGenerateBill =
      existingSettings?.waiterCanGenerateBill ?? false;
    let dispatcherCanGenerateBill =
      existingSettings?.dispatcherCanGenerateBill ?? false;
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
      dto.waiterCanGenerateBill !== undefined ||
      dto.dispatcherCanGenerateBill !== undefined ||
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
          waiterCanGenerateBill:
            dto.waiterCanGenerateBill !== undefined
              ? Boolean(dto.waiterCanGenerateBill)
              : waiterCanGenerateBill,
          dispatcherCanGenerateBill:
            dto.dispatcherCanGenerateBill !== undefined
              ? Boolean(dto.dispatcherCanGenerateBill)
              : dispatcherCanGenerateBill,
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
          waiterCanGenerateBill: true,
          dispatcherCanGenerateBill: true,
          waiterFloorMode: true,
          businessDayCutoffHour: true,
        },
      });
      chefAssignmentEnabled = updated.chefAssignmentEnabled;
      stationInventoryEnabled = updated.stationInventoryEnabled;
      waiterCanGenerateBill = updated.waiterCanGenerateBill;
      dispatcherCanGenerateBill = updated.dispatcherCanGenerateBill;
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
      roleAccess,
    ] = await Promise.all([
      this.getKitchenSoundEnabled(context.tenantId!, targetBranchId),
      this.getKitchenSoundPreset(context.tenantId!, targetBranchId),
      this.getKitchenVoiceAnnounceEnabled(context.tenantId!, targetBranchId),
      loadRoleAccessGrants(this.prisma, context.tenantId!, targetBranchId),
    ]);

    return {
      branchId: targetBranchId,
      chefAssignmentEnabled,
      stationInventoryEnabled,
      waiterCanGenerateBill,
      dispatcherCanGenerateBill,
      waiterFloorMode,
      businessDayCutoffHour,
      kitchenOrderSoundEnabled,
      kitchenOrderSoundPreset,
      kitchenOrderVoiceAnnounceEnabled,
      ...roleAccess,
    };
  }

  private async ensureStationInventoryLocations(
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
    const context = await this.requireBranch(userId);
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

  async assignChef(
    userId: string,
    orderItemId: string,
    chefMembershipId: string | null,
  ): Promise<StationQueueItemDto> {
    const context = await this.requireBranch(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: {
        id: orderItemId,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
      },
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    this.assertStationQueueAccess(context, item.currentPreparationStationId);

    if (chefMembershipId) {
      const chef = await this.prisma.tenantStaffMembership.findFirst({
        where: {
          id: chefMembershipId,
          tenantId: context.tenantId!,
          status: 'ACTIVE',
          roleAssignments: {
            some: { status: 'ACTIVE', role: { code: 'CHEF' } },
          },
        },
        select: { id: true },
      });
      if (!chef) {
        throw new NotFoundException('Selected chef was not found.');
      }
    }

    const updated = await this.prisma.orderItem.update({
      where: { id: item.id },
      data: {
        assignedChefMembershipId: chefMembershipId,
        chefAssignedAt: chefMembershipId ? new Date() : null,
        chefAssignedByMembershipId: chefMembershipId
          ? context.staffMembershipId
          : null,
        version: { increment: 1 },
      },
      include: ticketInclude,
    });

    const dto = toTicketDto(updated);
    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_UPDATED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: 'Chef assigned',
      body: dto.assignedChefName
        ? `${dto.itemName} → ${dto.assignedChefName}`
        : `${dto.itemName} unassigned`,
      rooms: [
        stationRoom(item.currentPreparationStationId),
        branchRoom(context.branchId!),
      ],
      relatedEntityType: 'OrderItem',
      relatedEntityId: dto.orderItemId,
      payload: { orderItemId: dto.orderItemId },
    });

    return dto;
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
    const context = await this.requireBranch(userId);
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

  async getItem(
    userId: string,
    orderItemId: string,
  ): Promise<StationQueueItemDto> {
    const context = await this.requireBranch(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      include: ticketInclude,
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    await this.requireStation(userId, item.currentPreparationStationId);
    return toTicketDto(item);
  }

  async acknowledge(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    await this.assertNotWaitingButcher(userId, orderItemId);
    const result = await this.transition(
      userId,
      orderItemId,
      dto.expectedVersion,
      {
        from: ['QUEUED'],
        to: 'ACKNOWLEDGED',
        extra: { acknowledgedAt: new Date() },
      },
    );
    void this.orderSlaQueue.cancelUnacknowledgedTimer(orderItemId);
    return result;
  }

  async startPreparation(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    await this.assertNotWaitingButcher(userId, orderItemId);
    return this.transition(userId, orderItemId, dto.expectedVersion, {
      from: ['QUEUED', 'ACKNOWLEDGED'],
      to: 'IN_PREPARATION',
      extra: { preparationStartedAt: new Date() },
    });
  }

  async markReady(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    const context = await this.requireBranch(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      select: {
        currentPreparationStationId: true,
        tableSession: { select: { closedAt: true } },
        roomSession: { select: { closedAt: true } },
        outsideOrder: { select: { closedAt: true } },
      },
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    const station = await this.prisma.preparationStation.findFirst({
      where: {
        id: item.currentPreparationStationId,
        branchId: context.branchId!,
      },
      select: { workflowMode: true },
    });
    const quickServe =
      normalizeWorkflowMode(station?.workflowMode) === 'QUICK_SERVE';
    const seatingClosed = Boolean(
      item.tableSession?.closedAt ||
        item.roomSession?.closedAt ||
        item.outsideOrder?.closedAt,
    );

    const result = await this.transition(
      userId,
      orderItemId,
      dto.expectedVersion,
      {
        from:
          quickServe || seatingClosed
            ? ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION']
            : ['IN_PREPARATION'],
        to: 'READY',
        extra: { readyAt: new Date() },
      },
    );
    void this.orderSlaQueue.cancelAllItemTimers(orderItemId);
    return result;
  }

  async listStationMenu(
    userId: string,
    stationId: string,
  ): Promise<StationMenuResponseDto> {
    const { context, station } = await this.requireStation(userId, stationId);
    const items = await this.prisma.menuItem.findMany({
      where: {
        tenantId: context.tenantId!,
        preparationStationId: station.id,
        status: 'ACTIVE',
      },
      include: {
        category: true,
        imageFile: true,
        overrides: {
          where: {
            branchId: context.branchId!,
            OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    return {
      stationId: station.id,
      stationName: station.name,
      directOrderEnabled: Boolean(station.directOrderEnabled),
      data: items.map((item) => {
        const override = item.overrides[0] ?? null;
        const remainingQty =
          override?.state === 'LIMITED' && override.remainingQty != null
            ? override.remainingQty
            : null;
        return {
          id: item.id,
          name: item.name,
          description: item.description,
          price: Number(item.currentPrice).toFixed(2),
          currencyCode: item.currencyCode,
          soldOut: item.soldOut || remainingQty === 0,
          remainingQty,
          availabilityState: override?.state ?? null,
          availabilityReason: override?.reason ?? null,
          imageKey: item.imageKey,
          imageUrl: item.imageFile?.path
            ? item.imageFile.path.replace(/\\/g, '/')
            : null,
          categoryName: item.category?.name ?? null,
        };
      }),
    };
  }

  async markStationItemSoldOut(
    userId: string,
    stationId: string,
    menuItemId: string,
    soldOut: boolean,
    reason?: string,
  ): Promise<StationMenuItemDto> {
    const { context, station } = await this.requireStation(userId, stationId);
    const item = await this.requireStationMenuItem(
      context,
      station.id,
      menuItemId,
    );

    if (soldOut) {
      await this.applySoldOutOverride(
        context,
        item.id,
        reason?.trim() || 'Marked sold out by station',
      );
    } else {
      await this.clearAvailabilityOverrides(context, item.id);
    }

    await this.notifyMenuAvailability(
      context,
      station,
      item.name,
      soldOut
        ? {
            title: `Sold out · ${item.name}`,
            body: `${station.name}: do not take new orders for ${item.name}`,
            soldOut: true,
            remainingQty: null,
            state: 'SOLD_OUT',
          }
        : {
            title: `Available again · ${item.name}`,
            body: `${station.name}: ${item.name} can be ordered again`,
            soldOut: false,
            remainingQty: null,
            state: 'AVAILABLE',
          },
      item.id,
    );

    return this.getStationMenuItemDto(context, station.id, item.id);
  }

  async setStationItemLimit(
    userId: string,
    stationId: string,
    menuItemId: string,
    dto: SetStationItemLimitDto,
  ): Promise<StationMenuItemDto> {
    const { context, station } = await this.requireStation(userId, stationId);
    const item = await this.requireStationMenuItem(
      context,
      station.id,
      menuItemId,
    );
    const qty = Math.max(0, Math.floor(dto.remainingQty));
    const reason =
      dto.reason?.trim() ||
      (qty === 0
        ? 'No more portions available'
        : `Only ${qty} portion${qty === 1 ? '' : 's'} left`);

    if (qty === 0) {
      await this.applySoldOutOverride(context, item.id, reason);
    } else {
      await this.applyLimitedOverride(context, item.id, qty, reason);
    }

    await this.notifyMenuAvailability(
      context,
      station,
      item.name,
      qty === 0
        ? {
            title: `Sold out · ${item.name}`,
            body: `${station.name}: ${reason}`,
            soldOut: true,
            remainingQty: 0,
            state: 'SOLD_OUT',
          }
        : {
            title: `Limited · ${item.name}`,
            body: `${station.name}: only ${qty} left — avoid over-ordering`,
            soldOut: false,
            remainingQty: qty,
            state: 'LIMITED',
          },
      item.id,
    );

    return this.getStationMenuItemDto(context, station.id, item.id);
  }

  async clearStationItemLimit(
    userId: string,
    stationId: string,
    menuItemId: string,
  ): Promise<StationMenuItemDto> {
    return this.markStationItemSoldOut(userId, stationId, menuItemId, false);
  }

  async reportCannotPrepare(
    userId: string,
    orderItemId: string,
    dto: ReportCannotPrepareDto,
  ): Promise<StationQueueItemDto> {
    const loaded = await this.loadForMutation(
      userId,
      orderItemId,
      dto.expectedVersion,
    );
    if (!ACTIVE_COOKING.includes(loaded.item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_ITEM_STATE',
        errors: { state: loaded.item.state },
      });
    }

    const reason = dto.reasonDetail?.trim() || 'Cannot prepare';
    const updated = await this.prisma.$transaction(async (tx) => {
      await lockSeat(tx, loaded.item);
      await tx.productionException.create({
        data: {
          tenantId: loaded.context.tenantId!,
          branchId: loaded.context.branchId!,
          orderItemId: loaded.item.id,
          stationId: loaded.item.currentPreparationStationId,
          reportedByMembershipId: loaded.context.staffMembershipId!,
          reasonCode: dto.reasonCode?.trim() || 'CANNOT_PREPARE',
          reasonDetail: reason,
          status: 'OPEN',
        },
      });
      const next = await tx.orderItem.update({
        where: { id: loaded.item.id },
        data: {
          state: 'CANNOT_PREPARE',
          version: { increment: 1 },
        },
        include: ticketInclude,
      });

      const hasChargedLine = await tx.billLine.findFirst({
        where: { orderItemId: next.id, chargeStatus: 'CHARGED' },
        select: { id: true },
      });
      if (hasChargedLine) {
        await cancelCharge(
          tx,
          next.id,
          loaded.context.staffMembershipId!,
          `Cannot prepare: ${reason}`,
        );
      }

      const now = new Date();
      if (next.tableSessionId) {
        const remaining = await tx.orderItem.count({
          where: {
            tableSessionId: next.tableSessionId,
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
        });
        if (remaining === 0) {
          await tx.billRequest.updateMany({
            where: {
              tableSessionId: next.tableSessionId,
              status: 'PENDING',
            },
            data: { status: 'CANCELLED', cancelledAt: now },
          });
          await tx.tableSession.updateMany({
            where: {
              id: next.tableSessionId,
              status: { in: ['ACTIVE_ORDER', 'BILL_REQUESTED'] },
            },
            data: {
              status: 'OPEN',
              billRequestedAt: null,
              version: { increment: 1 },
            },
          });
        }
      } else if (next.roomSessionId) {
        const remaining = await tx.orderItem.count({
          where: {
            roomSessionId: next.roomSessionId,
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
        });
        if (remaining === 0) {
          await tx.billRequest.updateMany({
            where: {
              roomSessionId: next.roomSessionId,
              status: 'PENDING',
            },
            data: { status: 'CANCELLED', cancelledAt: now },
          });
          await tx.roomSession.updateMany({
            where: {
              id: next.roomSessionId,
              status: { in: ['ACTIVE_ORDER', 'BILL_REQUESTED'] },
            },
            data: {
              status: 'OPEN',
              billRequestedAt: null,
              version: { increment: 1 },
            },
          });
        }
      } else if (next.outsideOrderId) {
        const remaining = await tx.orderItem.count({
          where: {
            outsideOrderId: next.outsideOrderId,
            cancelledAt: null,
            state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
          },
        });
        if (remaining === 0) {
          await tx.billRequest.updateMany({
            where: {
              outsideOrderId: next.outsideOrderId,
              status: 'PENDING',
            },
            data: { status: 'CANCELLED', cancelledAt: now },
          });
          await tx.outsideOrder.updateMany({
            where: {
              id: next.outsideOrderId,
              status: { in: ['ACTIVE_ORDER', 'BILL_REQUESTED'] },
            },
            data: {
              status: 'OPEN',
              version: { increment: 1 },
            },
          });
        }
      }

      return next;
    });

    const tableName = callPickupLabel(
      updated.tableSession,
      updated.roomSession,
    );
    await this.opsNotify.notify({
      type: OpsEventType.PRODUCTION_EXCEPTION,
      tenantId: loaded.context.tenantId!,
      branchId: loaded.context.branchId!,
      severity: 'URGENT',
      title: `Cannot prepare · ${tableName}`,
      body: `${updated.quantity}× ${updated.itemNameSnapshot} at ${updated.stationNameSnapshot}`,
      recipientMembershipId:
        updated.tableSession?.primaryWaiterMembershipId ??
        updated.roomSession?.primaryWaiterMembershipId ??
        undefined,
      rooms: [
        managerRoom(loaded.context.branchId!),
        stationRoom(updated.currentPreparationStationId),
      ],
      relatedEntityType: 'OrderItem',
      relatedEntityId: updated.id,
      payload: {
        orderItemId: updated.id,
        tableSessionId: updated.tableSessionId,
        stationId: updated.currentPreparationStationId,
        reason: dto.reasonDetail?.trim() || dto.reasonCode || 'CANNOT_PREPARE',
      },
    });

    void this.orderSlaQueue.cancelAllItemTimers(updated.id);

    if (dto.markSoldOut && updated.menuItemId) {
      const station = await this.prisma.preparationStation.findFirst({
        where: { id: updated.currentPreparationStationId },
      });
      if (station) {
        await this.applySoldOutOverride(
          loaded.context,
          updated.menuItemId,
          dto.reasonDetail?.trim() ||
            `Cannot prepare: ${updated.itemNameSnapshot}`,
        );
        await this.notifyMenuAvailability(
          loaded.context,
          station,
          updated.itemNameSnapshot,
          {
            title: `Sold out · ${updated.itemNameSnapshot}`,
            body: `${station.name}: do not take new orders for ${updated.itemNameSnapshot}`,
            soldOut: true,
            remainingQty: null,
            state: 'SOLD_OUT',
          },
          updated.menuItemId,
        );
      }
    }

    return toTicketDto(updated);
  }

  async revertCannotPrepare(
    userId: string,
    orderItemId: string,
    dto: ExpectedVersionDto,
  ): Promise<StationQueueItemDto> {
    const loaded = await this.loadForMutation(
      userId,
      orderItemId,
      dto.expectedVersion,
    );
    if (loaded.item.state !== 'CANNOT_PREPARE') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_ITEM_STATE',
        errors: { state: loaded.item.state },
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await lockSeat(tx, loaded.item);

      const parentTable = loaded.item.tableSessionId
        ? await tx.tableSession.findUnique({
            where: { id: loaded.item.tableSessionId },
            include: { bill: true },
          })
        : null;
      const parentRoom = loaded.item.roomSessionId
        ? await tx.roomSession.findUnique({
            where: { id: loaded.item.roomSessionId },
            include: { bill: true },
          })
        : null;
      const parentOutside = loaded.item.outsideOrderId
        ? await tx.outsideOrder.findUnique({
            where: { id: loaded.item.outsideOrderId },
            include: { bills: { take: 1 } },
          })
        : null;
      const parent = parentTable ?? parentRoom ?? parentOutside;
      if (
        !parent ||
        parent.closedAt ||
        ['CLOSED', 'PAID'].includes(parent.status)
      ) {
        throw new ConflictException({
          status: 409,
          code: 'SESSION_CLOSED',
          message: 'Cannot revert an item on a closed or paid session.',
        });
      }

      const existingBill =
        parentTable?.bill ?? parentRoom?.bill ?? parentOutside?.bills?.[0];
      if (existingBill) {
        const code = ['PAID', 'CLOSED'].includes(existingBill.status)
          ? 'BILL_ALREADY_PAID'
          : 'BILL_ALREADY_GENERATED';
        throw new ConflictException({
          status: 409,
          code,
          message:
            'A bill already exists for this order. Add a new item instead of reverting.',
        });
      }

      const now = new Date();
      await tx.productionException.updateMany({
        where: { orderItemId: loaded.item.id, status: 'OPEN' },
        data: {
          status: 'RESOLVED',
          resolutionType: 'CONTINUE',
          resolvedByMembershipId: loaded.context.staffMembershipId!,
          resolvedAt: now,
        },
      });

      const next = await tx.orderItem.update({
        where: { id: loaded.item.id },
        data: {
          state: 'IN_PREPARATION',
          version: { increment: 1 },
        },
        include: ticketInclude,
      });

      if (next.tableSessionId && parentTable?.status === 'OPEN') {
        await tx.tableSession.update({
          where: { id: next.tableSessionId },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      } else if (next.roomSessionId && parentRoom?.status === 'OPEN') {
        await tx.roomSession.update({
          where: { id: next.roomSessionId },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      } else if (next.outsideOrderId && parentOutside?.status === 'OPEN') {
        await tx.outsideOrder.update({
          where: { id: next.outsideOrderId },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      }

      return next;
    });

    const tableName = callPickupLabel(
      updated.tableSession,
      updated.roomSession,
    );
    await this.opsNotify.notify({
      type: OpsEventType.PRODUCTION_EXCEPTION,
      tenantId: loaded.context.tenantId!,
      branchId: loaded.context.branchId!,
      severity: 'ATTENTION',
      title: `Back in preparation · ${tableName}`,
      body: `${updated.quantity}× ${updated.itemNameSnapshot} at ${updated.stationNameSnapshot}`,
      recipientMembershipId:
        updated.tableSession?.primaryWaiterMembershipId ??
        updated.roomSession?.primaryWaiterMembershipId ??
        undefined,
      rooms: [
        managerRoom(loaded.context.branchId!),
        stationRoom(updated.currentPreparationStationId),
      ],
      relatedEntityType: 'OrderItem',
      relatedEntityId: updated.id,
      payload: {
        orderItemId: updated.id,
        tableSessionId: updated.tableSessionId,
        stationId: updated.currentPreparationStationId,
        reverted: true,
      },
    });

    // If this dish was marked sold out, make it available again for waiters.
    if (updated.menuItemId) {
      const station = await this.prisma.preparationStation.findFirst({
        where: { id: updated.currentPreparationStationId },
      });
      await this.clearAvailabilityOverrides(
        loaded.context,
        updated.menuItemId,
      );
      if (station) {
        await this.notifyMenuAvailability(
          loaded.context,
          station,
          updated.itemNameSnapshot,
          {
            title: `Available again · ${updated.itemNameSnapshot}`,
            body: `${station.name}: ${updated.itemNameSnapshot} can be ordered again`,
            soldOut: false,
            remainingQty: null,
            state: 'AVAILABLE',
          },
          updated.menuItemId,
        );
      }
    }

    return toTicketDto(updated);
  }

  private async requireStationMenuItem(
    context: AuthContextDto,
    stationId: string,
    menuItemId: string,
  ) {
    const item = await this.prisma.menuItem.findFirst({
      where: {
        id: menuItemId,
        tenantId: context.tenantId!,
        preparationStationId: stationId,
        status: 'ACTIVE',
      },
    });
    if (!item) {
      throw new NotFoundException('Menu item not found on this station.');
    }
    return item;
  }

  private async endOpenOverrides(
    tx: Prisma.TransactionClient,
    branchId: string,
    menuItemId: string,
  ) {
    await tx.itemAvailabilityOverride.updateMany({
      where: {
        branchId,
        menuItemId,
        OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
      },
      data: { endsAt: new Date() },
    });
  }

  private async applySoldOutOverride(
    context: AuthContextDto,
    menuItemId: string,
    reason: string,
  ) {
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await this.endOpenOverrides(tx, context.branchId!, menuItemId);
      await tx.itemAvailabilityOverride.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          menuItemId,
          state: 'SOLD_OUT',
          reason,
          remainingQty: null,
          initialQty: null,
          setByMembershipId: context.staffMembershipId!,
          startsAt: new Date(),
        },
      });
      await tx.menuItem.update({
        where: { id: menuItemId },
        data: { soldOut: true, version: { increment: 1 } },
      });
    });
  }

  private async applyLimitedOverride(
    context: AuthContextDto,
    menuItemId: string,
    qty: number,
    reason: string,
  ) {
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await this.endOpenOverrides(tx, context.branchId!, menuItemId);
      await tx.itemAvailabilityOverride.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          menuItemId,
          state: 'LIMITED',
          reason,
          remainingQty: qty,
          initialQty: qty,
          setByMembershipId: context.staffMembershipId!,
          startsAt: new Date(),
        },
      });
      await tx.menuItem.update({
        where: { id: menuItemId },
        data: { soldOut: false, version: { increment: 1 } },
      });
    });
  }

  private async clearAvailabilityOverrides(
    context: AuthContextDto,
    menuItemId: string,
  ) {
    await this.prisma.$transaction(async (tx) => {
      await this.endOpenOverrides(tx, context.branchId!, menuItemId);
      await tx.menuItem.update({
        where: { id: menuItemId },
        data: { soldOut: false, version: { increment: 1 } },
      });
    });
  }

  private async notifyMenuAvailability(
    context: AuthContextDto,
    station: { id: string; name: string },
    itemName: string,
    detail: {
      title: string;
      body: string;
      soldOut: boolean;
      remainingQty: number | null;
      state: string;
    },
    menuItemId: string,
  ) {
    await this.opsNotify.notifyWaiters({
      type: OpsEventType.MENU_ITEM_AVAILABILITY,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: detail.soldOut ? 'ATTENTION' : 'INFO',
      title: detail.title,
      body: detail.body,
      relatedEntityType: 'MenuItem',
      relatedEntityId: menuItemId,
      payload: {
        menuItemId,
        menuItemName: itemName,
        stationId: station.id,
        stationName: station.name,
        soldOut: detail.soldOut,
        remainingQty: detail.remainingQty,
        state: detail.state,
      },
    });
    this.opsNotify.broadcast({
      type: OpsEventType.MENU_ITEM_AVAILABILITY,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: detail.title,
      body: detail.body,
      rooms: [stationRoom(station.id), managerRoom(context.branchId!)],
      relatedEntityType: 'MenuItem',
      relatedEntityId: menuItemId,
      payload: {
        menuItemId,
        soldOut: detail.soldOut,
        remainingQty: detail.remainingQty,
        state: detail.state,
      },
    });
  }

  private async getStationMenuItemDto(
    context: AuthContextDto,
    stationId: string,
    menuItemId: string,
  ): Promise<StationMenuItemDto> {
    const item = await this.prisma.menuItem.findFirst({
      where: {
        id: menuItemId,
        tenantId: context.tenantId!,
        preparationStationId: stationId,
        status: 'ACTIVE',
      },
      include: {
        category: true,
        imageFile: true,
        overrides: {
          where: {
            branchId: context.branchId!,
            OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!item) {
      throw new NotFoundException('Menu item not found on this station.');
    }
    const override = item.overrides[0] ?? null;
    const remainingQty =
      override?.state === 'LIMITED' && override.remainingQty != null
        ? override.remainingQty
        : null;
    return {
      id: item.id,
      name: item.name,
      description: item.description,
      price: Number(item.currentPrice).toFixed(2),
      currencyCode: item.currencyCode,
      soldOut: item.soldOut || remainingQty === 0,
      remainingQty,
      availabilityState: override?.state ?? null,
      availabilityReason: override?.reason ?? null,
      imageKey: item.imageKey,
      imageUrl: item.imageFile?.path
        ? item.imageFile.path.replace(/\\/g, '/')
        : null,
      categoryName: item.category?.name ?? null,
    };
  }

  private async transition(
    userId: string,
    orderItemId: string,
    expectedVersion: number,
    spec: {
      from: string[];
      to: string;
      extra: Prisma.OrderItemUpdateInput;
    },
  ): Promise<StationQueueItemDto> {
    const loaded = await this.loadForMutation(
      userId,
      orderItemId,
      expectedVersion,
    );
    if (!spec.from.includes(loaded.item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_ITEM_STATE',
        errors: { state: loaded.item.state },
      });
    }
    const updated = await this.prisma.orderItem.update({
      where: { id: loaded.item.id },
      data: {
        ...spec.extra,
        state: spec.to,
        version: { increment: 1 },
      },
      include: ticketInclude,
    });

    await this.emitTicketTransition(loaded.context, updated, spec.to);

    return toTicketDto(updated);
  }

  private async emitTicketTransition(
    context: AuthContextDto,
    item: TicketRecord,
    toState: string,
  ) {
    const tableName = callPickupLabel(item.tableSession, item.roomSession);
    const stationId = item.currentPreparationStationId;
    const tableId =
      item.tableSession?.tableId ?? item.roomSession?.hotelRoomId ?? null;
    const waiterMembershipId =
      item.tableSession?.primaryWaiterMembershipId ??
      item.roomSession?.primaryWaiterMembershipId ??
      null;
    const basePayload = {
      orderItemId: item.id,
      tableSessionId: item.tableSessionId,
      tableId,
      stationId,
      state: toState,
      itemName: item.itemNameSnapshot,
      quantity: item.quantity,
      tableDisplayName: tableName,
    };

    // READY is a waiter pickup alert — never fan out to the station that
    // just marked it (that was the old bug: kitchen notified itself).
    if (toState === 'READY') {
      this.opsNotify.broadcast({
        type: OpsEventType.TICKET_UPDATED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'INFO',
        title: `${item.itemNameSnapshot} → READY`,
        body: tableName,
        rooms: [managerRoom(context.branchId!)],
        relatedEntityType: 'OrderItem',
        relatedEntityId: item.id,
        payload: basePayload,
      });

      this.opsNotify.broadcast({
        type: OpsEventType.ITEM_READY,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `Ready · ${tableName}`,
        body: `${item.quantity}× ${item.itemNameSnapshot} from ${item.stationNameSnapshot}`,
        rooms: [branchRoom(context.branchId!)],
        relatedEntityType: 'OrderItem',
        relatedEntityId: item.id,
        payload: basePayload,
      });

      await this.opsNotify.notify({
        type: OpsEventType.ITEM_READY,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'ATTENTION',
        title: `Ready · ${tableName}`,
        body: `${item.quantity}× ${item.itemNameSnapshot} from ${item.stationNameSnapshot}`,
        recipientMembershipId: waiterMembershipId,
        relatedEntityType: 'OrderItem',
        relatedEntityId: item.id,
        payload: basePayload,
      });
      return;
    }

    this.opsNotify.broadcast({
      type: OpsEventType.TICKET_UPDATED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'INFO',
      title: `${item.itemNameSnapshot} → ${toState}`,
      body: tableName,
      rooms: [
        stationRoom(stationId),
        managerRoom(context.branchId!),
        branchRoom(context.branchId!),
      ],
      relatedEntityType: 'OrderItem',
      relatedEntityId: item.id,
      payload: basePayload,
    });
  }

  private async loadForMutation(
    userId: string,
    orderItemId: string,
    expectedVersion: number,
  ) {
    const context = await this.requireBranch(userId);
    if (!context.staffMembershipId) {
      throw new ForbiddenException(
        'No restaurant membership for this account.',
      );
    }
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      include: ticketInclude,
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    await this.requireStation(userId, item.currentPreparationStationId);
    if (item.version !== expectedVersion) {
      throw new ConflictException({
        status: 409,
        errors: { version: 'stale' },
        expectedVersion: item.version,
      });
    }
    return { context, item };
  }

  // ─── DIRECT STATION COUNTER ORDERS ───────────────────────────────────────

  async getDirectOrderContext(userId: string, stationId: string) {
    const required = await this.requireStation(userId, stationId);
    const station = required.station;
    const context = await resolveStationDirectOrderShift(
      this.prisma,
      required.context,
      {
        directOrderEnabled: Boolean(station.directOrderEnabled),
        require: false,
      },
    );
    const today = businessDateUtc();

    const waiterWhere = this.activeWaiterShiftWhere(
      context.tenantId!,
      context.branchId!,
    );
    const [menuItems, waiterShifts, outsideOrders] = await Promise.all([
      this.prisma.menuItem.findMany({
        where: {
          tenantId: context.tenantId!,
          preparationStationId: station.id,
          status: 'ACTIVE',
        },
        include: {
          category: { select: { id: true, name: true } },
          imageFile: { select: { path: true } },
          modifiers: {
            include: {
              group: {
                include: {
                  options: {
                    where: { status: 'ACTIVE' },
                    orderBy: { sortOrder: 'asc' },
                  },
                },
              },
            },
            orderBy: { sortOrder: 'asc' },
          },
          overrides: {
            where: {
              branchId: context.branchId!,
              OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
            },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.shiftSession.findMany({
        where: waiterWhere,
        include: {
          membership: {
            select: { id: true, employeeDisplayName: true },
          },
          role: { select: { code: true } },
        },
        orderBy: { clockInAt: 'desc' },
      }),
      this.prisma.outsideOrder.findMany({
        where: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          stationId: station.id,
          destinationType: 'BAR_COUNTER',
          OR: [{ closedAt: null }, { businessDate: today }],
        },
        include: {
          createdBy: { select: { id: true, employeeDisplayName: true } },
          orders: {
            include: {
              items: {
                include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
                orderBy: { confirmedAt: 'asc' },
              },
            },
            orderBy: { confirmedAt: 'asc' },
          },
          billRequests: {
            orderBy: { requestedAt: 'desc' },
            take: 1,
          },
          bills: {
            take: 1,
            include: {
              lines: { orderBy: { sortOrder: 'asc' } },
              tenant: {
                include: {
                  entitlements: { where: { entitlementKey: 'TENANT_PROFILE' } },
                },
              },
              branch: { select: { name: true } },
              generatedBy: { include: { user: { select: { displayName: true } } } },
              payments: {
                include: { receipt: { select: { fileId: true } } },
                orderBy: { initiatedAt: 'asc' },
              },
            },
          },
        },
        orderBy: { openedAt: 'desc' },
        take: 200,
      }),
    ]);

    const waitersByMembership = new Map<
      string,
      { membershipId: string; shiftSessionId: string; displayName: string; roleCode: string }
    >();
    for (const s of waiterShifts) {
      if (!waitersByMembership.has(s.staffMembershipId)) {
        waitersByMembership.set(s.staffMembershipId, {
          membershipId: s.staffMembershipId,
          shiftSessionId: s.id,
          displayName: s.membership.employeeDisplayName,
          roleCode: s.role?.code ?? 'WAITER',
        });
      }
    }

    return {
      station: {
        id: station.id,
        name: station.name,
        code: station.code,
        workflowMode: normalizeWorkflowMode(station.workflowMode),
        directOrderEnabled: Boolean(station.directOrderEnabled),
      },
      callerMembershipId: context.staffMembershipId ?? null,
      callerShiftSessionId: context.shiftSessionId ?? null,
      items: menuItems.map((item) => {
        const override = item.overrides[0] ?? null;
        const remainingQty =
          override?.state === 'LIMITED' && override.remainingQty != null
            ? override.remainingQty
            : null;
        return {
          id: item.id,
          name: item.name,
          description: item.description,
          price: money(item.currentPrice),
          currencyCode: item.currencyCode,
          soldOut: item.soldOut || override?.state === 'SOLD_OUT' || remainingQty === 0,
          remainingQty,
          categoryName: item.category?.name ?? null,
          imageUrl: item.imageFile?.path ? item.imageFile.path.replace(/\\/g, '/') : null,
          modifierGroups: item.modifiers
            .filter((a) => a.group.status === 'ACTIVE')
            .map((a) => ({
              id: a.group.id,
              name: a.group.name,
              required: a.requiredOverride ?? a.group.requiredDefault,
              minSelections: a.minSelectionsOverride ?? a.group.minSelections,
              maxSelections: a.maxSelectionsOverride ?? a.group.maxSelections,
              options: a.group.options.map((opt) => ({
                id: opt.id,
                name: opt.name,
                priceDelta: money(opt.priceDelta),
                currencyCode: opt.currencyCode,
              })),
            })),
        };
      }),
      waiters: Array.from(waitersByMembership.values()),
      orders: outsideOrders.map((row) => {
        const bill = row.bills[0] ?? null;
        const latestReq = row.billRequests[0] ?? null;
        const items = row.orders.flatMap((ord) =>
          ord.items.map((it) => {
            const modSum = it.modifiers.reduce(
              (acc, m) => acc + Number(m.priceDeltaSnapshot),
              0,
            );
            return {
              id: it.id,
              itemName: it.itemNameSnapshot,
              quantity: it.quantity,
              unitPrice: money(it.unitPriceSnapshot),
              lineTotal: money(
                (Number(it.unitPriceSnapshot) + modSum) * it.quantity,
              ),
              state: it.state,
              specialInstruction: it.specialInstruction,
              modifiers: it.modifiers.map((m) => m.optionNameSnapshot),
            };
          }),
        );
        const estimatedTotal = items.reduce(
          (sum, it) => sum + (it.state !== 'CANCELLED' ? Number(it.lineTotal) : 0),
          0,
        );
        const profileRow = bill?.tenant?.entitlements?.find(
          (e) => e.entitlementKey === 'TENANT_PROFILE',
        );
        const profile = (profileRow?.valueJson as Record<string, any>) || {};
        return {
          id: row.id,
          destinationName: row.destinationName,
          customerName: row.customerName,
          status: row.status,
          openedAt: row.openedAt,
          closedAt: row.closedAt,
          version: row.version,
          isSelfOwned: row.createdByMembershipId === context.staffMembershipId,
          assignedOwner: {
            membershipId: row.createdBy.id,
            displayName: row.createdBy.employeeDisplayName,
          },
          estimatedTotal: money(estimatedTotal),
          items,
          billRequest: latestReq
            ? {
                billRequestId: latestReq.id,
                status: latestReq.status,
                requestedAt: latestReq.requestedAt,
              }
            : null,
          bill: bill
            ? {
                billId: bill.id,
                tableSessionId: null,
                roomSessionId: null,
                outsideOrderId: row.id,
                billNumber: bill.billNumber,
                isVip: false,
                status: bill.status,
                currencyCode: bill.currencyCode,
                restaurantName: bill.tenant?.displayName,
                branchName: bill.branch?.name,
                address: profile.address ?? null,
                phone: profile.contactPhone ?? null,
                cashierName:
                  bill.generatedBy?.employeeDisplayName ||
                  bill.generatedBy?.user?.displayName ||
                  null,
                subtotal: money(bill.subtotalAmount),
                total: money(bill.totalAmount),
                amountPaid: money(bill.amountPaid),
                generatedAt: bill.generatedAt,
                paidAt: bill.paidAt,
                version: bill.version,
                lines: bill.lines.map((l) => ({
                  billLineId: l.id,
                  orderItemId: l.orderItemId,
                  itemName: l.itemNameSnapshot,
                  quantity: l.quantity,
                  unitPrice: money(l.unitPriceSnapshot),
                  lineTotal: money(l.lineTotal),
                  chargeStatus: l.chargeStatus,
                })),
                payments: bill.payments.map((p) => ({
                  paymentId: p.id,
                  method: p.method,
                  status: p.status,
                  amount: money(p.amount),
                  hasReceipt: Boolean(p.receipt?.fileId),
                  collectedAt: p.collectedAt,
                })),
              }
            : null,
        };
      }),
    };
  }

  async createDirectOrder(
    userId: string,
    stationId: string,
    dto: CreateStationDirectOrderDto,
  ) {
    const required = await this.requireStation(userId, stationId);
    const station = required.station;
    if (!station.directOrderEnabled) {
      throw new ForbiddenException({
        status: 403,
        code: 'STATION_DIRECT_ORDER_DISABLED',
        message: 'Direct counter ordering is not enabled for this station.',
      });
    }
    const context = await resolveStationDirectOrderShift(
      this.prisma,
      required.context,
      { directOrderEnabled: true, require: true },
    );
    if (!context.staffMembershipId || !context.shiftSessionId) {
      throw new ForbiddenException({
        status: 403,
        code: 'SHIFT_REQUIRED',
        message: 'You must clock in to an active shift before taking direct orders.',
        errors: { shift: 'SHIFT_REQUIRED' },
      });
    }

    const callerShift = await this.prisma.shiftSession.findUnique({
      where: { id: context.shiftSessionId },
    });
    if (!callerShift) {
      throw new NotFoundException('Shift session not found.');
    }
    await this.dailyClose.assertBusinessDayNotLocked(
      context.branchId!,
      callerShift.businessDate,
    );

    let ownerMembershipId = context.staffMembershipId;
    let ownerShiftSessionId = context.shiftSessionId;

    if (dto.assignedWaiterMembershipId) {
      const waiterShift = await this.prisma.shiftSession.findFirst({
        where: {
          ...this.activeWaiterShiftWhere(context.tenantId!, context.branchId!),
          staffMembershipId: dto.assignedWaiterMembershipId,
        },
        orderBy: { clockInAt: 'desc' },
      });
      if (!waiterShift) {
        throw new BadRequestException(
          'Selected waiter is not currently clocked in on an active shift.',
        );
      }
      ownerMembershipId = waiterShift.staffMembershipId;
      ownerShiftSessionId = waiterShift.id;
    }

    const menuItemIds = [...new Set(dto.items.map((l) => l.menuItemId))];
    const menuItems = await this.prisma.menuItem.findMany({
      where: {
        id: { in: menuItemIds },
        tenantId: context.tenantId!,
        preparationStationId: station.id,
      },
      include: {
        modifiers: { include: { group: { include: { options: true } } } },
        overrides: {
          where: {
            branchId: context.branchId!,
            OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });
    const menuById = new Map(menuItems.map((m) => [m.id, m]));

    const requestedByItem = new Map<string, number>();
    for (const line of dto.items) {
      requestedByItem.set(
        line.menuItemId,
        (requestedByItem.get(line.menuItemId) ?? 0) + line.quantity,
      );
    }

    const prepared = dto.items.map((line, idx) => {
      const item = menuById.get(line.menuItemId);
      if (!item || item.status !== 'ACTIVE') {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'MENU_ITEM_NOT_IN_STATION',
          message: `Item #${idx + 1} is not active on ${station.name}.`,
        });
      }
      const override = item.overrides[0] ?? null;
      const remainingQty =
        override?.state === 'LIMITED' && override.remainingQty != null
          ? override.remainingQty
          : null;
      if (
        item.soldOut ||
        override?.state === 'SOLD_OUT' ||
        remainingQty === 0
      ) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'MENU_ITEM_SOLD_OUT',
          message: `${item.name} is sold out.`,
        });
      }
      if (
        remainingQty != null &&
        (requestedByItem.get(item.id) ?? 0) > remainingQty
      ) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'MENU_ITEM_LIMIT_EXCEEDED',
          message: `Only ${remainingQty} left for ${item.name}.`,
        });
      }

      const optionIds = [...new Set(line.modifierOptionIds ?? [])];
      const selected: Array<{
        groupId: string;
        groupName: string;
        optionId: string;
        optionName: string;
        priceDelta: Prisma.Decimal;
        currencyCode: string;
      }> = [];
      for (const optionId of optionIds) {
        const assignment = item.modifiers.find((entry) =>
          entry.group.options.some((o) => o.id === optionId),
        );
        const option = assignment?.group.options.find((o) => o.id === optionId);
        if (!assignment || !option || option.status !== 'ACTIVE') {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'MODIFIER_OPTION_INVALID',
          });
        }
        selected.push({
          groupId: assignment.group.id,
          groupName: assignment.group.name,
          optionId: option.id,
          optionName: option.name,
          priceDelta: option.priceDelta,
          currencyCode: option.currencyCode,
        });
      }
      for (const assignment of item.modifiers) {
        if (assignment.group.status !== 'ACTIVE') continue;
        const min =
          assignment.minSelectionsOverride ?? assignment.group.minSelections;
        const max =
          assignment.maxSelectionsOverride ?? assignment.group.maxSelections;
        const required =
          assignment.requiredOverride ?? assignment.group.requiredDefault;
        const count = selected.filter(
          (e) => e.groupId === assignment.group.id,
        ).length;
        if (count > max || count < min || (required && count === 0)) {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'REQUIRED_MODIFIER_MISSING',
            message: `Please select required modifier for ${item.name}.`,
          });
        }
      }
      return { line, item, selected };
    });

    const sendToPrepQueue = dto.sendToPrepQueue === true;
    const branchSettings = sendToPrepQueue
      ? await this.prisma.branchSettings.findUnique({
          where: { branchId: context.branchId! },
        })
      : null;
    const rushBuffer =
      branchSettings?.rushModeEnabled && branchSettings.rushModeBufferMinutes > 0
        ? branchSettings.rushModeBufferMinutes
        : 0;

    const now = new Date();
    const label =
      dto.customerLabel?.trim() ||
      dto.customerName?.trim() ||
      `${station.name} Counter`;

    const created = await this.prisma.$transaction(async (tx) => {
      let outsideOrder;
      if (dto.outsideOrderId) {
        const existing = await tx.outsideOrder.findFirst({
          where: {
            id: dto.outsideOrderId,
            branchId: context.branchId!,
            stationId: station.id,
          },
          include: { bills: { take: 1 } },
        });
        if (!existing) {
          throw new NotFoundException('Counter order not found.');
        }
        if (existing.closedAt || existing.status === 'CLOSED') {
          throw new UnprocessableEntityException({
            status: 422,
            code: 'ORDER_CLOSED',
            message: 'This counter order is already closed.',
          });
        }
        if (existing.bills.length > 0) {
          throw new ConflictException({
            status: 409,
            code: 'BILL_ALREADY_EXISTS',
            message: 'A bill has already been generated for this order.',
          });
        }
        outsideOrder = await tx.outsideOrder.update({
          where: { id: existing.id },
          data: { status: 'ACTIVE_ORDER', version: { increment: 1 } },
        });
      } else {
        outsideOrder = await tx.outsideOrder.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            stationId: station.id,
            businessDate: callerShift.businessDate,
            destinationType: 'BAR_COUNTER',
            destinationName: label,
            customerName: dto.customerName?.trim() || null,
            createdByMembershipId: ownerMembershipId,
            waiterShiftSessionId: ownerShiftSessionId,
            requiresMaterialReturn: false,
            status: 'ACTIVE_ORDER',
          },
        });
      }

      const order = await tx.order.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          businessDate: outsideOrder.businessDate,
          outsideOrderId: outsideOrder.id,
          createdByWaiterMembershipId: context.staffMembershipId!,
          waiterShiftSessionId: context.shiftSessionId!,
          status: 'CONFIRMED',
          confirmedAt: now,
          items: {
            create: prepared.map(({ line, item, selected }) => ({
              tenantId: context.tenantId!,
              branchId: context.branchId!,
              businessDate: outsideOrder.businessDate,
              outsideOrderId: outsideOrder.id,
              menuItemId: item.id,
              itemNameSnapshot: item.name,
              unitPriceSnapshot: item.currentPrice,
              currencyCode: item.currencyCode,
              quantity: line.quantity,
              originalPreparationStationId: station.id,
              currentPreparationStationId: station.id,
              stationNameSnapshot: station.name,
              expectedPrepMinutesSnapshot:
                (item.expectedPrepMinutes ?? 10) + rushBuffer,
              specialInstruction: line.specialInstruction?.trim() || null,
              state: sendToPrepQueue ? 'QUEUED' : 'SERVED',
              confirmedAt: now,
              queuedAt: now,
              ...(sendToPrepQueue
                ? {}
                : {
                    acknowledgedAt: now,
                    preparationStartedAt: now,
                    readyAt: now,
                    servedAt: now,
                  }),
              modifiers: {
                create: selected.map((entry, sortOrder) => ({
                  tenantId: context.tenantId!,
                  modifierGroupId: entry.groupId,
                  modifierOptionId: entry.optionId,
                  groupNameSnapshot: entry.groupName,
                  optionNameSnapshot: entry.optionName,
                  priceDeltaSnapshot: entry.priceDelta,
                  currencyCode: entry.currencyCode,
                  sortOrder,
                })),
              },
            })),
          },
        },
        include: {
          items: {
            include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
          },
        },
      });

      for (const orderItem of order.items) {
        await this.inventory.depleteForOrderItem(
          tx,
          {
            id: orderItem.id,
            tenantId: orderItem.tenantId,
            branchId: orderItem.branchId,
            menuItemId: orderItem.menuItemId,
            quantity: orderItem.quantity,
          },
          context.staffMembershipId,
        );
      }

      for (const [menuItemId, qty] of requestedByItem) {
        const menuItem = menuById.get(menuItemId);
        const override = menuItem?.overrides[0];
        if (!override || override.state !== 'LIMITED' || override.remainingQty == null) {
          continue;
        }
        const decremented = await tx.itemAvailabilityOverride.updateMany({
          where: {
            id: override.id,
            state: 'LIMITED',
            remainingQty: { gte: qty },
          },
          data: { remainingQty: { decrement: qty } },
        });
        if (decremented.count !== 1) {
          throw new ConflictException({
            status: 409,
            code: 'MENU_ITEM_LIMIT_EXCEEDED',
          });
        }
        const updatedOverride = await tx.itemAvailabilityOverride.findUnique({
          where: { id: override.id },
        });
        if ((updatedOverride?.remainingQty ?? 0) === 0) {
          await tx.menuItem.update({
            where: { id: menuItemId },
            data: { soldOut: true, version: { increment: 1 } },
          });
        }
      }

      return { outsideOrder, order };
    });

    if (sendToPrepQueue) {
      for (const item of created.order.items) {
        this.orderSlaQueue
          .scheduleItemTimers({
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            orderItemId: item.id,
            stationId: station.id,
            expectedPrepMinutes: item.expectedPrepMinutesSnapshot ?? 10,
            unacknowledgedMinutes: 3,
          })
          .catch(() => {});
      }
      this.opsNotify.broadcast({
        type: OpsEventType.TICKET_QUEUED,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        severity: 'INFO',
        title: `New counter ticket · ${created.outsideOrder.destinationName}`,
        body: created.order.items
          .map((i) => `${i.quantity}× ${i.itemNameSnapshot}`)
          .join(', '),
        rooms: [stationRoom(station.id)],
        relatedEntityType: 'OutsideOrder',
        relatedEntityId: created.outsideOrder.id,
      });
    }

    if (ownerMembershipId !== context.staffMembershipId) {
      await this.notifyWaiterAssignedOrder({
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        stationId: station.id,
        stationName: station.name,
        outsideOrderId: created.outsideOrder.id,
        destinationName: created.outsideOrder.destinationName,
        waiterMembershipId: ownerMembershipId,
        itemsSummary: created.order.items
          .map((i) => `${i.quantity}× ${i.itemNameSnapshot}`)
          .join(', '),
      });
    }

    return {
      outsideOrderId: created.outsideOrder.id,
      orderId: created.order.id,
      status: created.outsideOrder.status,
      version: created.outsideOrder.version,
      destinationName: created.outsideOrder.destinationName,
      assignedToWaiter: ownerMembershipId !== context.staffMembershipId,
    };
  }

  async assignDirectOrderToWaiter(
    userId: string,
    stationId: string,
    outsideOrderId: string,
    waiterMembershipId: string,
  ) {
    const { context, station } = await this.requireStation(userId, stationId);
    if (!station.directOrderEnabled) {
      throw new ForbiddenException({
        status: 403,
        code: 'STATION_DIRECT_ORDER_DISABLED',
        message: 'Direct counter ordering is not enabled for this station.',
      });
    }

    const [order, waiterShift] = await Promise.all([
      this.prisma.outsideOrder.findFirst({
        where: {
          id: outsideOrderId,
          branchId: context.branchId!,
          stationId: station.id,
        },
        include: {
          orders: {
            include: { items: true },
          },
          bills: true,
          billRequests: { where: { status: 'PENDING' } },
        },
      }),
      this.prisma.shiftSession.findFirst({
        where: {
          ...this.activeWaiterShiftWhere(context.tenantId!, context.branchId!),
          staffMembershipId: waiterMembershipId,
        },
        include: {
          membership: { select: { employeeDisplayName: true } },
        },
        orderBy: { clockInAt: 'desc' },
      }),
    ]);

    if (!order) {
      throw new NotFoundException('Counter order not found.');
    }
    if (!waiterShift) {
      throw new BadRequestException(
        'Selected waiter is not currently clocked in on an active shift.',
      );
    }
    if (order.status === 'CLOSED' || order.status === 'PAID' || order.closedAt) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_CLOSED',
        message: 'Paid or closed orders cannot be reassigned.',
      });
    }
    if (
      order.bills.some(
        (b) => b.status === 'PAID' || Number(b.amountPaid) > 0,
      )
    ) {
      throw new ConflictException({
        status: 409,
        code: 'PAYMENT_ALREADY_STARTED',
        message: 'Orders with recorded payments cannot be reassigned.',
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.outsideOrder.update({
        where: { id: order.id },
        data: {
          createdByMembershipId: waiterShift.staffMembershipId,
          waiterShiftSessionId: waiterShift.id,
          version: { increment: 1 },
        },
      });
      if (order.billRequests.length > 0) {
        await tx.billRequest.updateMany({
          where: {
            id: { in: order.billRequests.map((r) => r.id) },
            status: 'PENDING',
          },
          data: { requestedByMembershipId: waiterShift.staffMembershipId },
        });
      }
      return next;
    });

    const summary = order.orders
      .flatMap((o) => o.items)
      .filter((i) => !i.cancelledAt && i.state !== 'CANCELLED')
      .map((i) => `${i.quantity}× ${i.itemNameSnapshot}`)
      .join(', ');

    await this.notifyWaiterAssignedOrder({
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      stationId: station.id,
      stationName: station.name,
      outsideOrderId: order.id,
      destinationName: order.destinationName,
      waiterMembershipId: waiterShift.staffMembershipId,
      itemsSummary: summary || order.destinationName,
    });

    return {
      outsideOrderId: updated.id,
      version: updated.version,
      assignedWaiter: {
        membershipId: waiterShift.staffMembershipId,
        displayName: waiterShift.membership.employeeDisplayName,
      },
    };
  }

  private async notifyWaiterAssignedOrder(input: {
    tenantId: string;
    branchId: string;
    stationId: string;
    stationName: string;
    outsideOrderId: string;
    destinationName: string;
    waiterMembershipId: string;
    itemsSummary: string;
  }) {
    const notif = await this.prisma.notification.create({
      data: {
        tenantId: input.tenantId,
        branchId: input.branchId,
        recipientStaffMembershipId: input.waiterMembershipId,
        type: OpsEventType.OUTSIDE_ORDER_OPENED,
        severity: 'URGENT',
        title: `${input.stationName} order assigned · ${input.destinationName}`,
        body: `${input.itemsSummary}. Request bill & collect when ready.`,
        payloadJson: {
          outsideOrderId: input.outsideOrderId,
          stationId: input.stationId,
          stationName: input.stationName,
        },
      },
    });
    await this.opsNotify
      .notify({
        type: OpsEventType.OUTSIDE_ORDER_OPENED,
        tenantId: input.tenantId,
        branchId: input.branchId,
        severity: 'URGENT',
        title: `${input.stationName} order assigned · ${input.destinationName}`,
        body: `${input.itemsSummary}.`,
        recipientMembershipId: input.waiterMembershipId,
        notificationId: notif.id,
        rooms: [staffRoom(input.waiterMembershipId), branchRoom(input.branchId)],
        relatedEntityType: 'OutsideOrder',
        relatedEntityId: input.outsideOrderId,
        payload: {
          outsideOrderId: input.outsideOrderId,
          stationId: input.stationId,
        },
      })
      .catch(() => {});
  }

  ensureDirectOrderBill(
    userId: string,
    stationId: string,
    outsideOrderId: string,
  ) {
    return this.billing.ensureDirectStationBill(
      userId,
      stationId,
      outsideOrderId,
    );
  }

  private activeWaiterShiftWhere(
    tenantId: string,
    branchId: string,
  ): Prisma.ShiftSessionWhereInput {
    const waiterRoles = ['WAITER', 'DISPATCHER'];
    return {
      tenantId,
      branchId,
      clockOutAt: null,
      state: 'OPEN',
      membership: { status: 'ACTIVE' },
      OR: [
        { role: { code: { in: waiterRoles } } },
        {
          membership: {
            roleAssignments: {
              some: {
                status: 'ACTIVE',
                revokedAt: null,
                role: { code: { in: waiterRoles } },
              },
            },
          },
        },
      ],
    };
  }

  private async assertNotWaitingButcher(userId: string, orderItemId: string) {
    const context = await this.requireBranch(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      select: { state: true },
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    if (item.state === WAITING_BUTCHER) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'WAITING_BUTCHER',
        message:
          'Meat is still with the butcher. Wait until they mark it ready.',
      });
    }
  }

  private async requireBranch(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    return context;
  }

  private async requireStation(userId: string, stationId: string) {
    const context = await this.requireBranch(userId);
    const station = await this.prisma.preparationStation.findFirst({
      where: {
        id: stationId,
        branchId: context.branchId!,
      },
    });
    if (!station) {
      throw new NotFoundException('Station not found.');
    }
    if (station.status !== 'ACTIVE') {
      throw new ForbiddenException({
        status: 403,
        code: 'STATION_OFFLINE',
        message:
          'This station is offline. A manager must turn it back on before tickets can be worked.',
      });
    }
    this.assertStationQueueAccess(context, station.id);
    return { context, station };
  }

  private assertStationQueueAccess(
    context: AuthContextDto,
    stationId: string,
  ): void {
    if (this.casl.can(context, 'operate', 'Station')) {
      if (
        context.roleCode === 'STATION_OPERATOR' &&
        context.stationId !== stationId
      ) {
        throw new ForbiddenException('This is not your station.');
      }
      return;
    }
    this.casl.assertCan(
      context,
      'manage',
      'Station',
      'Station queue is for station staff.',
    );
  }

  private async requireManager(userId: string): Promise<AuthContextDto> {
    const context = await this.requireBranch(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Station',
      'Station management is for managers and admins.',
    );
    return context;
  }
}

function normalizeWorkflowMode(value?: string | null): StationWorkflowMode {
  if (value && (STATION_WORKFLOW_MODES as readonly string[]).includes(value)) {
    return value as StationWorkflowMode;
  }
  return 'FULL_PREP';
}

function slugify(text: string): string {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]+/g, '')
    .replace(/--+/g, '-');
}

function startOfLocalDay(
  date = new Date(),
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  return businessDateUtc(date, timeZone);
}

function localYmd(date: Date, timeZone = DEFAULT_BRANCH_TIMEZONE): string {
  if (date instanceof Date && !isNaN(date.getTime())) {
    return date.toISOString().slice(0, 10);
  }
  return calendarYmd(new Date(), timeZone);
}

function parseBusinessDate(
  raw?: string,
  timeZone = DEFAULT_BRANCH_TIMEZONE,
): Date {
  if (!raw) return businessDateUtc(new Date(), timeZone);
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(trimmed);
  if (!match) return businessDateUtc(new Date(), timeZone);
  const y = match[1];
  const m = match[2].padStart(2, '0');
  const d = match[3].padStart(2, '0');
  return new Date(`${y}-${m}-${d}T00:00:00.000Z`);
}

function addLocalDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

function resolveHistoryRange(
  periodRaw?: string,
  fromRaw?: string,
  toRaw?: string,
): {
  period: string;
  rangeStart: Date | null;
  rangeEnd: Date | null;
  periodLabel: string;
} {
  const today = businessDateUtc();
  const period = (periodRaw || 'today').toLowerCase();

  if (period === 'all') {
    return {
      period: 'all',
      rangeStart: null,
      rangeEnd: null,
      periodLabel: 'All time',
    };
  }

  if (period === 'yesterday') {
    const yesterday = addLocalDays(today, -1);
    return {
      period: 'yesterday',
      rangeStart: yesterday,
      rangeEnd: yesterday,
      periodLabel: 'Yesterday',
    };
  }

  if (period === 'custom' && fromRaw && toRaw) {
    const from = parseBusinessDate(fromRaw);
    const to = parseBusinessDate(toRaw);
    const rangeStart = from <= to ? from : to;
    const rangeEnd = from <= to ? to : from;
    return {
      period: 'custom',
      rangeStart,
      rangeEnd,
      periodLabel: `${localYmd(rangeStart)} → ${localYmd(rangeEnd)}`,
    };
  }

  if (period === 'week') {
    return {
      period: 'week',
      rangeStart: addLocalDays(today, -6),
      rangeEnd: today,
      periodLabel: 'Last 7 days',
    };
  }

  if (period === 'month') {
    return {
      period: 'month',
      rangeStart: addLocalDays(today, -29),
      rangeEnd: today,
      periodLabel: 'Last 30 days',
    };
  }

  if (period === 'quarter') {
    return {
      period: 'quarter',
      rangeStart: addLocalDays(today, -89),
      rangeEnd: today,
      periodLabel: 'Last 90 days',
    };
  }

  if (period === 'year') {
    const rangeStart = new Date(today.getFullYear(), 0, 1);
    return {
      period: 'year',
      rangeStart,
      rangeEnd: today,
      periodLabel: String(today.getFullYear()),
    };
  }

  return {
    period: 'today',
    rangeStart: today,
    rangeEnd: today,
    periodLabel: 'Today',
  };
}

const ticketInclude = {
  tableSession: {
    include: {
      table: true,
      primaryWaiter: true,
    },
  },
  roomSession: {
    include: {
      hotelRoom: true,
      primaryWaiter: true,
    },
  },
  outsideOrder: {
    include: {
      createdBy: true,
    },
  },
  assignedChef: {
    select: {
      id: true,
      employeeDisplayName: true,
    },
  },
  modifiers: { orderBy: { sortOrder: 'asc' as const } },
  productionExceptions: {
    where: { status: 'OPEN' },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
  },
} satisfies Prisma.OrderItemInclude;

type TicketRecord = Prisma.OrderItemGetPayload<{
  include: typeof ticketInclude;
}>;

function parseStates(raw?: string): string[] {
  if (!raw?.trim()) return DEFAULT_STATES;
  const states = raw
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  return states.length > 0 ? states : DEFAULT_STATES;
}

function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

function callPickupLabel(
  session: {
    sessionKind?: string | null;
    customerName?: string | null;
    table?: { displayName: string; displayNumber: string | null } | null;
  } | null,
  roomSession?: {
    hotelRoom?: { roomNumber: string } | null;
  } | null,
  outsideOrder?: {
    destinationName?: string;
    customerName?: string | null;
  } | null,
): string {
  if (outsideOrder?.destinationName) {
    return `Outside · ${outsideOrder.destinationName}`;
  }
  if (roomSession?.hotelRoom) {
    return `Room ${roomSession.hotelRoom.roomNumber}`;
  }
  if (!session) return 'Butchery · Unclaimed';
  if (session.sessionKind === 'CALL_PICKUP') {
    const name = session.customerName?.trim();
    return name ? `Call · ${name}` : 'Call pickup';
  }
  if (!session.table) return 'Seating';
  return (
    session.table.displayNumber ??
    session.table.displayName.replace(/^Table\s+/i, '')
  );
}

function toTicketDto(item: TicketRecord): StationQueueItemDto {
  const queuedAt = item.queuedAt ?? item.confirmedAt;
  const elapsedSeconds = Math.max(
    0,
    Math.floor((Date.now() - queuedAt.getTime()) / 1000),
  );
  const expectedPrepMinutes = item.expectedPrepMinutesSnapshot ?? 0;
  const pastPrep =
    ACTIVE_COOKING.includes(item.state) &&
    expectedPrepMinutes > 0 &&
    elapsedSeconds > expectedPrepMinutes * 60;
  const staleOpen =
    [...ACTIVE_COOKING, 'READY', 'CANNOT_PREPARE'].includes(item.state) &&
    elapsedSeconds >= STALE_EXCEPTION_SECONDS;
  const delayed = pastPrep || staleOpen;
  const exception = item.productionExceptions[0];
  const waiterMembershipId =
    item.tableSession?.primaryWaiterMembershipId ??
    item.roomSession?.primaryWaiterMembershipId ??
    item.outsideOrder?.createdByMembershipId ??
    '';
  const waiterName =
    item.tableSession?.primaryWaiter.employeeDisplayName ??
    item.roomSession?.primaryWaiter.employeeDisplayName ??
    item.outsideOrder?.createdBy.employeeDisplayName ??
    'Waiter';

  return {
    orderItemId: item.id,
    tableSessionId: item.tableSessionId,
    roomSessionId: item.roomSessionId,
    outsideOrderId: item.outsideOrderId,
    tableDisplayName: callPickupLabel(
      item.tableSession,
      item.roomSession,
      item.outsideOrder,
    ),
    itemName: item.itemNameSnapshot,
    quantity: item.quantity,
    unitPrice: money(item.unitPriceSnapshot),
    currencyCode: item.currencyCode,
    modifiers: item.modifiers.map((entry) => ({
      name: entry.optionNameSnapshot,
      priceDelta: money(entry.priceDeltaSnapshot),
    })),
    specialInstruction: item.specialInstruction,
    waiter: {
      membershipId: waiterMembershipId,
      displayName: waiterName,
    },
    state: item.state,
    queuedAt,
    expectedPrepMinutes,
    elapsedSeconds,
    delayed,
    version: item.version,
    exceptionReason: exception?.reasonDetail ?? exception?.reasonCode ?? null,
    assignedChefId: item.assignedChefMembershipId ?? null,
    assignedChefName: item.assignedChef?.employeeDisplayName ?? null,
    chefAssignedAt: item.chefAssignedAt ?? null,
  };
}
