import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import {
  CreateTableLocationDto,
  UpdateTableLocationDto,
} from '../../dto/floor-layout.dto';
import { AdminTableLocationResponseDto } from '../../dto/floor-layout-response.dto';
import { FloorLayoutAccessService } from '../access/floor-layout-access.service';
import { FloorLayoutReadsService } from '../reads/floor-layout-reads.service';

@Injectable()
export class FloorLayoutLocationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: FloorLayoutAccessService,
    private readonly reads: FloorLayoutReadsService,
  ) {}

  async createLocation(
    userId: string,
    dto: CreateTableLocationDto,
  ): Promise<AdminTableLocationResponseDto> {
    const context = await this.access.requireAdmin(userId);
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
      return { data: this.reads.toLocationDto(created) };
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
    const context = await this.access.requireAdmin(userId);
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
      return { data: this.reads.toLocationDto(updated) };
    } catch {
      throw new ConflictException({
        status: 409,
        errors: { name: 'duplicate' },
      });
    }
  }

  async deleteLocation(
    userId: string,
    locationId: string,
  ): Promise<{ success: boolean; message: string }> {
    const context = await this.access.requireAdmin(userId);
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
      const archiveSuffix = `__${existing.id.slice(0, 8)}`;
      const archivedName = `${existing.name.slice(0, 80 - archiveSuffix.length)}${archiveSuffix}`;
      const archivedCode = `${existing.code.slice(0, 40 - archiveSuffix.length)}${archiveSuffix}`;
      await tx.tableLocation.update({
        where: { id: existing.id },
        data: {
          archivedAt: now,
          status: 'INACTIVE',
          name: archivedName,
          code: archivedCode,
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
}
