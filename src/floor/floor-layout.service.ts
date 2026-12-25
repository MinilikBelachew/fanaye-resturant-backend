import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import {
  BulkCreateDiningTablesDto,
  BulkDeleteDiningTablesDto,
  CreateDiningTableDto,
  CreateTableLocationDto,
  UpdateDiningTableDto,
  UpdateTableLocationDto,
} from './dto/floor-layout.dto';
import {
  AdminDiningTableResponseDto,
  AdminFloorLayoutResponseDto,
  AdminTableLocationResponseDto,
} from './dto/floor-layout-response.dto';
import {
  TableDetailResponseDto,
  TableVisitHistoryResponseDto,
} from './dto/table-detail.dto';
import { SiteService } from '../site/site.service';
import { FloorLayoutLocationsService } from './layout/locations/floor-layout-locations.service';
import { FloorLayoutReadsService } from './layout/reads/floor-layout-reads.service';
import { FloorLayoutTablesService } from './layout/tables/floor-layout-tables.service';

@Injectable()
export class FloorLayoutService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly sites: SiteService,
    private readonly reads: FloorLayoutReadsService,
    private readonly locations: FloorLayoutLocationsService,
    private readonly tables: FloorLayoutTablesService,
  ) {}

  async layout(
    userId: string,
    requestedShiftId?: string,
    requestedDayCode?: string,
  ): Promise<AdminFloorLayoutResponseDto> {
    return this.reads.layout(userId, requestedShiftId, requestedDayCode);
  }

  async createLocation(
    userId: string,
    dto: CreateTableLocationDto,
  ): Promise<AdminTableLocationResponseDto> {
    return this.locations.createLocation(userId, dto);
  }

  async updateLocation(
    userId: string,
    locationId: string,
    dto: UpdateTableLocationDto,
  ): Promise<AdminTableLocationResponseDto> {
    return this.locations.updateLocation(userId, locationId, dto);
  }

  async createTable(
    userId: string,
    dto: CreateDiningTableDto,
  ): Promise<AdminDiningTableResponseDto> {
    return this.tables.createTable(userId, dto);
  }

  async updateTable(
    userId: string,
    tableId: string,
    dto: UpdateDiningTableDto,
  ): Promise<AdminDiningTableResponseDto> {
    return this.tables.updateTable(userId, tableId, dto);
  }

  async getTableDetail(
    userId: string,
    tableId: string,
  ): Promise<TableDetailResponseDto> {
    return this.reads.getTableDetail(userId, tableId);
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
    return this.reads.listTableVisits(userId, tableId, opts);
  }

  async deleteTable(
    userId: string,
    tableId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.tables.deleteTable(userId, tableId);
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
    return this.tables.bulkCreateTables(userId, dto);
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
    return this.tables.bulkDeleteTables(userId, dto);
  }

  async deleteLocation(
    userId: string,
    locationId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.locations.deleteLocation(userId, locationId);
  }
}
