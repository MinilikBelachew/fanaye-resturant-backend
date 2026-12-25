import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { OpsEventType } from '../../realtime/ops-events';
import {
  CreatePushDropDto,
  CreateSupplyRequestDto,
  CreateSupplyRequestV2Dto,
  DecideSupplyRequestDto,
  InventoryListQueryDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { InventoryTransfersService } from '../transfers/inventory-transfers.service';
import { pageOf } from '../inventory-page';
import { mergeTransferLines } from '../inventory-lines';
import { emitInventoryEvent } from '../inventory-notify';
import { roundQty, toBaseQty } from '../units';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventorySupplyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
    private readonly locations: InventoryLocationsService,
    private readonly transfers: InventoryTransfersService,
    private readonly opsNotify: OpsNotifyService,
  ) {}


  // ─── Supply requests (branch → main) ───────────────────────────────────────

  async listSupplyRequests(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['request', 'approve'],
    });
    const { page, limit, skip } = pageOf(query);
    const direction = (query.direction || 'all').toLowerCase();
    const main = await this.access.findMainWarehouse(ctx.tenantId!);

    const where: Prisma.InventorySupplyRequestWhereInput = {
      tenantId: ctx.tenantId!,
      ...(query.status ? { status: query.status } : {}),
    };

    if (direction === 'pending') {
      if (!(await this.access.hasCentralInventoryScope(ctx))) {
        where.id = '00000000-0000-0000-0000-000000000000';
      } else {
        where.status = query.status || {
          in: ['SUBMITTED', 'APPROVED', 'PREPARING'],
        };
        if (main) where.toLocationId = main.id;
      }
    } else if (direction === 'mine') {
      if (ctx.branchId) {
        where.fromLocation = {
          branchId: ctx.branchId,
          type: 'BRANCH_STORE',
        };
      } else {
        where.id = '00000000-0000-0000-0000-000000000000';
      }
    }

    const [total, rows] = await Promise.all([
      this.prisma.inventorySupplyRequest.count({ where }),
      this.prisma.inventorySupplyRequest.findMany({
        where,
        include: this.supplyInclude(),
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((r) => this.toSupplyDto(r)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }


  /** Branch asks main for stock (creates SUBMITTED request). */
  async createSupplyRequest(userId: string, dto: CreateSupplyRequestDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'request',
      message: 'Not allowed to request supply from the main warehouse.',
    });

    const main = await this.access.findMainWarehouse(ctx.tenantId!);
    if (!main) {
      throw new BadRequestException(
        'Enable a main warehouse before requesting supply.',
      );
    }

    let fromLocationId = dto.fromLocationId;
    if (!fromLocationId) {
      if (!ctx.branchId) {
        throw new BadRequestException(
          'Pass fromLocationId or use a branch-scoped account.',
        );
      }
      fromLocationId = (
        await this.locations.ensureDefaultLocation(ctx.tenantId!, ctx.branchId)
      ).id;
    }

    const from = await this.prisma.inventoryLocation.findFirst({
      where: {
        id: fromLocationId,
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
      },
    });
    if (!from || from.type !== 'BRANCH_STORE') {
      throw new BadRequestException(
        'Supply requests must come from a restaurant branch store.',
      );
    }

    const convertedLines = await Promise.all(
      dto.lines.map(async (l) => {
        const ingredient = await this.prisma.inventoryIngredient.findFirst({
          where: { id: l.ingredientId, tenantId: ctx.tenantId! },
        });
        if (!ingredient) {
          throw new NotFoundException(
            `Ingredient ${l.ingredientId} not found.`,
          );
        }
        const quantity = roundQty(
          await toBaseQty(
            this.prisma,
            ctx.tenantId!,
            l.quantity,
            l.unit,
            ingredient.unit,
            ingredient.name,
          ),
        );
        return {
          ingredientId: l.ingredientId,
          quantity,
          unit: l.unit?.trim() || ingredient.unit,
        };
      }),
    );
    const merged = mergeTransferLines(
      convertedLines.map((l) => ({
        ingredientId: l.ingredientId,
        quantity: l.quantity,
      })),
    );
    const unitByIngredient = new Map<string, string | null>();
    for (const line of merged) {
      const units = convertedLines
        .filter((l) => l.ingredientId === line.ingredientId)
        .map((l) => l.unit);
      const uniform = units.every((u) => u === units[0]);
      unitByIngredient.set(line.ingredientId, uniform ? units[0] : null);
    }

    const created = await this.prisma.inventorySupplyRequest.create({
      data: {
        tenantId: ctx.tenantId!,
        fromLocationId: from.id,
        toLocationId: main.id,
        status: 'SUBMITTED',
        note: dto.note?.trim() || null,
        requestedByMembershipId: ctx.staffMembershipId,
        submittedAt: new Date(),
        lines: {
          create: merged.map((line) => ({
            ingredientId: line.ingredientId,
            quantityRequested: dec(line.quantity),
            unit: unitByIngredient.get(line.ingredientId) ?? null,
          })),
        },
      },
      include: this.supplyInclude(),
    });

    const tenantSettings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: ctx.tenantId! },
    });
    let finalStatus = 'SUBMITTED';
    if (tenantSettings?.autoApproveSupplyRequests) {
      finalStatus = 'APPROVED';
      await this.prisma.inventorySupplyRequest.update({
        where: { id: created.id },
        data: {
          autoApprove: true,
          status: 'APPROVED',
          decisionNote: 'Auto-approved (Owner approval setting is OFF)',
        },
      });
      created.status = 'APPROVED';
    }

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      from.branchId,
      finalStatus === 'APPROVED'
        ? OpsEventType.INVENTORY_SUPPLY_REQUEST_APPROVED
        : OpsEventType.INVENTORY_SUPPLY_REQUEST_CREATED,
      finalStatus === 'APPROVED'
        ? `Supply request #${created.id.slice(0, 8)} ready for preparation`
        : `New supply request submitted from ${from.name}`,
      `Request for ${merged.length} items submitted by ${from.name}`,
      { supplyRequestId: created.id, status: finalStatus },
    );

    return { data: this.toSupplyDto(created) };
  }


  /**
   * Owner approves a request.
   * When Owner Approval setting is ON, only OWNER_ADMIN can approve!
   * Once approved, status moves to APPROVED, allowing the warehouse storekeeper to start preparing.
   */
  async approveSupplyRequest(
    userId: string,
    requestId: string,
    dto: DecideSupplyRequestDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'approve',
      message: 'Not allowed to approve supply requests.',
    });

    const tenantSettings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: ctx.tenantId! },
    });

    // When autoApproveSupplyRequests is false (Owner Approval setting is ON), ONLY OWNER_ADMIN can approve!
    if (
      !tenantSettings?.autoApproveSupplyRequests &&
      ctx.roleCode !== 'OWNER_ADMIN'
    ) {
      throw new ForbiddenException(
        'Only the restaurant owner can approve supply requests when Owner Approval is required.',
      );
    }
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can approve supply requests.',
    );

    const request = await this.prisma.inventorySupplyRequest.findFirst({
      where: { id: requestId, tenantId: ctx.tenantId! },
      include: this.supplyInclude(),
    });
    if (!request) {
      throw new NotFoundException('Supply request not found.');
    }
    if (request.status !== 'SUBMITTED') {
      throw new BadRequestException(
        `Only SUBMITTED requests can be approved (current: ${request.status}).`,
      );
    }

    const updated = await this.prisma.inventorySupplyRequest.update({
      where: { id: request.id },
      data: {
        status: 'APPROVED',
        decidedAt: new Date(),
        decidedByMembershipId: ctx.staffMembershipId,
        decisionNote: dto.decisionNote?.trim() || 'Approved by owner',
      },
      include: this.supplyInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      request.fromLocation.branchId,
      OpsEventType.INVENTORY_SUPPLY_REQUEST_APPROVED,
      'Supply request approved',
      `Supply request #${request.id.slice(0, 8)} was approved by owner. Central storekeeper can start preparing.`,
      { supplyRequestId: request.id, status: 'APPROVED' },
    );

    return { data: this.toSupplyDto(updated) };
  }


  /**
   * Owner rejects a request.
   * When Owner Approval setting is ON, only OWNER_ADMIN can reject.
   * A rejected request cannot move forward.
   */
  async rejectSupplyRequest(
    userId: string,
    requestId: string,
    dto: DecideSupplyRequestDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'approve',
      message: 'Not allowed to reject supply requests.',
    });

    const tenantSettings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: ctx.tenantId! },
    });

    if (
      !tenantSettings?.autoApproveSupplyRequests &&
      ctx.roleCode !== 'OWNER_ADMIN'
    ) {
      throw new ForbiddenException(
        'Only the restaurant owner can reject supply requests when Owner Approval is required.',
      );
    }
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can reject supply requests.',
    );

    const request = await this.prisma.inventorySupplyRequest.findFirst({
      where: { id: requestId, tenantId: ctx.tenantId! },
      include: this.supplyInclude(),
    });
    if (!request) {
      throw new NotFoundException('Supply request not found.');
    }
    if (request.status !== 'SUBMITTED' && request.status !== 'APPROVED') {
      throw new BadRequestException(
        `Only pending or approved requests can be rejected (current: ${request.status}).`,
      );
    }

    const updated = await this.prisma.inventorySupplyRequest.update({
      where: { id: request.id },
      data: {
        status: 'REJECTED',
        decidedAt: new Date(),
        decidedByMembershipId: ctx.staffMembershipId,
        decisionNote: dto.decisionNote?.trim() || 'Rejected by owner',
      },
      include: this.supplyInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      request.fromLocation.branchId,
      OpsEventType.INVENTORY_SUPPLY_REQUEST_REJECTED,
      'Supply request rejected',
      `Supply request #${request.id.slice(0, 8)} was rejected: ${dto.decisionNote || 'No reason specified'}`,
      { supplyRequestId: request.id, status: 'REJECTED' },
    );

    return { data: this.toSupplyDto(updated) };
  }


  /**
   * Central Storekeeper / Store Manager starts preparing the items.
   * When Owner Approval is ON, this requires request to be in APPROVED status.
   * When Owner Approval is OFF, storekeeper can start preparing directly.
   */
  async startPreparingSupplyRequest(userId: string, requestId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'initiate',
      message: 'Not allowed to prepare supply requests.',
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can prepare supply requests.',
    );

    const request = await this.prisma.inventorySupplyRequest.findFirst({
      where: { id: requestId, tenantId: ctx.tenantId! },
      include: this.supplyInclude(),
    });
    if (!request) {
      throw new NotFoundException('Supply request not found.');
    }

    const tenantSettings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: ctx.tenantId! },
    });
    const isOwnerApprovalOff = Boolean(
      tenantSettings?.autoApproveSupplyRequests,
    );

    const allowedStatuses = isOwnerApprovalOff
      ? ['SUBMITTED', 'APPROVED']
      : ['APPROVED'];

    if (!allowedStatuses.includes(request.status)) {
      throw new BadRequestException(
        `Cannot start preparing: request is ${request.status}. ${
          !isOwnerApprovalOff && request.status === 'SUBMITTED'
            ? 'Request must first be approved by the owner.'
            : ''
        }`,
      );
    }

    const updated = await this.prisma.inventorySupplyRequest.update({
      where: { id: request.id },
      data: {
        status: 'PREPARING',
      },
      include: this.supplyInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      request.fromLocation.branchId,
      OpsEventType.INVENTORY_SUPPLY_REQUEST_PREPARING,
      'Supply request is preparing',
      `Central warehouse has started preparing items for request #${request.id.slice(0, 8)}.`,
      { supplyRequestId: request.id, status: 'PREPARING' },
    );

    return { data: this.toSupplyDto(updated) };
  }


  /**
   * Central Storekeeper dispatches the prepared supply request.
   * Creates transfer, assigns driver (or direct handover), deducts warehouse stock,
   * sets status to FULFILLED and transfer status to IN_TRANSIT or SENT.
   */
  async dispatchSupplyRequest(
    userId: string,
    requestId: string,
    dto: DecideSupplyRequestDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'initiate',
      message: 'Not allowed to dispatch supply requests.',
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can dispatch supply requests.',
    );

    const request = await this.prisma.inventorySupplyRequest.findFirst({
      where: { id: requestId, tenantId: ctx.tenantId! },
      include: this.supplyInclude(),
    });
    if (!request) {
      throw new NotFoundException('Supply request not found.');
    }
    if (request.status !== 'PREPARING' && request.status !== 'APPROVED') {
      throw new BadRequestException(
        `Only PREPARING or APPROVED requests can be dispatched (current: ${request.status}).`,
      );
    }

    const tenantSettings = await this.prisma.tenantSettings.findUnique({
      where: { tenantId: ctx.tenantId! },
    });
    if (tenantSettings?.requireDriverForDispatch && !dto.driverId?.trim()) {
      throw new BadRequestException(
        'A driver is required for dispatch by restaurant policy.',
      );
    }

    // Dispatch broadcasts after linking the request and assigning the driver.
    const transferResult = await this.transfers.createAndSendTransfer(
      userId,
      {
        fromLocationId: request.toLocationId,
        toLocationId: request.fromLocationId,
        note:
          dto.decisionNote?.trim() ||
          request.note ||
          `Supply request ${request.id.slice(0, 8)}`,
        lines: request.lines.map((line) => ({
          ingredientId: line.ingredientId,
          quantity: num(line.quantityRequested),
        })),
      },
      false,
    );

    let driverId = dto.driverId?.trim() || null;
    let transferStatus = 'SENT';
    let dispatchedAt: Date | null = null;

    if (driverId) {
      const activeDriver = await this.prisma.driver.findFirst({
        where: { id: driverId, tenantId: ctx.tenantId!, status: 'ACTIVE' },
      });
      if (activeDriver) {
        dispatchedAt = new Date();
        transferStatus = dto.immediateTransit ? 'IN_TRANSIT' : 'SENT';
      } else {
        driverId = null;
      }
    }

    await this.prisma.inventoryTransfer.update({
      where: { id: transferResult.data.id },
      data: {
        supplyRequestId: request.id,
        ...(driverId ? { driverId, dispatchedAt, status: transferStatus } : {}),
      },
    });

    const updated = await this.prisma.inventorySupplyRequest.update({
      where: { id: request.id },
      data: {
        status: 'FULFILLED',
        decidedAt: request.decidedAt || new Date(),
        decidedByMembershipId:
          request.decidedByMembershipId || ctx.staffMembershipId,
        decisionNote: dto.decisionNote?.trim() || request.decisionNote,
      },
      include: this.supplyInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      request.fromLocation.branchId,
      OpsEventType.INVENTORY_SUPPLY_REQUEST_DISPATCHED,
      'Supply request dispatched',
      `Shipment for request #${request.id.slice(0, 8)} dispatched to ${request.fromLocation.name}.`,
      {
        supplyRequestId: request.id,
        transferId: transferResult.data.id,
        status: 'FULFILLED',
        transferStatus,
      },
    );

    return {
      data: this.toSupplyDto(updated),
      transfer: transferResult.data,
    };
  }


  supplyInclude() {
    return {
      fromLocation: {
        include: {
          branch: { select: { id: true, name: true, displayCode: true } },
        },
      },
      toLocation: {
        include: {
          branch: { select: { id: true, name: true, displayCode: true } },
        },
      },
      transfer: { select: { id: true, status: true } },
      lines: {
        include: {
          ingredient: {
            select: { id: true, name: true, unit: true, itemKind: true },
          },
        },
      },
    } as const;
  }


  toSupplyDto(row: {
    id: string;
    status: string;
    note: string | null;
    decisionNote: string | null;
    submittedAt: Date | null;
    decidedAt: Date | null;
    createdAt: Date;
    fromLocation: {
      id: string;
      code: string;
      name: string;
      type: string;
      branchId: string | null;
      branch?: {
        id: string;
        name: string;
        displayCode: string | null;
      } | null;
    };
    toLocation: {
      id: string;
      code: string;
      name: string;
      type: string;
      branchId: string | null;
      branch?: {
        id: string;
        name: string;
        displayCode: string | null;
      } | null;
    };
    transfer?: { id: string; status: string } | null;
    lines: Array<{
      id: string;
      ingredientId: string;
      quantityRequested: Prisma.Decimal;
      ingredient: {
        id: string;
        name: string;
        unit: string;
        itemKind: string;
      };
    }>;
  }) {
    return {
      id: row.id,
      status: row.status,
      note: row.note,
      decisionNote: row.decisionNote,
      submittedAt: row.submittedAt?.toISOString() ?? null,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      fromLocation: this.locations.toLocationDto(row.fromLocation),
      toLocation: this.locations.toLocationDto(row.toLocation),
      transfer: row.transfer
        ? { id: row.transfer.id, status: row.transfer.status }
        : null,
      lines: row.lines.map((line) => ({
        id: line.id,
        ingredientId: line.ingredientId,
        quantityRequested: num(line.quantityRequested),
        ingredient: {
          id: line.ingredient.id,
          name: line.ingredient.name,
          unit: line.ingredient.unit,
          itemKind: line.ingredient.itemKind,
        },
      })),
    };
  }


  // ─── Push Drop (storekeeper-initiated weekly scheduled drops) ─────────────

  async listPushDrops(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['initiate', 'receive'],
    });
    const { page, limit, skip } = pageOf(query);
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.inventoryPushDrop.findMany({
        where: {
          tenantId: ctx.tenantId!,
          ...(query.status ? { status: query.status } : {}),
        },
        include: {
          fromLocation: {
            include: {
              branch: { select: { id: true, name: true, displayCode: true } },
            },
          },
          transfers: {
            include: this.transfers.transferInclude(),
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.inventoryPushDrop.count({
        where: {
          tenantId: ctx.tenantId!,
          ...(query.status ? { status: query.status } : {}),
        },
      }),
    ]);
    return {
      data: rows.map((d) => ({
        id: d.id,
        status: d.status,
        label: d.label,
        note: d.note,
        scheduledDate: d.scheduledDate?.toISOString().split('T')[0] ?? null,
        fromLocation: this.locations.toLocationDto(d.fromLocation),
        transfers: d.transfers.map((t) => this.transfers.toTransferDto(t)),
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
      })),
      meta: { page, limit, total },
    };
  }


  /**
   * Storekeeper creates a push drop — one transfer per destination branch.
   * Each transfer is immediately SENT (stock deducted from main warehouse).
   */
  async createPushDrop(userId: string, dto: CreatePushDropDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can create push drops.',
    );

    const main = await this.access.findMainWarehouse(ctx.tenantId!);
    if (!main) {
      throw new BadRequestException(
        'Enable a main warehouse before creating push drops.',
      );
    }
    const fromLocationId = dto.fromLocationId ?? main.id;

    const from = await this.prisma.inventoryLocation.findFirst({
      where: { id: fromLocationId, tenantId: ctx.tenantId!, status: 'ACTIVE' },
    });
    if (!from || from.type !== 'MAIN_WAREHOUSE') {
      throw new BadRequestException(
        'Push drops must ship from the main warehouse.',
      );
    }

    const destinations = await this.prisma.inventoryLocation.findMany({
      where: {
        id: { in: dto.branches.map((branch) => branch.toLocationId) },
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
        type: 'BRANCH_STORE',
      },
      select: { id: true },
    });
    const activeIds = new Set(destinations.map(({ id }) => id));
    for (const branch of dto.branches) {
      if (!activeIds.has(branch.toLocationId)) {
        throw new BadRequestException(
          `Destination ${branch.toLocationId} is not an active branch store.`,
        );
      }
      if (branch.toLocationId === from.id) {
        throw new BadRequestException('Source and destination must differ.');
      }
    }

    if (dto.driverId) {
      const driver = await this.prisma.driver.findFirst({
        where: { id: dto.driverId, tenantId: ctx.tenantId!, status: 'ACTIVE' },
      });
      if (!driver) {
        throw new BadRequestException('Selected driver not found or inactive.');
      }
    }

    // Create the push drop header
    const drop = await this.prisma.inventoryPushDrop.create({
      data: {
        tenantId: ctx.tenantId!,
        fromLocationId: from.id,
        label: dto.label?.trim() || null,
        note: dto.note?.trim() || null,
        scheduledDate: dto.scheduledDate ? new Date(dto.scheduledDate) : null,
        createdByMembershipId: ctx.staffMembershipId,
        status: 'DISPATCHED',
      },
    });

    // Create one transfer per branch using existing send logic (with pushDropId)
    const transfers: ReturnType<typeof this.transfers.toTransferDto>[] = [];
    for (const branch of dto.branches) {
      const result = await this.transfers.createAndSendTransfer(userId, {
        fromLocationId: from.id,
        toLocationId: branch.toLocationId,
        note:
          dto.label?.trim() ||
          dto.note?.trim() ||
          `Push drop ${drop.id.slice(0, 8)}`,
        lines: branch.lines,
        _pushDropId: drop.id,
        _driverId: dto.driverId ?? undefined,
      });
      transfers.push(result.data);
    }

    return {
      data: {
        id: drop.id,
        status: drop.status,
        label: drop.label,
        note: drop.note,
        scheduledDate: drop.scheduledDate?.toISOString().split('T')[0] ?? null,
        transfers,
        createdAt: drop.createdAt.toISOString(),
      },
    };
  }


  // ─── Supply Request V2 (with autoApprove) ─────────────────────────────────

  async createSupplyRequestV2(userId: string, dto: CreateSupplyRequestV2Dto) {
    const base = await this.createSupplyRequest(userId, dto);

    if (dto.autoApprove) {
      // Store autoApprove flag and immediately approve
      await this.prisma.inventorySupplyRequest.update({
        where: { id: base.data.id },
        data: { autoApprove: true },
      });
      return this.approveSupplyRequest(userId, base.data.id, {});
    }

    return base;
  }
}
