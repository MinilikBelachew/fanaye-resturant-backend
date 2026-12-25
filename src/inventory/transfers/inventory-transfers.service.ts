import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { OpsNotifyService } from '../../realtime/ops-notify.service';
import { OpsEventType } from '../../realtime/ops-events';
import {
  AcceptTransferDto,
  CreateTransferDto,
  DispatchTransferDto,
  InventoryListQueryDto,
  RejectTransferDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { InventoryLocationsService } from '../locations/inventory-locations.service';
import { InventoryStockService } from '../stock/inventory-stock.service';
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
export class InventoryTransfersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly access: InventoryAccessService,
    private readonly locations: InventoryLocationsService,
    private readonly stock: InventoryStockService,
    private readonly opsNotify: OpsNotifyService,
  ) {}


  // ─── Transfers (main → branch) ─────────────────────────────────────────────

  async listTransfers(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['initiate', 'receive', 'request', 'approve'],
    });
    const { page, limit, skip } = pageOf(query);
    const direction = (query.direction || 'all').toLowerCase();
    const main = await this.access.findMainWarehouse(ctx.tenantId!);

    const where: Prisma.InventoryTransferWhereInput = {
      tenantId: ctx.tenantId!,
      ...(query.status ? { status: query.status } : {}),
    };

    if (direction === 'incoming') {
      where.status = query.status || { in: ['SENT', 'IN_TRANSIT', 'ARRIVED'] };
      if (await this.access.hasCentralInventoryScope(ctx)) {
        where.toLocation = { type: 'BRANCH_STORE' };
      } else if (ctx.branchId) {
        where.toLocation = {
          branchId: ctx.branchId,
          type: 'BRANCH_STORE',
        };
      } else {
        // No branch context — nothing incoming.
        where.id = '00000000-0000-0000-0000-000000000000';
      }
    } else if (direction === 'outgoing' && main) {
      if (query.status === 'DECLINED')
        where.status = { in: ['REJECTED', 'CANCELLED'] };
      where.fromLocationId = main.id;
    }

    const [total, rows] = await Promise.all([
      this.prisma.inventoryTransfer.count({ where }),
      this.prisma.inventoryTransfer.findMany({
        where,
        include: this.transferInclude(),
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((r) => this.toTransferDto(r)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }


  /**
   * Create transfer from main (default) to a branch store and ship immediately.
   * Deducts source stock on SEND; destination stock increases only on accept.
   */
  async createAndSendTransfer(
    userId: string,
    dto: CreateTransferDto & { _driverId?: string; _pushDropId?: string },
    notify = true,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'initiate',
      message: 'Not allowed to send inventory transfers.',
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can send from the main warehouse.',
    );

    const main = await this.access.findMainWarehouse(ctx.tenantId!);
    if (!main) {
      throw new BadRequestException(
        'Enable a main warehouse before sending transfers.',
      );
    }

    const fromLocationId = dto.fromLocationId ?? main.id;
    const from = await this.prisma.inventoryLocation.findFirst({
      where: {
        id: fromLocationId,
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
      },
    });
    if (!from) {
      throw new NotFoundException('Source location not found.');
    }
    if (from.type !== 'MAIN_WAREHOUSE') {
      throw new BadRequestException(
        'Phase 2 transfers must ship from the main warehouse.',
      );
    }

    const to = await this.prisma.inventoryLocation.findFirst({
      where: {
        id: dto.toLocationId,
        tenantId: ctx.tenantId!,
        status: 'ACTIVE',
      },
    });
    if (!to) {
      throw new NotFoundException('Destination location not found.');
    }
    if (to.type !== 'BRANCH_STORE' || !to.branchId) {
      throw new BadRequestException(
        'Transfers must go to a restaurant branch store.',
      );
    }
    if (from.id === to.id) {
      throw new BadRequestException('Source and destination must differ.');
    }

    // Convert every line to its ingredient's base unit before merging,
    // so 100 g + 0.1 kg of the same ingredient merge correctly.
    const convertedLines = await Promise.all(
      dto.lines.map(async (line) => {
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
          ingredientName: ingredient.name,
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

    const transfer = await this.prisma.$transaction(async (tx) => {
      for (const line of merged) {
        const ingredient = await tx.inventoryIngredient.findFirst({
          where: { id: line.ingredientId, tenantId: ctx.tenantId! },
        });
        if (!ingredient) {
          throw new NotFoundException(
            `Ingredient ${line.ingredientId} not found.`,
          );
        }
        const bal = await tx.inventoryStockBalance.findUnique({
          where: {
            locationId_ingredientId: {
              locationId: from.id,
              ingredientId: line.ingredientId,
            },
          },
        });
        const onHand = num(bal?.onHandQty);
        if (onHand < line.quantity) {
          throw new BadRequestException(
            `Not enough "${ingredient.name}" at main warehouse (have ${onHand}, need ${line.quantity}).`,
          );
        }
      }

      const created = await tx.inventoryTransfer.create({
        data: {
          tenantId: ctx.tenantId!,
          fromLocationId: from.id,
          toLocationId: to.id,
          status: 'SENT',
          note: dto.note?.trim() || null,
          sentByMembershipId: ctx.staffMembershipId,
          sentAt: new Date(),
          ...(dto._driverId
            ? { driverId: dto._driverId, dispatchedAt: new Date() }
            : {}),
          ...(dto._pushDropId ? { pushDropId: dto._pushDropId } : {}),
          lines: {
            create: merged.map((line) => ({
              ingredientId: line.ingredientId,
              quantitySent: dec(line.quantity),
              unitSent: unitByIngredient.get(line.ingredientId) ?? null,
            })),
          },
        },
        include: this.transferInclude(),
      });

      for (const line of merged) {
        await this.stock.applyDelta(
          tx,
          {
            tenantId: ctx.tenantId!,
            branchId: from.branchId,
            locationId: from.id,
            staffMembershipId: ctx.staffMembershipId,
          },
          line.ingredientId,
          dec(line.quantity).negated(),
          {
            entryType: 'TRANSFER_OUT',
            note: `Transfer ${created.id.slice(0, 8)} → branch`,
          },
        );
      }

      return created;
    });

    if (notify) {
      emitInventoryEvent(this.opsNotify, 
        ctx.tenantId!,
        transfer.toLocation.branchId,
        OpsEventType.INVENTORY_TRANSFER_SENT,
        'Inventory transfer sent',
        null,
        { transferId: transfer.id, status: transfer.status },
      );
    }
    return { data: this.toTransferDto(transfer) };
  }


  async acceptTransfer(
    userId: string,
    transferId: string,
    dto: AcceptTransferDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'receive',
      message: 'Not allowed to accept inventory transfers.',
    });

    const transfer = await this.prisma.inventoryTransfer.findFirst({
      where: { id: transferId, tenantId: ctx.tenantId! },
      include: this.transferInclude(),
    });
    if (!transfer) {
      throw new NotFoundException('Transfer not found.');
    }
    if (
      transfer.status !== 'SENT' &&
      transfer.status !== 'IN_TRANSIT' &&
      transfer.status !== 'ARRIVED'
    ) {
      throw new BadRequestException(
        `Only SENT, IN_TRANSIT, or ARRIVED transfers can be accepted (current: ${transfer.status}).`,
      );
    }

    const to = transfer.toLocation;
    if (
      !(await this.access.hasCentralInventoryScope(ctx)) &&
      to.branchId &&
      ctx.branchId &&
      to.branchId !== ctx.branchId
    ) {
      throw new ForbiddenException(
        'You can only accept deliveries for your branch store.',
      );
    }

    const receiveByIngredient = new Map<string, number>();
    const receiveUnitByIngredient = new Map<string, string | null>();
    if (dto.lines?.length) {
      for (const line of dto.lines) {
        receiveByIngredient.set(
          line.ingredientId,
          (receiveByIngredient.get(line.ingredientId) ?? 0) +
            Number(line.quantityReceived),
        );
        receiveUnitByIngredient.set(
          line.ingredientId,
          line.unit?.trim() || null,
        );
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      for (const line of transfer.lines) {
        const sent = num(line.quantitySent);
        const receivedRaw = receiveByIngredient.has(line.ingredientId)
          ? (receiveByIngredient.get(line.ingredientId) as number)
          : sent;
        const receivedBase = roundQty(
          await toBaseQty(
            tx,
            ctx.tenantId!,
            receivedRaw,
            receiveUnitByIngredient.get(line.ingredientId),
            line.ingredient.unit,
            line.ingredient.name,
          ),
        );
        if (receivedBase < 0 || receivedBase > sent) {
          throw new BadRequestException(
            `Received qty for a line must be between 0 and ${sent}.`,
          );
        }
        const received = dec(receivedBase);

        await tx.inventoryTransferLine.update({
          where: { id: line.id },
          data: { quantityReceived: received },
        });

        if (receivedBase > 0) {
          await this.stock.applyDelta(
            tx,
            {
              tenantId: ctx.tenantId!,
              branchId: to.branchId,
              locationId: to.id,
              staffMembershipId: ctx.staffMembershipId,
            },
            line.ingredientId,
            received,
            {
              entryType: 'TRANSFER_IN',
              note:
                dto.note?.trim() ||
                `Accepted transfer ${transfer.id.slice(0, 8)}`,
            },
          );
        }

        const shortage = roundQty(sent - receivedBase);
        if (shortage > 0) {
          await tx.inventoryLedgerEntry.create({
            data: {
              tenantId: ctx.tenantId!,
              branchId: transfer.fromLocation.branchId,
              locationId: transfer.fromLocationId,
              ingredientId: line.ingredientId,
              entryType: 'TRANSFER_SHORTAGE',
              quantityDelta: dec(0),
              note: `Short ${shortage} on transfer ${transfer.id.slice(0, 8)} (already deducted from main)`,
              createdByMembershipId: ctx.staffMembershipId,
            },
          });
        }
      }

      return tx.inventoryTransfer.update({
        where: { id: transfer.id },
        data: {
          status: 'RECEIVED',
          receivedAt: new Date(),
          receivedByMembershipId: ctx.staffMembershipId,
          ...(dto.note?.trim()
            ? {
                note: [transfer.note, dto.note.trim()]
                  .filter(Boolean)
                  .join(' · ')
                  .slice(0, 255),
              }
            : {}),
        },
        include: this.transferInclude(),
      });
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      to.branchId,
      OpsEventType.INVENTORY_TRANSFER_RECEIVED,
      'Transfer accepted',
      `Branch ${to.name} accepted transfer ${transfer.id.slice(0, 8)}.`,
      { transferId: transfer.id, status: 'RECEIVED' },
    );

    return { data: this.toTransferDto(updated) };
  }


  async rejectTransfer(
    userId: string,
    transferId: string,
    dto: RejectTransferDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: 'receive',
      message: 'Not allowed to reject inventory transfers.',
    });

    const transfer = await this.prisma.inventoryTransfer.findFirst({
      where: { id: transferId, tenantId: ctx.tenantId! },
      include: this.transferInclude(),
    });
    if (!transfer) {
      throw new NotFoundException('Transfer not found.');
    }
    if (transfer.status !== 'SENT' && transfer.status !== 'IN_TRANSIT') {
      throw new BadRequestException(
        `Only SENT or IN_TRANSIT transfers can be rejected (current: ${transfer.status}).`,
      );
    }

    const to = transfer.toLocation;
    if (
      !(await this.access.hasCentralInventoryScope(ctx)) &&
      to.branchId &&
      ctx.branchId &&
      to.branchId !== ctx.branchId
    ) {
      throw new ForbiddenException(
        'You can only reject deliveries for your branch store.',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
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
            note:
              dto.note?.trim() ||
              `Rejected transfer ${transfer.id.slice(0, 8)} — stock restored to main`,
          },
        );
      }

      return tx.inventoryTransfer.update({
        where: { id: transfer.id },
        data: {
          status: 'CANCELLED',
          receivedAt: new Date(),
          receivedByMembershipId: ctx.staffMembershipId,
          note: [transfer.note, dto.note?.trim() || 'Rejected by branch']
            .filter(Boolean)
            .join(' · ')
            .slice(0, 255),
        },
        include: this.transferInclude(),
      });
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      to.branchId,
      OpsEventType.INVENTORY_TRANSFER_REJECTED,
      'Transfer rejected',
      `Branch ${to.name} rejected transfer ${transfer.id.slice(0, 8)}. Stock restored to main warehouse.`,
      { transferId: transfer.id, status: 'CANCELLED' },
    );

    return { data: this.toTransferDto(updated) };
  }


  transferInclude() {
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
      driver: {
        select: {
          id: true,
          displayName: true,
          phone: true,
          licencePlate: true,
          vehicleDesc: true,
        },
      },
      lines: {
        include: {
          ingredient: {
            select: { id: true, name: true, unit: true, itemKind: true },
          },
        },
      },
    } as const;
  }


  toTransferDto(row: {
    id: string;
    status: string;
    note: string | null;
    fromLocationId: string;
    toLocationId: string;
    sentAt: Date | null;
    receivedAt: Date | null;
    dispatchedAt?: Date | null;
    createdAt: Date;
    fromLocation: {
      id: string;
      code: string;
      name: string;
      type: string;
      branchId: string | null;
      branch?: { id: string; name: string; displayCode: string | null } | null;
    };
    toLocation: {
      id: string;
      code: string;
      name: string;
      type: string;
      branchId: string | null;
      branch?: { id: string; name: string; displayCode: string | null } | null;
    };
    driver?: {
      id: string;
      displayName: string;
      phone: string | null;
      licencePlate: string | null;
      vehicleDesc: string | null;
    } | null;
    lines: Array<{
      id: string;
      ingredientId: string;
      quantitySent: Prisma.Decimal;
      quantityReceived: Prisma.Decimal | null;
      ingredient: { id: string; name: string; unit: string; itemKind: string };
    }>;
  }) {
    return {
      id: row.id,
      status: row.status,
      note: row.note,
      fromLocation: this.locations.toLocationDto(row.fromLocation),
      toLocation: this.locations.toLocationDto(row.toLocation),
      driverId: (row as any).driverId ?? null,
      driver: (row as any).driver ?? null,
      pushDropId: (row as any).pushDropId ?? null,
      sentAt: row.sentAt?.toISOString() ?? null,
      dispatchedAt: (row as any).dispatchedAt?.toISOString?.() ?? null,
      receivedAt: row.receivedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      lines: row.lines.map((line) => ({
        id: line.id,
        ingredientId: line.ingredientId,
        quantitySent: num(line.quantitySent),
        quantityReceived:
          line.quantityReceived != null ? num(line.quantityReceived) : null,
        ingredient: {
          id: line.ingredient.id,
          name: line.ingredient.name,
          unit: line.ingredient.unit,
          itemKind: line.ingredient.itemKind,
        },
      })),
    };
  }


  private toDriverDto(d: {
    id: string;
    tenantId: string;
    displayName: string;
    phone: string | null;
    licencePlate: string | null;
    vehicleDesc: string | null;
    status: string;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: d.id,
      displayName: d.displayName,
      phone: d.phone,
      licencePlate: d.licencePlate,
      vehicleDesc: d.vehicleDesc,
      status: d.status,
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };
  }


  // ─── Assign a SENT transfer to a driver (driver accepts to start trip) ───

  async dispatchTransfer(
    userId: string,
    transferId: string,
    dto: DispatchTransferDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
    });
    this.access.assertCentralInventoryRole(
      ctx,
      'Only owners or store managers can dispatch transfers.',
    );

    const transfer = await this.prisma.inventoryTransfer.findFirst({
      where: { id: transferId, tenantId: ctx.tenantId! },
    });
    if (!transfer) throw new NotFoundException('Transfer not found.');
    if (transfer.status !== 'SENT') {
      throw new BadRequestException(
        `Only SENT transfers can be dispatched to a driver (current: ${transfer.status}).`,
      );
    }

    const driver = await this.prisma.driver.findFirst({
      where: { id: dto.driverId, tenantId: ctx.tenantId!, status: 'ACTIVE' },
    });
    if (!driver) throw new NotFoundException('Active driver not found.');

    const updated = await this.prisma.inventoryTransfer.update({
      where: { id: transferId },
      data: {
        driverId: driver.id,
        dispatchedAt: new Date(),
        ...(dto.note?.trim()
          ? {
              note: [transfer.note, dto.note.trim()]
                .filter(Boolean)
                .join(' · ')
                .slice(0, 255),
            }
          : {}),
      },
      include: this.transferInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      updated.toLocation.branchId,
      OpsEventType.INVENTORY_TRANSFER_UPDATED,
      'Driver assigned',
      null,
      { transferId: updated.id, status: updated.status },
    );
    return { data: this.toTransferDto(updated) };
  }


  // ─── Driver Portal ────────────────────────────────────────────────────────

  async getMyDriverTransfers(userId: string) {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId) {
      throw new ForbiddenException('No restaurant on this account.');
    }

    // Try to find the Driver record associated with this user
    const driver = await this.prisma.driver.findFirst({
      where: {
        tenantId: ctx.tenantId,
        OR: [
          ...(ctx.staffMembershipId
            ? [{ registeredByMembershipId: ctx.staffMembershipId }]
            : []),
          ...(ctx.phone ? [{ phone: ctx.phone }] : []),
          { displayName: ctx.displayName },
        ],
      },
    });

    const rows = await this.prisma.inventoryTransfer.findMany({
      where: {
        tenantId: ctx.tenantId,
        ...(driver ? { driverId: driver.id } : {}),
        status: { in: ['SENT', 'IN_TRANSIT', 'ARRIVED', 'RECEIVED'] },
      },
      include: this.transferInclude(),
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return {
      data: {
        driver: driver ? this.toDriverDto(driver) : null,
        pendingPickup: rows
          .filter((r) => r.status === 'SENT')
          .map((r) => this.toTransferDto(r)),
        inTransit: rows
          .filter((r) => r.status === 'IN_TRANSIT')
          .map((r) => this.toTransferDto(r)),
        completed: rows
          .filter((r) => r.status === 'RECEIVED' || r.status === 'ARRIVED')
          .map((r) => this.toTransferDto(r)),
      },
    };
  }


  async startDriverTrip(userId: string, transferId: string) {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId)
      throw new ForbiddenException('No restaurant on this account.');

    const transfer = await this.prisma.inventoryTransfer.findFirst({
      where: { id: transferId, tenantId: ctx.tenantId },
    });
    if (!transfer) throw new NotFoundException('Transfer not found.');

    if (transfer.status !== 'SENT') {
      throw new BadRequestException(
        `Cannot start trip for transfer in ${transfer.status} status.`,
      );
    }

    let driverId = transfer.driverId;
    if (!driverId) {
      const driver = await this.prisma.driver.findFirst({
        where: {
          tenantId: ctx.tenantId,
          OR: [
            ...(ctx.staffMembershipId
              ? [{ registeredByMembershipId: ctx.staffMembershipId }]
              : []),
            ...(ctx.phone ? [{ phone: ctx.phone }] : []),
            { displayName: ctx.displayName },
          ],
        },
      });
      if (driver) driverId = driver.id;
    }

    const updated = await this.prisma.inventoryTransfer.update({
      where: { id: transferId },
      data: {
        status: 'IN_TRANSIT',
        dispatchedAt: new Date(),
        ...(driverId ? { driverId } : {}),
      },
      include: this.transferInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      updated.toLocation.branchId,
      OpsEventType.INVENTORY_TRANSFER_UPDATED,
      'Transfer in transit',
      null,
      { transferId: updated.id, status: updated.status },
    );
    return { data: this.toTransferDto(updated) };
  }


  async markDriverArrived(userId: string, transferId: string) {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId)
      throw new ForbiddenException('No restaurant on this account.');

    const transfer = await this.prisma.inventoryTransfer.findFirst({
      where: { id: transferId, tenantId: ctx.tenantId },
    });
    if (!transfer) throw new NotFoundException('Transfer not found.');

    if (transfer.status !== 'IN_TRANSIT') {
      throw new BadRequestException(
        `Transfer must be IN_TRANSIT before recording arrival (current: ${transfer.status}).`,
      );
    }

    const arrivalNotice = `[Arrived at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}]`;
    const updated = await this.prisma.inventoryTransfer.update({
      where: { id: transferId },
      data: {
        status: 'ARRIVED',
        note: transfer.note
          ? `${transfer.note} · ${arrivalNotice}`
          : arrivalNotice,
      },
      include: this.transferInclude(),
    });

    emitInventoryEvent(this.opsNotify, 
      ctx.tenantId!,
      updated.toLocation.branchId,
      OpsEventType.INVENTORY_TRANSFER_UPDATED,
      'Transfer arrived',
      null,
      { transferId: updated.id, status: updated.status },
    );
    return { data: this.toTransferDto(updated) };
  }
}
