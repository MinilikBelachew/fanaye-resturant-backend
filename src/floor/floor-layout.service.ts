import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import {
  businessDateUtc,
  calendarYmd,
  DEFAULT_BRANCH_TIMEZONE,
} from '../common/business-date';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  BulkCreateDiningTablesDto,
  BulkDeleteDiningTablesDto,
  CreateDiningTableDto,
  CreateTableLocationDto,
  UpdateDiningTableDto,
  UpdateTableLocationDto,
} from './dto/floor-layout.dto';
import {
  AdminDiningTableDto,
  AdminDiningTableResponseDto,
  AdminFloorLayoutResponseDto,
  AdminTableLocationDto,
  AdminTableLocationResponseDto,
} from './dto/floor-layout-response.dto';
import {
  TableDetailResponseDto,
  TableKpiPeriodDto,
  TableVisitHistoryResponseDto,
} from './dto/table-detail.dto';
import { Prisma } from '@prisma/client';
import { SiteService } from '../site/site.service';

const ACTIVE_COOKING = ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'];
const READY_STATES = ['READY'];

@Injectable()
export class FloorLayoutService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly sites: SiteService,
  ) {}

  async layout(
    userId: string,
    requestedShiftId?: string,
    requestedDayCode?: string,
  ): Promise<AdminFloorLayoutResponseDto> {
    const context = await this.requireAdmin(userId);
    const [locations, waiters, shifts] = await Promise.all([
      this.prisma.tableLocation.findMany({
        where: {
          branchId: context.branchId!,
          archivedAt: null,
          status: 'ACTIVE',
        },
        include: {
          tables: {
            where: { archivedAt: null },
            include: { assignedWaiter: true },
            orderBy: [{ sortOrder: 'asc' }, { displayName: 'asc' }],
          },
        },
        orderBy: { sortOrder: 'asc' },
      }),
      this.listWaiters(context),
      this.prisma.shiftDefinition.findMany({
        where: { branchId: context.branchId!, status: 'ACTIVE' },
        orderBy: { startLocalTime: 'asc' },
      }),
    ]);

    let activeShiftId: string | null = null;
    if (shifts.length > 0) {
      const now = new Date();
      const minutes = now.getHours() * 60 + now.getMinutes();
      for (const shift of shifts) {
        const start =
          shift.startLocalTime.getUTCHours() * 60 +
          shift.startLocalTime.getUTCMinutes();
        const end =
          shift.endLocalTime.getUTCHours() * 60 +
          shift.endLocalTime.getUTCMinutes();
        const inWindow =
          start <= end
            ? minutes >= start && minutes < end
            : minutes >= start || minutes < end;
        if (inWindow) {
          activeShiftId = shift.id;
          break;
        }
      }
      if (!activeShiftId) {
        activeShiftId = shifts[0].id;
      }
    }

    const selectedShiftId =
      requestedShiftId !== undefined
        ? requestedShiftId === 'all'
          ? null
          : requestedShiftId
        : activeShiftId;

    const dayCodes = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const now = new Date();
    const effectiveDayCode = requestedDayCode || dayCodes[now.getDay()];

    let coverageMap: Map<string, { id: string; name: string }> | undefined;
    if (selectedShiftId) {
      const coverages = await this.prisma.diningTableShiftCoverage.findMany({
        where: {
          branchId: context.branchId!,
          shiftDefinitionId: selectedShiftId,
          ...(effectiveDayCode ? { dayCode: effectiveDayCode } : {}),
        },
        include: {
          waiter: true,
        },
      });
      coverageMap = new Map();
      for (const row of coverages) {
        coverageMap.set(row.diningTableId, {
          id: row.waiterMembershipId,
          name: row.waiter.employeeDisplayName,
        });
      }
    }

    return {
      data: locations.map((location) =>
        this.toLocationDto(location, coverageMap),
      ),
      waiters,
      shifts: shifts.map((s) => ({
        id: s.id,
        name: s.name,
        startLocalTime: formatTime(s.startLocalTime),
        endLocalTime: formatTime(s.endLocalTime),
      })),
      activeShiftId,
      selectedShiftId,
      selectedDayCode: effectiveDayCode,
    };
  }

  async createLocation(
    userId: string,
    dto: CreateTableLocationDto,
  ): Promise<AdminTableLocationResponseDto> {
    const context = await this.requireAdmin(userId);
    const name = dto.name.trim();
    if (!name) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { name: 'required' },
      });
    }
    const code =
      dto.code?.trim().toUpperCase().replace(/\s+/g, '_') ||
      name.toUpperCase().replace(/\s+/g, '_').slice(0, 40);
    const sortOrder =
      dto.sortOrder ??
      (await this.prisma.tableLocation.count({
        where: { branchId: context.branchId! },
      }));

    try {
      const created = await this.prisma.tableLocation.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          name,
          code,
          sortOrder,
          status: 'ACTIVE',
          isVip: dto.isVip ?? false,
        },
        include: {
          tables: {
            where: { archivedAt: null },
            include: { assignedWaiter: true },
            orderBy: { sortOrder: 'asc' },
          },
        },
      });
      return { data: this.toLocationDto(created) };
    } catch {
      throw new ConflictException({
        status: 409,
        errors: { name: 'duplicate' },
      });
    }
  }

  async updateLocation(
    userId: string,
    locationId: string,
    dto: UpdateTableLocationDto,
  ): Promise<AdminTableLocationResponseDto> {
    const context = await this.requireAdmin(userId);
    const existing = await this.prisma.tableLocation.findFirst({
      where: {
        id: locationId,
        branchId: context.branchId!,
        archivedAt: null,
      },
    });
    if (!existing) {
      throw new NotFoundException('Place not found.');
    }

    try {
      const updated = await this.prisma.tableLocation.update({
        where: { id: existing.id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.code !== undefined
            ? { code: dto.code.trim().toUpperCase().replace(/\s+/g, '_') }
            : {}),
          ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
          ...(dto.isVip !== undefined ? { isVip: dto.isVip } : {}),
        },
        include: {
          tables: {
            where: { archivedAt: null },
            include: { assignedWaiter: true },
            orderBy: { sortOrder: 'asc' },
          },
        },
      });
      return { data: this.toLocationDto(updated) };
    } catch {
      throw new ConflictException({
        status: 409,
        errors: { name: 'duplicate' },
      });
    }
  }

  async createTable(
    userId: string,
    dto: CreateDiningTableDto,
  ): Promise<AdminDiningTableResponseDto> {
    const context = await this.requireAdmin(userId);
    await this.requireLocation(context, dto.locationId);
    if (dto.assignedWaiterMembershipId) {
      await this.requireWaiter(context, dto.assignedWaiterMembershipId);
    }

    const displayNumber = dto.displayNumber.trim();
    if (!displayNumber) {
      throw new UnprocessableEntityException('Table number is required.');
    }
    await this.assertUniqueTableNumber(context.branchId!, displayNumber);

    const displayName = dto.displayName?.trim() || `Table ${displayNumber}`;

    const sortOrder =
      dto.sortOrder ??
      (await this.prisma.diningTable.count({
        where: { branchId: context.branchId!, archivedAt: null },
      }));

    const created = await this.prisma.diningTable.create({
      data: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        locationId: dto.locationId,
        displayName,
        displayNumber,
        assignedWaiterMembershipId: dto.assignedWaiterMembershipId ?? null,
        status: 'AVAILABLE',
        sortOrder,
        isVip: dto.isVip ?? false,
      },
      include: {
        location: true,
        assignedWaiter: true,
      },
    });

    if (dto.assignedWaiterMembershipId) {
      await this.syncPermanentAssignmentToShifts(
        context,
        created.id,
        dto.assignedWaiterMembershipId,
      );
    }

    return { data: this.toTableDto(created) };
  }

  async updateTable(
    userId: string,
    tableId: string,
    dto: UpdateDiningTableDto,
  ): Promise<AdminDiningTableResponseDto> {
    const context = await this.requireAdmin(userId);
    const existing = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        branchId: context.branchId!,
        archivedAt: null,
      },
    });
    if (!existing) {
      throw new NotFoundException('Table not found.');
    }

    if (dto.locationId) {
      await this.requireLocation(context, dto.locationId);
    }
    if (dto.assignedWaiterMembershipId) {
      await this.requireWaiter(context, dto.assignedWaiterMembershipId);
    }

    let nextNumber = existing.displayNumber;
    if (dto.displayNumber !== undefined) {
      const trimmed = dto.displayNumber.trim();
      if (!trimmed) {
        throw new UnprocessableEntityException('Table number is required.');
      }
      if (trimmed !== existing.displayNumber) {
        await this.assertUniqueTableNumber(
          context.branchId!,
          trimmed,
          existing.id,
        );
      }
      nextNumber = trimmed;
    }

    const updated = await this.prisma.diningTable.update({
      where: { id: existing.id },
      data: {
        ...(dto.locationId !== undefined ? { locationId: dto.locationId } : {}),
        ...(dto.displayName !== undefined
          ? { displayName: dto.displayName.trim() }
          : {}),
        ...(dto.displayNumber !== undefined
          ? { displayNumber: nextNumber }
          : {}),
        ...(dto.assignedWaiterMembershipId !== undefined
          ? { assignedWaiterMembershipId: dto.assignedWaiterMembershipId }
          : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.isVip !== undefined ? { isVip: dto.isVip } : {}),
        version: { increment: 1 },
      },
      include: {
        location: true,
        assignedWaiter: true,
      },
    });

    if (dto.assignedWaiterMembershipId !== undefined) {
      await this.syncPermanentAssignmentToShifts(
        context,
        updated.id,
        dto.assignedWaiterMembershipId,
      );
    }

    return { data: this.toTableDto(updated) };
  }

  async getTableDetail(
    userId: string,
    tableId: string,
  ): Promise<TableDetailResponseDto> {
    const context = await this.requireAdmin(userId);
    const table = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        branchId: context.branchId!,
        archivedAt: null,
      },
      include: {
        location: true,
        assignedWaiter: true,
      },
    });
    if (!table) {
      throw new NotFoundException('Table not found.');
    }

    const site = await this.sites.ensureSiteForTenant(context.tenantId!);
    const slug = site.slug;

    const openSession = await this.prisma.tableSession.findFirst({
      where: {
        tableId: table.id,
        closedAt: null,
        status: { not: 'CLOSED' },
      },
      include: {
        primaryWaiter: { select: { employeeDisplayName: true } },
        bill: {
          select: {
            billNumber: true,
            status: true,
            totalAmount: true,
            amountPaid: true,
            currencyCode: true,
          },
        },
      },
      orderBy: { openedAt: 'desc' },
    });

    let live: TableDetailResponseDto['live'] = null;
    if (openSession) {
      const items = await this.prisma.orderItem.findMany({
        where: {
          tableSessionId: openSession.id,
          cancelledAt: null,
        },
        select: {
          state: true,
          queuedAt: true,
          expectedPrepMinutesSnapshot: true,
        },
      });
      const now = Date.now();
      let cookingItemCount = 0;
      let readyItemCount = 0;
      let delayedItemCount = 0;
      for (const item of items) {
        if (READY_STATES.includes(item.state)) readyItemCount += 1;
        if (ACTIVE_COOKING.includes(item.state)) {
          cookingItemCount += 1;
          const started = item.queuedAt?.getTime() ?? now;
          const thresholdMin = item.expectedPrepMinutesSnapshot ?? 15;
          if (now - started > thresholdMin * 60_000) delayedItemCount += 1;
        }
      }
      live = {
        tableSessionId: openSession.id,
        sessionStatus: openSession.status,
        guestCount: openSession.guestCount,
        openedAt: openSession.openedAt.toISOString(),
        waiterName: openSession.primaryWaiter.employeeDisplayName,
        waiterMembershipId: openSession.primaryWaiterMembershipId,
        cookingItemCount,
        readyItemCount,
        delayedItemCount,
        openItemCount: items.length,
        billTotal:
          openSession.bill != null
            ? Number(openSession.bill.totalAmount)
            : null,
        amountPaid:
          openSession.bill != null ? Number(openSession.bill.amountPaid) : null,
        billStatus: openSession.bill?.status ?? null,
        billNumber: openSession.bill?.billNumber ?? null,
      };
    }

    const [kpisToday, kpisWeek] = await Promise.all([
      this.computeTableKpis(context.branchId!, table.id, 'today'),
      this.computeTableKpis(context.branchId!, table.id, 'week'),
    ]);

    return {
      id: table.id,
      displayName: table.displayName,
      displayNumber: table.displayNumber,
      locationId: table.locationId,
      locationName: table.location.name,
      status: table.status,
      tableStatus: openSession ? 'OCCUPIED' : table.status || 'AVAILABLE',
      assignedWaiterMembershipId: table.assignedWaiterMembershipId,
      assignedWaiterName: table.assignedWaiter?.employeeDisplayName ?? null,
      qrRelativeUrl: `/r/${slug}/t/${table.id}`,
      qrSlug: slug,
      live,
      kpisToday,
      kpisWeek,
      version: table.version,
    };
  }

  async listTableVisits(
    userId: string,
    tableId: string,
    opts?: {
      q?: string;
      period?: string;
      fromDate?: string;
      toDate?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<TableVisitHistoryResponseDto> {
    const context = await this.requireAdmin(userId);
    const table = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        branchId: context.branchId!,
        archivedAt: null,
      },
      select: { id: true },
    });
    if (!table) {
      throw new NotFoundException('Table not found.');
    }

    const { period, rangeStart, rangeEnd, periodLabel } = resolveTableRange(
      opts?.period,
      opts?.fromDate,
      opts?.toDate,
    );

    const page = Math.max(1, Number(opts?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(opts?.limit) || 20));
    const skip = (page - 1) * limit;
    const q = opts?.q?.trim();

    const where: Prisma.TableSessionWhereInput = {
      branchId: context.branchId!,
      tableId,
      closedAt: { not: null },
      businessDate: { gte: rangeStart, lte: rangeEnd },
      ...(q
        ? {
            OR: [
              {
                primaryWaiter: {
                  employeeDisplayName: {
                    contains: q,
                    mode: 'insensitive',
                  },
                },
              },
              {
                bill: {
                  billNumber: { contains: q, mode: 'insensitive' },
                },
              },
              {
                status: { contains: q, mode: 'insensitive' },
              },
            ],
          }
        : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.tableSession.count({ where }),
      this.prisma.tableSession.findMany({
        where,
        orderBy: [{ closedAt: 'desc' }, { openedAt: 'desc' }],
        skip,
        take: limit,
        include: {
          primaryWaiter: { select: { employeeDisplayName: true } },
          bill: {
            select: {
              billNumber: true,
              status: true,
              totalAmount: true,
              amountPaid: true,
              currencyCode: true,
            },
          },
          _count: {
            select: { orders: true, orderItems: true },
          },
        },
      }),
    ]);

    return {
      tableId,
      period,
      periodLabel,
      data: rows.map((row) => {
        const revenue = row.bill ? Number(row.bill.totalAmount) : 0;
        const amountPaid = row.bill ? Number(row.bill.amountPaid) : 0;
        let durationMinutes: number | null = null;
        if (row.closedAt) {
          durationMinutes = Math.max(
            0,
            Math.round(
              (row.closedAt.getTime() - row.openedAt.getTime()) / 60000,
            ),
          );
        }
        return {
          tableSessionId: row.id,
          status: row.status,
          businessDate: localYmd(row.businessDate),
          openedAt: row.openedAt.toISOString(),
          closedAt: row.closedAt?.toISOString() ?? null,
          guestCount: row.guestCount,
          waiterName: row.primaryWaiter.employeeDisplayName,
          billNumber: row.bill?.billNumber ?? null,
          billStatus: row.bill?.status ?? null,
          revenue,
          amountPaid,
          currencyCode: row.bill?.currencyCode ?? 'ETB',
          orderCount: row._count.orders,
          itemCount: row._count.orderItems,
          durationMinutes,
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  private async computeTableKpis(
    branchId: string,
    tableId: string,
    period: 'today' | 'week',
  ): Promise<TableKpiPeriodDto> {
    const { rangeStart, rangeEnd, periodLabel } = resolveTableRange(period);
    const sessions = await this.prisma.tableSession.findMany({
      where: {
        branchId,
        tableId,
        closedAt: { not: null },
        businessDate: { gte: rangeStart, lte: rangeEnd },
      },
      select: {
        guestCount: true,
        bill: {
          select: {
            totalAmount: true,
            amountPaid: true,
          },
        },
      },
    });

    const turns = sessions.length;
    let revenue = 0;
    let covers = 0;
    for (const s of sessions) {
      covers += s.guestCount ?? 0;
      if (s.bill) {
        const paid = Number(s.bill.amountPaid);
        const total = Number(s.bill.totalAmount);
        revenue += paid > 0 ? paid : total;
      }
    }
    revenue = roundMoney(revenue);
    const avgTicket = turns > 0 ? roundMoney(revenue / turns) : 0;

    return {
      period,
      periodLabel,
      turns,
      revenue,
      avgTicket,
      covers,
      currencyCode: 'ETB',
    };
  }

  async deleteTable(
    userId: string,
    tableId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.requireAdmin(userId);
    const existing = await this.prisma.diningTable.findFirst({
      where: {
        id: tableId,
        branchId: context.branchId!,
        archivedAt: null,
      },
    });
    if (!existing) {
      throw new NotFoundException('Table not found.');
    }

    const openSession = await this.prisma.tableSession.findFirst({
      where: {
        tableId: existing.id,
        status: { not: 'CLOSED' },
        closedAt: null,
      },
    });
    if (openSession) {
      throw new ConflictException({
        status: 409,
        code: 'TABLE_HAS_OPEN_SESSION',
        message: 'Close the open table session before deleting this table.',
      });
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.diningTableShiftCoverage.deleteMany({
        where: { diningTableId: existing.id },
      });
      await tx.diningTable.update({
        where: { id: existing.id },
        data: {
          archivedAt: now,
          status: 'INACTIVE',
          assignedWaiterMembershipId: null,
          version: { increment: 1 },
        },
      });
    });

    return {
      success: true,
      message: `"${existing.displayName}" removed from the floor.`,
    };
  }

  async bulkCreateTables(
    userId: string,
    dto: BulkCreateDiningTablesDto,
  ): Promise<{
    created: number;
    skipped: number;
    skippedNumbers: string[];
    message: string;
  }> {
    const context = await this.requireAdmin(userId);
    await this.requireLocation(context, dto.locationId);

    const prefix = (dto.prefix ?? '').trim();
    const start = dto.startNumber;
    const count = dto.count;
    const isVip = dto.isVip ?? false;

    const plannedNumbers: string[] = [];
    for (let i = 0; i < count; i += 1) {
      plannedNumbers.push(`${prefix}${start + i}`);
    }

    const existing = await this.prisma.diningTable.findMany({
      where: {
        branchId: context.branchId!,
        archivedAt: null,
        displayNumber: { in: plannedNumbers },
      },
      select: { displayNumber: true },
    });
    const taken = new Set(existing.map((row) => row.displayNumber));
    const toCreate = plannedNumbers.filter((num) => !taken.has(num));
    const skippedNumbers = plannedNumbers.filter((num) => taken.has(num));

    if (toCreate.length === 0) {
      return {
        created: 0,
        skipped: skippedNumbers.length,
        skippedNumbers,
        message: `All ${skippedNumbers.length} numbers already exist. Nothing created.`,
      };
    }

    const baseSort = await this.prisma.diningTable.count({
      where: { branchId: context.branchId!, archivedAt: null },
    });

    await this.prisma.diningTable.createMany({
      data: toCreate.map((displayNumber, index) => ({
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        locationId: dto.locationId,
        displayName: `Table ${displayNumber}`,
        displayNumber,
        status: 'AVAILABLE' as const,
        sortOrder: baseSort + index,
        isVip,
      })),
    });

    return {
      created: toCreate.length,
      skipped: skippedNumbers.length,
      skippedNumbers,
      message:
        skippedNumbers.length > 0
          ? `Created ${toCreate.length} tables; skipped ${skippedNumbers.length} existing numbers.`
          : `Created ${toCreate.length} tables.`,
    };
  }

  async bulkDeleteTables(
    userId: string,
    dto: BulkDeleteDiningTablesDto,
  ): Promise<{
    deleted: number;
    skipped: number;
    skippedItems: Array<{
      id: string;
      displayNumber: string;
      reason: string;
    }>;
    message: string;
  }> {
    const context = await this.requireAdmin(userId);
    const uniqueIds = [...new Set(dto.tableIds)];

    const tables = await this.prisma.diningTable.findMany({
      where: {
        id: { in: uniqueIds },
        branchId: context.branchId!,
        archivedAt: null,
      },
      select: {
        id: true,
        displayNumber: true,
        displayName: true,
      },
    });
    const foundIds = new Set(tables.map((t) => t.id));
    const skippedItems: Array<{
      id: string;
      displayNumber: string;
      reason: string;
    }> = [];

    for (const id of uniqueIds) {
      if (!foundIds.has(id)) {
        skippedItems.push({
          id,
          displayNumber: '',
          reason: 'Table not found.',
        });
      }
    }

    const openSessions = await this.prisma.tableSession.findMany({
      where: {
        tableId: { in: [...foundIds] },
        status: { not: 'CLOSED' },
        closedAt: null,
      },
      select: { tableId: true },
    });
    const blockedIds = new Set(openSessions.map((s) => s.tableId));

    const deletable = tables.filter((t) => {
      if (blockedIds.has(t.id)) {
        skippedItems.push({
          id: t.id,
          displayNumber: t.displayNumber ?? '',
          reason: 'Open session — close it first.',
        });
        return false;
      }
      return true;
    });

    if (deletable.length === 0) {
      return {
        deleted: 0,
        skipped: skippedItems.length,
        skippedItems,
        message: 'No tables deleted. Close open sessions first.',
      };
    }

    const now = new Date();
    const deletableIds = deletable.map((t) => t.id);
    await this.prisma.$transaction(async (tx) => {
      await tx.diningTableShiftCoverage.deleteMany({
        where: { diningTableId: { in: deletableIds } },
      });
      await tx.diningTable.updateMany({
        where: { id: { in: deletableIds } },
        data: {
          archivedAt: now,
          status: 'INACTIVE',
          assignedWaiterMembershipId: null,
        },
      });
    });

    return {
      deleted: deletable.length,
      skipped: skippedItems.length,
      skippedItems,
      message:
        skippedItems.length > 0
          ? `Deleted ${deletable.length} tables; skipped ${skippedItems.length}.`
          : `Deleted ${deletable.length} tables.`,
    };
  }

  async deleteLocation(
    userId: string,
    locationId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.requireAdmin(userId);
    const existing = await this.prisma.tableLocation.findFirst({
      where: {
        id: locationId,
        branchId: context.branchId!,
        archivedAt: null,
      },
      include: {
        tables: {
          where: { archivedAt: null },
          select: { id: true, displayName: true },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException('Place not found.');
    }

    const tableIds = existing.tables.map((t) => t.id);
    if (tableIds.length > 0) {
      const openSession = await this.prisma.tableSession.findFirst({
        where: {
          tableId: { in: tableIds },
          status: { not: 'CLOSED' },
          closedAt: null,
        },
      });
      if (openSession) {
        throw new ConflictException({
          status: 409,
          code: 'PLACE_HAS_OPEN_SESSION',
          message:
            'Close all open table sessions in this place before deleting it.',
        });
      }
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      if (tableIds.length > 0) {
        await tx.diningTableShiftCoverage.deleteMany({
          where: { diningTableId: { in: tableIds } },
        });
        await tx.diningTable.updateMany({
          where: { id: { in: tableIds } },
          data: {
            archivedAt: now,
            status: 'INACTIVE',
            assignedWaiterMembershipId: null,
          },
        });
      }
      await tx.tableLocation.update({
        where: { id: existing.id },
        data: {
          archivedAt: now,
          status: 'INACTIVE',
        },
      });
    });

    const tableCount = existing.tables.length;
    return {
      success: true,
      message:
        tableCount > 0
          ? `"${existing.name}" and ${tableCount} table${tableCount === 1 ? '' : 's'} removed.`
          : `"${existing.name}" removed.`,
    };
  }

  /** Keep shift coverage in sync when manager assigns a permanent waiter. */
  private async syncPermanentAssignmentToShifts(
    context: AuthContextDto,
    diningTableId: string,
    waiterMembershipId: string | null,
  ) {
    const shifts = await this.prisma.shiftDefinition.findMany({
      where: { branchId: context.branchId!, status: 'ACTIVE' },
      select: { id: true },
    });
    if (shifts.length === 0) return;

    await this.prisma.$transaction(async (tx) => {
      await tx.diningTableShiftCoverage.deleteMany({
        where: {
          branchId: context.branchId!,
          diningTableId,
        },
      });
      if (!waiterMembershipId) return;
      await tx.diningTableShiftCoverage.createMany({
        data: shifts.map((shift) => ({
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          diningTableId,
          shiftDefinitionId: shift.id,
          waiterMembershipId,
        })),
      });
    });
  }

  private async listWaiters(context: AuthContextDto) {
    const rows = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: {
            branchId: context.branchId!,
            status: 'ACTIVE',
          },
        },
        roleAssignments: {
          some: {
            status: 'ACTIVE',
            role: { code: 'WAITER' },
          },
        },
      },
      orderBy: { employeeDisplayName: 'asc' },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.employeeDisplayName,
    }));
  }

  private async assertUniqueTableNumber(
    branchId: string,
    displayNumber: string,
    excludeTableId?: string,
  ) {
    const clash = await this.prisma.diningTable.findFirst({
      where: {
        branchId,
        archivedAt: null,
        displayNumber,
        ...(excludeTableId ? { id: { not: excludeTableId } } : {}),
      },
      select: { id: true, displayName: true },
    });
    if (clash) {
      throw new ConflictException(
        `Table number "${displayNumber}" is already used by ${clash.displayName}.`,
      );
    }
  }

  private async requireLocation(context: AuthContextDto, locationId: string) {
    const location = await this.prisma.tableLocation.findFirst({
      where: {
        id: locationId,
        branchId: context.branchId!,
        archivedAt: null,
        status: 'ACTIVE',
      },
    });
    if (!location) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { locationId: 'invalid' },
      });
    }
    return location;
  }

  private async requireWaiter(context: AuthContextDto, membershipId: string) {
    const waiter = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: {
            branchId: context.branchId!,
            status: 'ACTIVE',
          },
        },
        roleAssignments: {
          some: {
            status: 'ACTIVE',
            role: { code: 'WAITER' },
          },
        },
      },
    });
    if (!waiter) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { assignedWaiterMembershipId: 'invalid' },
      });
    }
    return waiter;
  }

  private toLocationDto(
    location: {
      id: string;
      name: string;
      code: string;
      sortOrder: number;
      status: string;
      isVip: boolean;
      tables: Array<{
        id: string;
        locationId: string;
        displayName: string;
        displayNumber: string | null;
        status: string;
        sortOrder: number;
        isVip: boolean;
        assignedWaiterMembershipId: string | null;
        version: number;
        assignedWaiter: { employeeDisplayName: string } | null;
        location?: { name: string; isVip?: boolean };
      }>;
    },
    coverageMap?: Map<string, { id: string; name: string }>,
  ): AdminTableLocationDto {
    return {
      id: location.id,
      name: location.name,
      code: location.code,
      sortOrder: location.sortOrder,
      status: location.status,
      isVip: location.isVip,
      tables: location.tables.map((table) =>
        this.toTableDto(
          {
            ...table,
            location: { name: location.name, isVip: location.isVip },
          },
          coverageMap,
        ),
      ),
    };
  }

  private toTableDto(
    table: {
      id: string;
      locationId: string;
      displayName: string;
      displayNumber: string | null;
      status: string;
      sortOrder: number;
      isVip: boolean;
      assignedWaiterMembershipId: string | null;
      version: number;
      assignedWaiter: { employeeDisplayName: string } | null;
      location: { name: string; isVip?: boolean };
    },
    coverageMap?: Map<string, { id: string; name: string }>,
  ): AdminDiningTableDto {
    const placeVip = Boolean(table.location.isVip);
    let assignedWaiterMembershipId = table.assignedWaiterMembershipId;
    let assignedWaiterName = table.assignedWaiter?.employeeDisplayName ?? null;

    if (coverageMap) {
      const shiftCovered = coverageMap.get(table.id);
      if (shiftCovered) {
        assignedWaiterMembershipId = shiftCovered.id;
        assignedWaiterName = shiftCovered.name;
      } else {
        assignedWaiterMembershipId = null;
        assignedWaiterName = null;
      }
    }

    return {
      id: table.id,
      locationId: table.locationId,
      locationName: table.location.name,
      displayName: table.displayName,
      displayNumber: table.displayNumber,
      status: table.status,
      sortOrder: table.sortOrder,
      assignedWaiterMembershipId,
      assignedWaiterName,
      isVip: table.isVip,
      effectiveVip: table.isVip || placeVip,
      version: table.version,
    };
  }

  private async requireAdmin(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Floor',
      'Floor layout is for managers.',
    );
    return context;
  }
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

function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function resolveTableRange(
  periodRaw?: string,
  fromRaw?: string,
  toRaw?: string,
): {
  period: string;
  rangeStart: Date;
  rangeEnd: Date;
  periodLabel: string;
} {
  const today = businessDateUtc();
  const period = (periodRaw || 'today').toLowerCase();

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

  return {
    period: 'today',
    rangeStart: today,
    rangeEnd: today,
    periodLabel: 'Today',
  };
}

function formatTime(value: Date): string {
  const hours = value.getUTCHours().toString().padStart(2, '0');
  const minutes = value.getUTCMinutes().toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}
