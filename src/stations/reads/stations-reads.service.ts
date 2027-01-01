import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { StationsAccessService } from '../access/stations-access.service';
import {
  StationDetailResponseDto,
  StationHistoryResponseDto,
} from '../dto/station-detail.dto';
import {
  StationQueueItemDto,
  StationQueueResponseDto,
} from '../dto/station-queue-response.dto';
import {
  ACTIVE_COOKING,
  HISTORY_STATES,
  QUEUE_MAX_ITEMS,
  QUEUE_WINDOW_HOURS,
} from '../shared/stations-constants';
import {
  callPickupLabel,
  localYmd,
  normalizeWorkflowMode,
  parseStates,
  resolveHistoryRange,
  startOfLocalDay,
  ticketInclude,
  toTicketDto,
} from '../shared/stations-format';

@Injectable()
export class StationsReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StationsAccessService,
  ) {}

  async getStationDetail(
    userId: string,
    stationId: string,
  ): Promise<StationDetailResponseDto> {
    const context = await this.access.requireManager(userId);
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
    const context = await this.access.requireBranch(userId);
    const station = await this.prisma.preparationStation.findFirst({
      where: { id: stationId, branchId: context.branchId! },
    });
    if (!station) {
      throw new NotFoundException('Station not found.');
    }
    this.access.assertStationQueueAccess(context, station.id);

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
    const context = await this.access.requireBranch(userId);
    const station = await this.prisma.preparationStation.findFirst({
      where: {
        id: stationId,
        branchId: context.branchId!,
      },
    });
    if (!station) {
      throw new NotFoundException('Station not found.');
    }
    this.access.assertStationQueueAccess(context, station.id);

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

  async getItem(
    userId: string,
    orderItemId: string,
  ): Promise<StationQueueItemDto> {
    const context = await this.access.requireBranch(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
      include: ticketInclude,
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    if (!item.currentPreparationStationId) {
      throw new NotFoundException('Order item not found.');
    }
    await this.access.requireStation(userId, item.currentPreparationStationId);
    return toTicketDto(item);
  }
}
