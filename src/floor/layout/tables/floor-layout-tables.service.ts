import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import {
  BulkCreateDiningTablesDto,
  BulkDeleteDiningTablesDto,
  CreateDiningTableDto,
  UpdateDiningTableDto,
} from '../../dto/floor-layout.dto';
import { AdminDiningTableResponseDto } from '../../dto/floor-layout-response.dto';
import { FloorLayoutAccessService } from '../access/floor-layout-access.service';
import { FloorLayoutReadsService } from '../reads/floor-layout-reads.service';
import { WEEKDAY_ORDER } from '../../staff-coverage/shared/staff-coverage-constants';

@Injectable()
export class FloorLayoutTablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: FloorLayoutAccessService,
    private readonly reads: FloorLayoutReadsService,
  ) {}

  async createTable(
    userId: string,
    dto: CreateDiningTableDto,
  ): Promise<AdminDiningTableResponseDto> {
    const context = await this.access.requireAdmin(userId);
    await this.access.requireLocation(context, dto.locationId);
    if (dto.assignedWaiterMembershipId) {
      await this.access.requireWaiter(context, dto.assignedWaiterMembershipId);
    }

    const displayNumber = dto.displayNumber.trim();
    if (!displayNumber) {
      throw new UnprocessableEntityException('Table number is required.');
    }
    const displayName = dto.displayName?.trim() || `Table ${displayNumber}`;
    await this.access.assertUniqueTableNumber(context.branchId!, displayNumber);
    await this.access.assertUniqueTableName(context.branchId!, displayName);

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

    return { data: this.reads.toTableDto(created) };
  }

  async updateTable(
    userId: string,
    tableId: string,
    dto: UpdateDiningTableDto,
  ): Promise<AdminDiningTableResponseDto> {
    const context = await this.access.requireAdmin(userId);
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
      await this.access.requireLocation(context, dto.locationId);
    }
    if (dto.assignedWaiterMembershipId) {
      await this.access.requireWaiter(context, dto.assignedWaiterMembershipId);
    }

    let nextNumber = existing.displayNumber;
    if (dto.displayNumber !== undefined) {
      const trimmed = dto.displayNumber.trim();
      if (!trimmed) {
        throw new UnprocessableEntityException('Table number is required.');
      }
      if (trimmed !== existing.displayNumber) {
        await this.access.assertUniqueTableNumber(
          context.branchId!,
          trimmed,
          existing.id,
        );
      }
      nextNumber = trimmed;
    }

    let nextName = existing.displayName;
    if (dto.displayName !== undefined) {
      const trimmedName = dto.displayName.trim();
      if (!trimmedName) {
        throw new UnprocessableEntityException('Table name cannot be empty.');
      }
      if (trimmedName.toLowerCase() !== existing.displayName.toLowerCase()) {
        await this.access.assertUniqueTableName(
          context.branchId!,
          trimmedName,
          existing.id,
        );
      }
      nextName = trimmedName;
    }

    const updated = await this.prisma.diningTable.update({
      where: { id: existing.id },
      data: {
        ...(dto.locationId !== undefined ? { locationId: dto.locationId } : {}),
        ...(dto.displayName !== undefined ? { displayName: nextName } : {}),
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

    return { data: this.reads.toTableDto(updated) };
  }

  async deleteTable(
    userId: string,
    tableId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.access.requireAdmin(userId);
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
    const context = await this.access.requireAdmin(userId);
    await this.access.requireLocation(context, dto.locationId);

    const prefix = (dto.prefix ?? '').trim();
    const start = dto.startNumber;
    const count = dto.count;
    const isVip = dto.isVip ?? false;

    const plannedNumbers: string[] = [];
    for (let i = 0; i < count; i += 1) {
      plannedNumbers.push(`${prefix}${start + i}`);
    }

    const planned = plannedNumbers.map((displayNumber) => ({
      displayNumber,
      displayName: `Table ${displayNumber}`,
    }));

    const existing = await this.prisma.diningTable.findMany({
      where: {
        branchId: context.branchId!,
        archivedAt: null,
      },
      select: { displayNumber: true, displayName: true },
    });
    const takenNumbers = new Set(
      existing.map((row) => row.displayNumber).filter(Boolean),
    );
    const takenNames = new Set(
      existing.map((row) => row.displayName.trim().toLowerCase()),
    );
    const toCreate = planned.filter(
      (entry) =>
        !takenNumbers.has(entry.displayNumber) &&
        !takenNames.has(entry.displayName.toLowerCase()),
    );
    const skippedNumbers = planned
      .filter(
        (entry) =>
          takenNumbers.has(entry.displayNumber) ||
          takenNames.has(entry.displayName.toLowerCase()),
      )
      .map((entry) => entry.displayNumber);

    if (toCreate.length === 0) {
      return {
        created: 0,
        skipped: skippedNumbers.length,
        skippedNumbers,
        message: `All ${skippedNumbers.length} tables already exist. Nothing created.`,
      };
    }

    const baseSort = await this.prisma.diningTable.count({
      where: { branchId: context.branchId!, archivedAt: null },
    });

    await this.prisma.diningTable.createMany({
      data: toCreate.map((entry, index) => ({
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        locationId: dto.locationId,
        displayName: entry.displayName,
        displayNumber: entry.displayNumber,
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
    const context = await this.access.requireAdmin(userId);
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

  /** Keep shift coverage in sync when manager assigns a permanent waiter. */
  async syncPermanentAssignmentToShifts(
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
        data: shifts.flatMap((shift) =>
          WEEKDAY_ORDER.map((dayCode) => ({
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            diningTableId,
            shiftDefinitionId: shift.id,
            dayCode,
            waiterMembershipId,
          })),
        ),
        skipDuplicates: true,
      });
    });
  }
}
