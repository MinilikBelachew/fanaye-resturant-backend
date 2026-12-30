import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { OpsEventType } from '../../realtime/ops-events';
import {
  CreateStationSupplyRequestDto,
  RejectStationTransferDto,
  SendStationRequestDto,
  SendStationTransferDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { InventoryStockService } from '../stock/inventory-stock.service';
import { InventoryTransfersService } from '../transfers/inventory-transfers.service';
import { InventorySupplyService } from '../supply/inventory-supply.service';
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
export class InventoryStationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly access: InventoryAccessService,
    private readonly locations: InventoryLocationsService,
    private readonly stock: InventoryStockService,
    private readonly transfers: InventoryTransfersService,
    private readonly supply: InventorySupplyService,
    private readonly opsNotify: OpsNotifyService,
  ) {}


  private async requireStationOrManagerContext(
    userId: string,
    requestedStationId?: string,
  ): Promise<{ ctx: AuthContextDto; stationId: string }> {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId || !ctx.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    const isStationOp = ctx.roleCode === 'STATION_OPERATOR';
    const isManager =
      ctx.roleCode === 'OWNER_ADMIN' ||
      ctx.roleCode === 'MANAGER' ||
      ctx.roleCode === 'FNB_MANAGER';

    if (!isStationOp && !isManager) {
      throw new ForbiddenException(
        'Station inventory requires station operator or F&B/manager access.',
      );
    }

    if (isStationOp) {
      if (!ctx.stationId) {
        throw new ForbiddenException('No station assigned to your account.');
      }
      if (requestedStationId && requestedStationId !== ctx.stationId) {
        throw new ForbiddenException(
          'You can only access your own station inventory.',
        );
      }
      return { ctx, stationId: ctx.stationId };
    }

    const stationId =
      requestedStationId ||
      (
        await this.prisma.preparationStation.findFirst({
          where: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            status: 'ACTIVE',
          },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true },
        })
      )?.id;
    if (!stationId) {
      throw new NotFoundException('No active station found in this branch.');
    }
    return { ctx, stationId };
  }


  async getMyStationStock(userId: string, requestedStationId?: string) {
    const { ctx, stationId } = await this.requireStationOrManagerContext(
      userId,
      requestedStationId,
    );
    const stationInventoryEnabled = await this.locations.isStationInventoryEnabled(
      ctx.branchId,
    );
    const station = await this.prisma.preparationStation.findFirst({
      where: {
        id: stationId,
        tenantId: ctx.tenantId!,
        branchId: ctx.branchId!,
      },
      select: { id: true, name: true, code: true },
    });
    if (!station) {
      throw new NotFoundException('Station not found.');
    }

    if (!stationInventoryEnabled) {
      return {
        data: {
          stationInventoryEnabled: false,
          station,
          location: null,
          items: [],
          pendingRequests: [],
          incomingTransfers: [],
          historyTransfers: [],
        },
      };
    }

    const [stationStore, ingredients, stationMenuRecipes] = await Promise.all([
      this.locations.findStationStoreForStation(ctx.tenantId!, ctx.branchId!, station.id),
      this.prisma.inventoryIngredient.findMany({
        where: { tenantId: ctx.tenantId!, status: 'ACTIVE' },
        include: {
          category: { select: { id: true, name: true } },
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.menuItemRecipeLine.findMany({
        where: {
          tenantId: ctx.tenantId!,
          menuItem: {
            preparationStationId: station.id,
            status: 'ACTIVE',
          },
        },
        select: { ingredientId: true },
      }),
    ]);

    if (!stationStore) {
      throw new NotFoundException('Station store could not be initialized.');
    }

    const recipeIngredientIds = new Set(
      stationMenuRecipes.map((r) => r.ingredientId),
    );

    const [
      balances,
      pendingRequests,
      rejectedRequests,
      incomingTransfers,
      historyTransfers,
    ] = await Promise.all([
      this.prisma.inventoryStockBalance.findMany({
        where: { locationId: stationStore.id },
      }),
      this.prisma.inventorySupplyRequest.findMany({
        where: {
          tenantId: ctx.tenantId!,
          fromLocationId: stationStore.id,
          status: { in: ['SUBMITTED', 'APPROVED', 'PREPARING'] },
        },
        include: this.supply.supplyInclude(),
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      this.prisma.inventorySupplyRequest.findMany({
        where: {
          tenantId: ctx.tenantId!,
          fromLocationId: stationStore.id,
          status: 'REJECTED',
        },
        include: this.supply.supplyInclude(),
        orderBy: [{ decidedAt: 'desc' }, { createdAt: 'desc' }],
        take: 20,
      }),
      this.prisma.inventoryTransfer.findMany({
        where: {
          tenantId: ctx.tenantId!,
          toLocationId: stationStore.id,
          status: { in: ['SENT', 'IN_TRANSIT', 'ARRIVED'] },
        },
        include: this.transfers.transferInclude(),
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      this.prisma.inventoryTransfer.findMany({
        where: {
          tenantId: ctx.tenantId!,
          toLocationId: stationStore.id,
          status: { in: ['RECEIVED', 'REJECTED', 'CANCELLED'] },
        },
        include: this.transfers.transferInclude(),
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);

    const balByIng = new Map(
      balances.map((b) => [b.ingredientId, num(b.onHandQty)]),
    );

    return {
      data: {
        stationInventoryEnabled: true,
        station,
        location: this.locations.toLocationDto(stationStore),
        items: ingredients.map((ing) => {
          const onHandQty = balByIng.get(ing.id) ?? 0;
          return {
            ingredientId: ing.id,
            name: ing.name,
            unit: ing.unit,
            itemKind: ing.itemKind,
            imageUrl: ing.imageUrl,
            categoryName: ing.category?.name ?? null,
            onHandQty,
            isNegativeStock: onHandQty < 0,
            usedAtStation: recipeIngredientIds.has(ing.id),
          };
        }),
        pendingRequests: pendingRequests.map((r) => this.supply.toSupplyDto(r)),
        rejectedRequests: rejectedRequests.map((r) => this.supply.toSupplyDto(r)),
        incomingTransfers: incomingTransfers.map((t) => this.transfers.toTransferDto(t)),
        historyTransfers: historyTransfers.map((t) => this.transfers.toTransferDto(t)),
      },
    };
  }


  async createStationRequest(
    userId: string,
    dto: CreateStationSupplyRequestDto,
  ) {
    const { ctx, stationId } = await this.requireStationOrManagerContext(
      userId,
      dto.stationId,
    );
    if (!(await this.locations.isStationInventoryEnabled(ctx.branchId))) {
      throw new ForbiddenException(
        'Station inventory feature is disabled in branch settings.',
      );
    }

    const [backStore, stationStore] = await Promise.all([
      this.locations.ensureDefaultLocation(ctx.tenantId!, ctx.branchId!),
      this.locations.findStationStoreForStation(ctx.tenantId!, ctx.branchId!, stationId),
    ]);
    if (!stationStore) {
      throw new NotFoundException('Station store not found.');
    }

    const baseUnitByIng = new Map<string, string>();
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
        baseUnitByIng.set(l.ingredientId, ingredient.unit);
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
          unit: ingredient.unit,
        };
      }),
    );

    const merged = mergeTransferLines(
      convertedLines.map((l) => ({
        ingredientId: l.ingredientId,
        quantity: l.quantity,
      })),
    );
    const unitByIng = baseUnitByIng;

    const created = await this.prisma.inventorySupplyRequest.create({
      data: {
        tenantId: ctx.tenantId!,
        fromLocationId: stationStore.id,
        toLocationId: backStore.id,
        status: 'SUBMITTED',
        autoApprove: true,
        note: dto.note?.trim() || null,
        requestedByMembershipId: ctx.staffMembershipId,
        submittedAt: new Date(),
        lines: {
          create: merged.map((line) => ({
            ingredientId: line.ingredientId,
            quantityRequested: dec(line.quantity),
            unit: unitByIng.get(line.ingredientId) ?? null,
          })),
        },
      },
      include: this.supply.supplyInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      ctx.branchId,
      OpsEventType.INVENTORY_SUPPLY_REQUEST_CREATED,
      `Station request from ${stationStore.name}`,
      `${merged.length} item(s) requested from Back Store`,
      { supplyRequestId: created.id, locationId: stationStore.id },
    );
    if (ctx.branchId) {
      try {
        await this.opsNotify.notifyStorekeepers({
          type: OpsEventType.INVENTORY_SUPPLY_REQUEST_CREATED,
          tenantId: ctx.tenantId!,
          branchId: ctx.branchId,
          severity: 'ATTENTION',
          relatedEntityType: 'InventorySupplyRequest',
          relatedEntityId: created.id,
          title: `Station request from ${stationStore.name}`,
          body: `${merged.length} item(s) requested from Back Store`,
          payload: {
            supplyRequestId: created.id,
            locationId: stationStore.id,
            isStationRequest: true,
          },
        });
      } catch {
        // Notification failure must not block station supply request
      }
    }

    return { data: this.supply.toSupplyDto(created) };
  }


  async getStoreStationQueue(userId: string, locationId?: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['receive', 'manage', 'initiate', 'read'],
    });
    let targetBranchId = ctx.branchId;
    if (locationId) {
      const loc = await this.prisma.inventoryLocation.findFirst({
        where: { id: locationId, tenantId: ctx.tenantId!, status: 'ACTIVE' },
        select: { branchId: true },
      });
      if (loc?.branchId) targetBranchId = loc.branchId;
    }
    if (!targetBranchId) {
      return {
        data: {
          stationInventoryEnabled: false,
          backStore: null,
          stationStores: [],
          pendingRequests: [],
          rejectedRequests: [],
          sentTransfers: [],
          backStoreBalances: {},
        },
      };
    }

    const stationInventoryEnabled =
      await this.locations.isStationInventoryEnabled(targetBranchId);
    const backStore = await this.locations.ensureDefaultLocation(
      ctx.tenantId!,
      targetBranchId,
    );
    if (!stationInventoryEnabled) {
      return {
        data: {
          stationInventoryEnabled: false,
          backStore: this.locations.toLocationDto(backStore),
          stationStores: [],
          pendingRequests: [],
          rejectedRequests: [],
          sentTransfers: [],
          backStoreBalances: {},
        },
      };
    }

    await this.locations.ensureStationLocationsForBranch(ctx.tenantId!, targetBranchId);

    const [
      stationStores,
      pendingRequests,
      rejectedRequests,
      sentTransfers,
      backStoreRows,
    ] = await Promise.all([
      this.prisma.inventoryLocation.findMany({
        where: {
          tenantId: ctx.tenantId!,
          branchId: targetBranchId,
          type: 'STATION_STORE',
          status: 'ACTIVE',
        },
        include: {
          station: { select: { id: true, name: true, code: true } },
          branch: { select: { id: true, name: true, displayCode: true } },
        },
        orderBy: [{ name: 'asc' }],
      }),
      this.prisma.inventorySupplyRequest.findMany({
        where: {
          tenantId: ctx.tenantId!,
          toLocationId: backStore.id,
          fromLocation: { type: 'STATION_STORE' },
          status: { in: ['SUBMITTED', 'APPROVED', 'PREPARING'] },
        },
        include: this.supply.supplyInclude(),
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      this.prisma.inventorySupplyRequest.findMany({
        where: {
          tenantId: ctx.tenantId!,
          toLocationId: backStore.id,
          fromLocation: { type: 'STATION_STORE' },
          status: 'REJECTED',
        },
        include: this.supply.supplyInclude(),
        orderBy: [{ decidedAt: 'desc' }, { createdAt: 'desc' }],
        take: 20,
      }),
      this.prisma.inventoryTransfer.findMany({
        where: {
          tenantId: ctx.tenantId!,
          fromLocationId: backStore.id,
          toLocation: { type: 'STATION_STORE' },
        },
        include: this.transfers.transferInclude(),
        orderBy: { createdAt: 'desc' },
        take: 40,
      }),
      this.prisma.inventoryStockBalance.findMany({
        where: {
          tenantId: ctx.tenantId!,
          locationId: backStore.id,
        },
        select: { ingredientId: true, onHandQty: true },
      }),
    ]);

    const backStoreBalances: Record<string, number> = {};
    for (const row of backStoreRows) {
      backStoreBalances[row.ingredientId] = num(row.onHandQty);
    }

    return {
      data: {
        stationInventoryEnabled: true,
        backStore: this.locations.toLocationDto(backStore),
        stationStores: stationStores.map((s) => this.locations.toLocationDto(s)),
        pendingRequests: pendingRequests.map((r) => this.supply.toSupplyDto(r)),
        rejectedRequests: rejectedRequests.map((r) => this.supply.toSupplyDto(r)),
        sentTransfers: sentTransfers.map((t) => this.transfers.toTransferDto(t)),
        backStoreBalances,
      },
    };
  }


  private async issueFromBackStoreToStation(
    ctx: AuthContextDto,
    fromBackStoreId: string,
    toStationStoreId: string,
    lines: Array<{ ingredientId: string; quantity: number; unit?: string }>,
    note?: string,
    supplyRequestId?: string,
  ) {
    const convertedLines = await Promise.all(
      lines.map(async (line) => {
        const ingredient = await this.prisma.inventoryIngredient.findFirst({
          where: { id: line.ingredientId, tenantId: ctx.tenantId! },
        });
        if (!ingredient) {
          throw new NotFoundException(
            `Ingredient ${line.ingredientId} not found.`,
          );
        }
        const quantity = roundQty(
          await toBaseQty(
            this.prisma,
            ctx.tenantId!,
            line.quantity,
            line.unit,
            ingredient.unit,
            ingredient.name,
          ),
        );
        return {
          ingredientId: line.ingredientId,
          quantity,
          unit: line.unit?.trim() || ingredient.unit,
        };
      }),
    );

    const merged = mergeTransferLines(
      convertedLines.map((l) => ({
        ingredientId: l.ingredientId,
        quantity: l.quantity,
      })),
    );
    const unitByIng = new Map<string, string | null>();
    for (const line of merged) {
      const units = convertedLines
        .filter((l) => l.ingredientId === line.ingredientId)
        .map((l) => l.unit);
      unitByIng.set(
        line.ingredientId,
        units.every((u) => u === units[0]) ? units[0] : null,
      );
    }

    const transfer = await this.prisma.$transaction(async (tx) => {
      for (const line of merged) {
        const ingredient = await tx.inventoryIngredient.findFirstOrThrow({
          where: { id: line.ingredientId, tenantId: ctx.tenantId! },
        });
        const bal = await tx.inventoryStockBalance.findUnique({
          where: {
            locationId_ingredientId: {
              locationId: fromBackStoreId,
              ingredientId: line.ingredientId,
            },
          },
        });
        const onHand = num(bal?.onHandQty);
        if (onHand < line.quantity) {
          throw new BadRequestException(
            `Not enough "${ingredient.name}" in Back Store (have ${onHand} ${ingredient.unit}, need ${line.quantity} ${ingredient.unit}).`,
          );
        }
      }

      const created = await tx.inventoryTransfer.create({
        data: {
          tenantId: ctx.tenantId!,
          fromLocationId: fromBackStoreId,
          toLocationId: toStationStoreId,
          status: 'SENT',
          note: note?.trim() || null,
          supplyRequestId: supplyRequestId ?? null,
          sentByMembershipId: ctx.staffMembershipId,
          sentAt: new Date(),
          lines: {
            create: merged.map((line) => ({
              ingredientId: line.ingredientId,
              quantitySent: dec(line.quantity),
              unitSent: unitByIng.get(line.ingredientId) ?? null,
            })),
          },
        },
        include: this.transfers.transferInclude(),
      });

      for (const line of merged) {
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: created.fromLocation.branchId,
            locationId: fromBackStoreId,
            staffMembershipId: ctx.staffMembershipId,
          },
          line.ingredientId,
          dec(line.quantity).negated(),
          {
            entryType: 'TRANSFER_OUT',
            note: `Sent ${created.id.slice(0, 8)} → ${created.toLocation.name}`,
          },
        );
      }

      if (supplyRequestId) {
        await tx.inventorySupplyRequest.update({
          where: { id: supplyRequestId },
          data: {
            status: 'FULFILLED',
            decidedByMembershipId: ctx.staffMembershipId,
            decidedAt: new Date(),
            ...(note?.trim() ? { decisionNote: note.trim() } : {}),
          },
        });
      }

      return created;
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      transfer.toLocation.branchId,
      OpsEventType.INVENTORY_TRANSFER_SENT,
      `Stock sent to ${transfer.toLocation.name}`,
      `${transfer.lines.length} item(s) waiting for station acceptance`,
      { transferId: transfer.id, toLocationId: transfer.toLocationId },
    );

    return transfer;
  }


  async sendStationRequest(
    userId: string,
    requestId: string,
    dto: SendStationRequestDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['receive', 'manage', 'initiate'],
      message: 'Only storekeepers or managers can send stock to stations.',
    });
    const request = await this.prisma.inventorySupplyRequest.findFirst({
      where: { id: requestId, tenantId: ctx.tenantId! },
      include: this.supply.supplyInclude(),
    });
    if (!request) {
      throw new NotFoundException('Station request not found.');
    }
    if (
      request.fromLocation.type !== 'STATION_STORE' ||
      request.toLocation.type !== 'BRANCH_STORE'
    ) {
      throw new BadRequestException('Not an internal station supply request.');
    }
    if (
      !(await this.access.hasCentralInventoryScope(ctx)) &&
      request.toLocation.branchId !== ctx.branchId
    ) {
      throw new ForbiddenException(
        'You can only fulfill station requests for your branch store.',
      );
    }
    if (!['SUBMITTED', 'APPROVED', 'PREPARING'].includes(request.status)) {
      throw new BadRequestException(
        `Request already ${request.status.toLowerCase()}.`,
      );
    }

    const transfer = await this.issueFromBackStoreToStation(
      ctx,
      request.toLocationId,
      request.fromLocationId,
      request.lines.map((l) => ({
        ingredientId: l.ingredientId,
        quantity: num(l.quantityRequested),
      })),
      dto.note?.trim() || request.note || undefined,
      request.id,
    );

    return { data: this.transfers.toTransferDto(transfer) };
  }


  async rejectStationRequest(
    userId: string,
    requestId: string,
    dto: RejectStationTransferDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['receive', 'manage', 'initiate'],
      message: 'Only storekeepers or managers can reject station requests.',
    });
    const request = await this.prisma.inventorySupplyRequest.findFirst({
      where: { id: requestId, tenantId: ctx.tenantId! },
      include: this.supply.supplyInclude(),
    });
    if (!request) {
      throw new NotFoundException('Station request not found.');
    }
    if (
      request.fromLocation.type !== 'STATION_STORE' ||
      request.toLocation.type !== 'BRANCH_STORE'
    ) {
      throw new BadRequestException('Not an internal station supply request.');
    }
    if (
      !(await this.access.hasCentralInventoryScope(ctx)) &&
      request.toLocation.branchId !== ctx.branchId
    ) {
      throw new ForbiddenException(
        'You can only reject station requests for your branch store.',
      );
    }
    if (!['SUBMITTED', 'APPROVED', 'PREPARING'].includes(request.status)) {
      throw new BadRequestException(
        `Request already ${request.status.toLowerCase()}.`,
      );
    }

    const updated = await this.prisma.inventorySupplyRequest.update({
      where: { id: request.id },
      data: {
        status: 'REJECTED',
        decidedByMembershipId: ctx.staffMembershipId,
        decidedAt: new Date(),
        decisionNote: dto.reason?.trim() || null,
      },
      include: this.supply.supplyInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      request.fromLocation.branchId ?? ctx.branchId,
      OpsEventType.INVENTORY_SUPPLY_REQUEST_REJECTED,
      `Request rejected for ${request.fromLocation.name}`,
      dto.reason?.trim() || 'Rejected by Storekeeper',
      {
        supplyRequestId: request.id,
        fromLocationId: request.fromLocationId,
      },
    );

    return { data: this.supply.toSupplyDto(updated) };
  }


  async sendToStationStore(userId: string, dto: SendStationTransferDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['receive', 'manage', 'initiate'],
      message: 'Only storekeepers or managers can send stock to stations.',
    });

    let destination: Awaited<
      ReturnType<typeof this.locations.findStationStoreForStation>
    > = null;
    if (dto.toLocationId) {
      destination = await this.prisma.inventoryLocation.findFirst({
        where: {
          id: dto.toLocationId,
          tenantId: ctx.tenantId!,
          type: 'STATION_STORE',
          status: 'ACTIVE',
        },
      });
    } else if (dto.stationId && ctx.branchId) {
      destination = await this.locations.findStationStoreForStation(
        ctx.tenantId!,
        ctx.branchId,
        dto.stationId,
      );
    }
    if (!destination || !destination.branchId) {
      throw new NotFoundException('Target station store not found.');
    }
    if (
      !(await this.access.hasCentralInventoryScope(ctx)) &&
      destination.branchId !== ctx.branchId
    ) {
      throw new ForbiddenException(
        'You can only send stock to stations in your branch.',
      );
    }
    if (!(await this.locations.isStationInventoryEnabled(destination.branchId))) {
      throw new ForbiddenException(
        'Station inventory feature is disabled in branch settings.',
      );
    }

    const backStore = await this.locations.ensureDefaultLocation(
      ctx.tenantId!,
      destination.branchId,
    );
    const transfer = await this.issueFromBackStoreToStation(
      ctx,
      backStore.id,
      destination.id,
      dto.lines,
      dto.note,
    );
    return { data: this.transfers.toTransferDto(transfer) };
  }


  async acceptStationTransfer(userId: string, transferId: string) {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId || !ctx.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    const transfer = await this.prisma.inventoryTransfer.findFirst({
      where: { id: transferId, tenantId: ctx.tenantId },
      include: this.transfers.transferInclude(),
    });
    if (!transfer) {
      throw new NotFoundException('Station transfer not found.');
    }
    if (transfer.toLocation.type !== 'STATION_STORE') {
      throw new BadRequestException('Not a station transfer.');
    }
    if (transfer.toLocation.branchId !== ctx.branchId) {
      throw new ForbiddenException('Transfer belongs to another branch.');
    }

    const isStationOp = ctx.roleCode === 'STATION_OPERATOR';
    const isManager =
      ctx.roleCode === 'OWNER_ADMIN' ||
      ctx.roleCode === 'MANAGER' ||
      ctx.roleCode === 'FNB_MANAGER';
    if (!isStationOp && !isManager) {
      throw new ForbiddenException(
        'Only the receiving station operator or F&B/manager can accept.',
      );
    }
    if (isStationOp) {
      const destStationId = (
        await this.prisma.inventoryLocation.findUnique({
          where: { id: transfer.toLocationId },
          select: { stationId: true },
        })
      )?.stationId;
      if (!ctx.stationId || destStationId !== ctx.stationId) {
        throw new ForbiddenException(
          'You can only accept deliveries for your own station.',
        );
      }
    }

    if (transfer.status !== 'SENT' && transfer.status !== 'IN_TRANSIT') {
      throw new ConflictException(
        `Transfer already ${transfer.status.toLowerCase()}.`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.inventoryTransfer.updateMany({
        where: { id: transfer.id, status: transfer.status },
        data: {
          status: 'RECEIVED',
          receivedAt: new Date(),
          receivedByMembershipId: ctx.staffMembershipId,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Transfer already processed.');
      }

      for (const line of transfer.lines) {
        const qty = dec(line.quantitySent);
        await tx.inventoryTransferLine.update({
          where: { id: line.id },
          data: { quantityReceived: qty },
        });
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: transfer.toLocation.branchId,
            locationId: transfer.toLocationId,
            staffMembershipId: ctx.staffMembershipId,
          },
          line.ingredientId,
          qty,
          {
            entryType: 'TRANSFER_IN',
            note: `Accepted at ${transfer.toLocation.name}`,
          },
        );
      }

      return tx.inventoryTransfer.findUniqueOrThrow({
        where: { id: transfer.id },
        include: this.transfers.transferInclude(),
      });
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId,
      transfer.toLocation.branchId,
      OpsEventType.INVENTORY_TRANSFER_RECEIVED,
      `${transfer.toLocation.name} accepted delivery`,
      `${transfer.lines.length} item(s) added to station shelf`,
      { transferId: updated.id, locationId: updated.toLocationId },
    );

    return { data: this.transfers.toTransferDto(updated) };
  }


  async rejectStationTransfer(
    userId: string,
    transferId: string,
    dto: RejectStationTransferDto,
  ) {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId || !ctx.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    const transfer = await this.prisma.inventoryTransfer.findFirst({
      where: { id: transferId, tenantId: ctx.tenantId },
      include: this.transfers.transferInclude(),
    });
    if (!transfer) {
      throw new NotFoundException('Station transfer not found.');
    }
    if (transfer.toLocation.type !== 'STATION_STORE') {
      throw new BadRequestException('Not a station transfer.');
    }
    if (transfer.toLocation.branchId !== ctx.branchId) {
      throw new ForbiddenException('Transfer belongs to another branch.');
    }

    const isStationOp = ctx.roleCode === 'STATION_OPERATOR';
    const isManager =
      ctx.roleCode === 'OWNER_ADMIN' ||
      ctx.roleCode === 'MANAGER' ||
      ctx.roleCode === 'FNB_MANAGER';
    if (!isStationOp && !isManager) {
      throw new ForbiddenException(
        'Only the receiving station operator or F&B/manager can reject.',
      );
    }
    if (isStationOp) {
      const destStationId = (
        await this.prisma.inventoryLocation.findUnique({
          where: { id: transfer.toLocationId },
          select: { stationId: true },
        })
      )?.stationId;
      if (!ctx.stationId || destStationId !== ctx.stationId) {
        throw new ForbiddenException(
          'You can only reject deliveries for your own station.',
        );
      }
    }

    if (transfer.status !== 'SENT' && transfer.status !== 'IN_TRANSIT') {
      throw new ConflictException(
        `Transfer already ${transfer.status.toLowerCase()}.`,
      );
    }

    const reason = dto.reason?.trim() || null;
    const updated = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.inventoryTransfer.updateMany({
        where: { id: transfer.id, status: transfer.status },
        data: {
          status: 'REJECTED',
          rejectionReason: reason,
          receivedAt: new Date(),
          receivedByMembershipId: ctx.staffMembershipId,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('Transfer already processed.');
      }

      for (const line of transfer.lines) {
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: transfer.fromLocation.branchId,
            locationId: transfer.fromLocationId,
            staffMembershipId: ctx.staffMembershipId,
          },
          line.ingredientId,
          dec(line.quantitySent),
          {
            entryType: 'TRANSFER_RETURN',
            note: reason
              ? `Rejected by ${transfer.toLocation.name}: ${reason}`
              : `Rejected by ${transfer.toLocation.name} — returned to Back Store`,
          },
        );
      }

      return tx.inventoryTransfer.findUniqueOrThrow({
        where: { id: transfer.id },
        include: this.transfers.transferInclude(),
      });
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId,
      transfer.toLocation.branchId,
      OpsEventType.INVENTORY_TRANSFER_REJECTED,
      `${transfer.toLocation.name} rejected delivery`,
      reason || 'Stock returned to Back Store',
      { transferId: updated.id, locationId: updated.fromLocationId },
    );

    return { data: this.transfers.toTransferDto(updated) };
  }
}
