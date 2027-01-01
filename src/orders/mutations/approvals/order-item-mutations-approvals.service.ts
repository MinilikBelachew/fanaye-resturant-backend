import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import {
  ApprovalDetailResponseDto,
  ApprovalHistoryResponseDto,
  ApprovalQueueItemDto,
  ApprovalQueueResponseDto,
} from '../../dto/order-item-mutation-response.dto';
import { OrderItemMutationsAccessService } from '../access/order-item-mutations-access.service';
import {
  ApprovalPeriod,
  approvalItemInclude,
} from '../shared/order-item-mutations.constants';

@Injectable()
export class OrderItemMutationsApprovalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrderItemMutationsAccessService,
  ) {}

  async listApprovals(userId: string): Promise<ApprovalQueueResponseDto> {
    const context = await this.access.requireApprover(userId);
    const [cancellations, changes] = await Promise.all([
      this.prisma.cancellationRequest.findMany({
        where: { branchId: context.branchId!, status: 'PENDING' },
        include: approvalItemInclude,
        orderBy: { requestedAt: 'asc' },
        take: 50,
      }),
      this.prisma.orderChangeRequest.findMany({
        where: { branchId: context.branchId!, status: 'PENDING' },
        include: approvalItemInclude,
        orderBy: { requestedAt: 'asc' },
        take: 50,
      }),
    ]);

    const data = [
      ...cancellations.map((row) => this.mapCancellationApproval(row)),
      ...changes.map((row) => this.mapChangeApproval(row)),
    ].sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime());

    return {
      data,
      summary: {
        pendingCount: data.length,
        cancellationCount: data.filter((r) => r.type === 'CANCELLATION').length,
        changeCount: data.filter((r) => r.type === 'CHANGE').length,
      },
    };
  }

  async getApprovalDetail(
    userId: string,
    typeRaw: string,
    requestId: string,
  ): Promise<ApprovalDetailResponseDto> {
    const context = await this.access.requireApprover(userId);
    const type = this.parseApprovalType(typeRaw);
    if (type === 'CANCELLATION') {
      const row = await this.prisma.cancellationRequest.findFirst({
        where: { id: requestId, branchId: context.branchId! },
        include: approvalItemInclude,
      });
      if (!row) throw new NotFoundException('Approval request not found.');
      return { data: this.mapCancellationApproval(row) };
    }

    const row = await this.prisma.orderChangeRequest.findFirst({
      where: { id: requestId, branchId: context.branchId! },
      include: approvalItemInclude,
    });
    if (!row) throw new NotFoundException('Approval request not found.');
    return { data: this.mapChangeApproval(row) };
  }

  async listApprovalHistory(
    userId: string,
    opts?: {
      period?: string;
      type?: string;
      q?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<ApprovalHistoryResponseDto> {
    const context = await this.access.requireApprover(userId);
    const period = this.parseApprovalPeriod(opts?.period);
    const { from, to } = this.approvalRangeFor(period);
    const typeFilter = this.parseApprovalTypeFilter(opts?.type);
    const q = opts?.q?.trim() || '';
    const page = Math.max(1, opts?.page ?? 1);
    const limit = Math.min(50, Math.max(1, opts?.limit ?? 20));

    const { slice, total } = await this.prisma.$transaction(
      async (tx) => {
        const scope = Prisma.sql`branch_id=${context.branchId}::uuid AND status<>'PENDING' AND requested_at BETWEEN ${from} AND ${to}`;
        const [result] = await tx.$queryRaw<
          Array<{ keys: string[]; total: number }>
        >(Prisma.sql`
        WITH requests AS (
          SELECT 'CANCELLATION' AS kind,id,order_item_id,requested_by_membership_id,requested_at,reason
          FROM cancellation_requests WHERE ${scope}
          UNION ALL
          SELECT 'CHANGE',id,order_item_id,requested_by_membership_id,requested_at,reason
          FROM order_change_requests WHERE ${scope}
        ), matched AS (
          SELECT r.kind||':'||r.id AS key,r.requested_at FROM requests r
          ${
            q
              ? Prisma.sql`
            JOIN order_items i ON i.id=r.order_item_id
            JOIN tenant_staff_memberships w ON w.id=r.requested_by_membership_id
            LEFT JOIN table_sessions s ON s.id=i.table_session_id
            LEFT JOIN dining_tables t ON t.id=s.table_id
            LEFT JOIN room_sessions rs ON rs.id=i.room_session_id
            LEFT JOIN hotel_rooms h ON h.id=rs.hotel_room_id`
              : Prisma.empty
          }
          WHERE true
          ${typeFilter !== 'ALL' ? Prisma.sql`AND r.kind=${typeFilter}` : Prisma.empty}
          ${
            q
              ? Prisma.sql`AND (
            strpos(lower(i.item_name_snapshot),lower(${q}))>0 OR
            strpos(lower(coalesce(t.display_name,'Room '||h.room_number,'Seating')),lower(${q}))>0 OR
            strpos(lower(w.employee_display_name),lower(${q}))>0 OR
            strpos(lower(i.station_name_snapshot),lower(${q}))>0 OR strpos(lower(r.reason),lower(${q}))>0
          )`
              : Prisma.empty
          }
        )
        SELECT count(*)::int total,ARRAY(SELECT key FROM matched ORDER BY requested_at DESC,key
          LIMIT ${limit} OFFSET ${(page - 1) * limit}) keys FROM matched`);
        const where = (kind: string) => ({
          branchId: context.branchId!,
          id: {
            in: result.keys
              .filter((k) => k.startsWith(kind + ':'))
              .map((k) => k.split(':')[1]),
          },
        });
        const cancellations = await tx.cancellationRequest.findMany({
          where: where('CANCELLATION'),
          include: approvalItemInclude,
        });
        const changes = await tx.orderChangeRequest.findMany({
          where: where('CHANGE'),
          include: approvalItemInclude,
        });
        const rows = [
          ...cancellations.map((row) => this.mapCancellationApproval(row)),
          ...changes.map((row) => this.mapChangeApproval(row)),
        ];
        const byKey = new Map(
          rows.map((row) => [row.type + ':' + row.requestId, row]),
        );
        return {
          slice: result.keys.map((key) => byKey.get(key)!),
          total: result.total,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      period,
      from: this.ymd(from),
      to: this.ymd(to),
      data: slice,
      pagination: { page, limit, total, totalPages },
    };
  }

  mapCancellationApproval(row: {
    id: string;
    orderItemId: string;
    reason: string;
    stateAtRequest: string;
    status: string;
    requestedAt: Date;
    decidedAt: Date | null;
    decisionReason: string | null;
    requestedBy: { employeeDisplayName: string };
    decidedBy: { employeeDisplayName: string } | null;
    orderItem: {
      orderId: string;
      itemNameSnapshot: string;
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal | number | string;
      currencyCode: string;
      state: string;
      version: number;
      specialInstruction: string | null;
      stationNameSnapshot: string;
      currentPreparationStationId: string | null;
      tableSession: {
        table: {
          id: string;
          displayName: string;
          displayNumber: string | null;
        };
      } | null;
      roomSession?: {
        hotelRoom: { id: string; roomNumber: string };
      } | null;
    };
  }): ApprovalQueueItemDto {
    const unit = new Prisma.Decimal(row.orderItem.unitPriceSnapshot);
    const line = unit.mul(row.orderItem.quantity);
    const table = row.orderItem.tableSession?.table;
    const room = row.orderItem.roomSession?.hotelRoom;
    return {
      type: 'CANCELLATION',
      requestId: row.id,
      orderItemId: row.orderItemId,
      orderId: row.orderItem.orderId,
      tableId: table?.id ?? room?.id ?? '',
      itemName: row.orderItem.itemNameSnapshot,
      quantity: row.orderItem.quantity,
      unitPrice: unit.toFixed(2),
      lineTotal: line.toFixed(2),
      currencyCode: row.orderItem.currencyCode,
      tableDisplayName:
        table?.displayName ?? (room ? `Room ${room.roomNumber}` : 'Seating'),
      tableDisplayNumber: table?.displayNumber ?? room?.roomNumber ?? null,
      stationName: row.orderItem.stationNameSnapshot,
      stationId: row.orderItem.currentPreparationStationId,
      itemState: row.orderItem.state,
      stateAtRequest: row.stateAtRequest,
      itemVersion: row.orderItem.version,
      status: row.status,
      reason: row.reason,
      specialInstruction: row.orderItem.specialInstruction,
      requestedChange: null,
      requestedByName: row.requestedBy.employeeDisplayName,
      requestedAt: row.requestedAt,
      decidedByName: row.decidedBy?.employeeDisplayName ?? null,
      decidedAt: row.decidedAt,
      decisionReason: row.decisionReason,
    };
  }

  mapChangeApproval(row: {
    id: string;
    orderItemId: string;
    reason: string | null;
    stateAtRequest: string;
    status: string;
    requestedAt: Date;
    decidedAt: Date | null;
    decisionReason: string | null;
    requestedChangeJson: Prisma.JsonValue;
    requestedBy: { employeeDisplayName: string };
    decidedBy: { employeeDisplayName: string } | null;
    orderItem: {
      orderId: string;
      itemNameSnapshot: string;
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal | number | string;
      currencyCode: string;
      state: string;
      version: number;
      specialInstruction: string | null;
      stationNameSnapshot: string;
      currentPreparationStationId: string | null;
      tableSession: {
        table: {
          id: string;
          displayName: string;
          displayNumber: string | null;
        };
      } | null;
      roomSession?: {
        hotelRoom: { id: string; roomNumber: string };
      } | null;
    };
  }): ApprovalQueueItemDto {
    const unit = new Prisma.Decimal(row.orderItem.unitPriceSnapshot);
    const line = unit.mul(row.orderItem.quantity);
    const table = row.orderItem.tableSession?.table;
    const room = row.orderItem.roomSession?.hotelRoom;
    return {
      type: 'CHANGE',
      requestId: row.id,
      orderItemId: row.orderItemId,
      orderId: row.orderItem.orderId,
      tableId: table?.id ?? room?.id ?? '',
      itemName: row.orderItem.itemNameSnapshot,
      quantity: row.orderItem.quantity,
      unitPrice: unit.toFixed(2),
      lineTotal: line.toFixed(2),
      currencyCode: row.orderItem.currencyCode,
      tableDisplayName:
        table?.displayName ?? (room ? `Room ${room.roomNumber}` : 'Seating'),
      tableDisplayNumber: table?.displayNumber ?? room?.roomNumber ?? null,
      stationName: row.orderItem.stationNameSnapshot,
      stationId: row.orderItem.currentPreparationStationId,
      itemState: row.orderItem.state,
      stateAtRequest: row.stateAtRequest,
      itemVersion: row.orderItem.version,
      status: row.status,
      reason: row.reason,
      specialInstruction: row.orderItem.specialInstruction,
      requestedChange:
        (row.requestedChangeJson as Record<string, unknown> | null) ?? null,
      requestedByName: row.requestedBy.employeeDisplayName,
      requestedAt: row.requestedAt,
      decidedByName: row.decidedBy?.employeeDisplayName ?? null,
      decidedAt: row.decidedAt,
      decisionReason: row.decisionReason,
    };
  }

  parseApprovalType(raw: string): 'CANCELLATION' | 'CHANGE' {
    const normalized = raw.trim().toUpperCase();
    if (normalized === 'CANCELLATION' || normalized === 'CANCEL') {
      return 'CANCELLATION';
    }
    if (normalized === 'CHANGE' || normalized === 'CHANGES') {
      return 'CHANGE';
    }
    throw new NotFoundException('Approval request not found.');
  }

  parseApprovalTypeFilter(
    raw?: string,
  ): 'CANCELLATION' | 'CHANGE' | 'ALL' {
    if (!raw) return 'ALL';
    const normalized = raw.trim().toUpperCase();
    if (normalized === 'CANCELLATION' || normalized === 'CANCEL') {
      return 'CANCELLATION';
    }
    if (normalized === 'CHANGE' || normalized === 'CHANGES') {
      return 'CHANGE';
    }
    return 'ALL';
  }

  parseApprovalPeriod(raw?: string): ApprovalPeriod {
    if (raw === 'week' || raw === 'month') return raw;
    return 'day';
  }

  approvalRangeFor(period: ApprovalPeriod): { from: Date; to: Date } {
    const now = new Date();
    const to = new Date(now);
    to.setHours(23, 59, 59, 999);
    const from = new Date(now);
    from.setHours(0, 0, 0, 0);
    if (period === 'week') {
      from.setDate(from.getDate() - 6);
    } else if (period === 'month') {
      from.setDate(1);
    }
    return { from, to };
  }

  ymd(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
}
