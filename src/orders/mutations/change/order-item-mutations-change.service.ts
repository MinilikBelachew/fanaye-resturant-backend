import {
  adjustBillLineQuantity,
  cancelCharge,
  lockItem,
  financialConflict,
} from '../../../billing/financial-guard';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import { InventoryService } from '../../../inventory/inventory.service';
import { OpsEventType } from '../../../realtime/ops-events';
import { OpsNotifyService } from '../../../realtime/ops-notify.service';
import { managerRoom } from '../../../realtime/ops-rooms';
import {
  AdjustOrderItemQuantityDto,
  CreateChangeRequestDto,
  OrderAdjustmentDisposition,
} from '../../dto/order-item-mutation.dto';
import {
  MutationDataResponseDto,
  OrderItemMutationResultDto,
} from '../../dto/order-item-mutation-response.dto';
import { isEffectiveVip, resolveVipUnitPrice } from '../../vip-pricing.util';
import {
  loadBranchPriceRules,
  loadBranchTimezone,
} from '../../timed-pricing.loader';
import { resolveUnitPrice } from '../../timed-pricing.util';
import { OrderItemMutationsAccessService } from '../access/order-item-mutations-access.service';
import {
  PACKAGING_STATION_NAME,
  menuItemAvailableOnBranch,
  menuItemMissingStation,
} from '../../../menu/shared/menu-item-prep';
import {
  COOKED_WASTE_PREFIX,
  DIRECT_CHANGE_STATES,
  PROTECTED_CHANGE_STATES,
} from '../shared/order-item-mutations.constants';

@Injectable()
export class OrderItemMutationsChangeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly access: OrderItemMutationsAccessService,
    private readonly inventory: InventoryService,
  ) {}

  async requestChange(
    userId: string,
    orderItemId: string,
    dto: CreateChangeRequestDto,
  ): Promise<MutationDataResponseDto> {
    const context = await this.access.requireWaiterOnShift(userId);
    const item = await this.access.loadOwnedItem(context, orderItemId);
    this.access.assertVersion(item.version, dto.expectedVersion);

    const change = dto.requestedChange ?? {};
    const hasQtyChange = change.newQuantity !== undefined;
    if (
      change.menuItemId === undefined &&
      change.specialInstruction === undefined &&
      !hasQtyChange
    ) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { requestedChange: 'empty' },
      });
    }

    if (hasQtyChange) {
      if (change.menuItemId !== undefined) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'INVALID_CHANGE_COMBINATION',
          message: 'Cannot swap dish and change quantity in the same request.',
          errors: { requestedChange: 'INVALID_CHANGE_COMBINATION' },
        });
      }
      if (
        !Number.isInteger(change.newQuantity) ||
        change.newQuantity! < 1 ||
        change.newQuantity! >= item.quantity
      ) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'INVALID_NEW_QUANTITY',
          message: `New quantity must be between 1 and ${Math.max(1, item.quantity - 1)}.`,
          errors: { newQuantity: 'INVALID_NEW_QUANTITY' },
        });
      }
      await this.access.assertBillEditableForItem(item);
    } else if (item.state === 'SERVED') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_ITEM_NOT_CHANGEABLE',
        errors: { state: item.state },
      });
    }

    if (DIRECT_CHANGE_STATES.includes(item.state)) {
      if (hasQtyChange) {
        const appliedQty = await this.applyQuantityAdjustment(
          context,
          item,
          {
            newQuantity: change.newQuantity!,
            disposition: 'NOT_COOKED',
            reason:
              dto.reason?.trim() ||
              `Quantity reduced ${item.quantity} -> ${change.newQuantity} before cooking`,
            createAppliedChangeRequest: true,
          },
        );
        return { data: appliedQty };
      }
      const updated = await this.applyChange(
        context,
        item,
        change,
        dto.reason?.trim() || null,
        true,
      );
      return { data: updated };
    }

    if (!PROTECTED_CHANGE_STATES.includes(item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_ITEM_NOT_CHANGEABLE',
        errors: { state: item.state },
      });
    }

    const pending = await this.prisma.orderChangeRequest.findFirst({
      where: { orderItemId: item.id, status: 'PENDING' },
    });
    if (pending) {
      throw new ConflictException({
        status: 409,
        code: 'CHANGE_ALREADY_PENDING',
        errors: { changeRequestId: pending.id },
      });
    }

    const requestPayload = hasQtyChange
      ? {
          newQuantity: change.newQuantity,
          previousQuantity: item.quantity,
        }
      : change;

    const result = await this.prisma.$transaction(async (tx) => {
      await lockItem(tx, item.id, item.version, hasQtyChange);
      const request = await tx.orderChangeRequest.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          orderItemId: item.id,
          requestedByMembershipId: context.staffMembershipId!,
          reason:
            dto.reason?.trim() ||
            (hasQtyChange
              ? `Reduce quantity ${item.quantity} → ${change.newQuantity}`
              : null),
          requestedChangeJson: requestPayload as Prisma.InputJsonValue,
          stateAtRequest: item.state,
          status: 'PENDING',
        },
      });
      const updated = await tx.orderItem.update({
        where: { id: item.id, version: item.version },
        data: {
          state: 'CHANGE_REQUESTED',
          version: { increment: 1 },
        },
      });
      return { request, updated };
    });

    await this.opsNotify.notify({
      type: OpsEventType.APPROVAL_REQUESTED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'URGENT',
      title: hasQtyChange
        ? `Qty change (${item.quantity}→${change.newQuantity}) · ${result.updated.itemNameSnapshot}`
        : `Change approval · ${result.updated.itemNameSnapshot}`,
      body:
        dto.reason?.trim() ||
        (hasQtyChange
          ? `Waiter requested reducing quantity from ${item.quantity} to ${change.newQuantity}.`
          : 'Waiter requested an item change.'),
      rooms: [managerRoom(context.branchId!)],
      relatedEntityType: 'OrderChangeRequest',
      relatedEntityId: result.request.id,
      payload: {
        requestType: 'CHANGE',
        requestId: result.request.id,
        orderItemId: result.updated.id,
        itemName: result.updated.itemNameSnapshot,
      },
    });

    return {
      data: {
        orderItemId: result.updated.id,
        state: result.updated.state,
        version: result.updated.version,
        itemName: result.updated.itemNameSnapshot,
        quantity: result.updated.quantity,
        changeRequestId: result.request.id,
        status: result.request.status,
        applied: false,
      },
    };
  }

  async adjustQuantityDirectly(
    userId: string,
    orderItemId: string,
    dto: AdjustOrderItemQuantityDto,
  ): Promise<MutationDataResponseDto> {
    const context = await this.access.requireApprover(userId);
    const item = await this.prisma.orderItem.findFirst({
      where: { id: orderItemId, branchId: context.branchId! },
    });
    if (!item) {
      throw new NotFoundException('Order item not found.');
    }
    if (['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'].includes(item.state)) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'ORDER_ITEM_NOT_MUTABLE',
        errors: { state: item.state },
      });
    }
    if (
      ['CANCELLATION_REQUESTED', 'CHANGE_REQUESTED'].includes(item.state)
    ) {
      financialConflict('PENDING_ORDER_APPROVAL');
    }
    this.access.assertVersion(item.version, dto.expectedVersion);

    if (
      !Number.isInteger(dto.newQuantity) ||
      dto.newQuantity < 0 ||
      dto.newQuantity >= item.quantity
    ) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'INVALID_NEW_QUANTITY',
        message: `New quantity must be between 0 and ${item.quantity - 1}.`,
        errors: { newQuantity: 'INVALID_NEW_QUANTITY' },
      });
    }

    const settlementAction = dto.settlementAction ?? 'NONE';
    if (typeof (this.access as any).assertBillAdjustableByActor === 'function') {
      await this.access.assertBillAdjustableByActor(
        context,
        item,
        settlementAction,
      );
    } else {
      await this.access.assertBillEditableForItem(item);
    }

    const applied = await this.applyQuantityAdjustment(context, item, {
      newQuantity: dto.newQuantity,
      disposition: dto.disposition,
      reason: dto.reason.trim(),
      createAppliedChangeRequest: dto.newQuantity > 0,
      settlementAction,
      refundMethod: dto.refundMethod,
    });

    await this.opsNotify.notify({
      type: OpsEventType.APPROVAL_DECIDED,
      tenantId: context.tenantId!,
      branchId: context.branchId!,
      severity: 'ATTENTION',
      title:
        dto.newQuantity === 0
          ? `Order item adjusted off (${dto.disposition === 'COOKED_WASTE' ? 'waste' : 'not cooked'}) · ${applied.itemName}`
          : `Qty reduced (${item.quantity}→${dto.newQuantity}) · ${applied.itemName}`,
      body: dto.reason.trim(),
      payload: {
        orderItemId: applied.orderItemId,
        newQuantity: dto.newQuantity,
        disposition: dto.disposition,
        settlementAction,
      },
    });

    return { data: applied };
  }

  async applyQuantityAdjustment(
    context: AuthContextDto,
    item: {
      id: string;
      branchId: string;
      tenantId: string;
      orderId: string;
      businessDate: Date;
      tableSessionId: string | null;
      roomSessionId: string | null;
      outsideOrderId: string | null;
      menuItemId: string | null;
      itemNameSnapshot: string;
      unitPriceSnapshot: Prisma.Decimal;
      priceRuleId: string | null;
      priceRuleNameSnapshot: string | null;
      currencyCode: string;
      quantity: number;
      originalPreparationStationId: string | null;
      currentPreparationStationId: string | null;
      stationNameSnapshot: string;
      expectedPrepMinutesSnapshot: number | null;
      confirmedAt: Date;
      queuedAt: Date | null;
      acknowledgedAt: Date | null;
      preparationStartedAt: Date | null;
      readyAt: Date | null;
      servedAt: Date | null;
      state: string;
      version: number;
      specialInstruction: string | null;
    },
    opts: {
      newQuantity: number;
      disposition: OrderAdjustmentDisposition;
      reason: string;
      restoreState?: string;
      createAppliedChangeRequest?: boolean;
      settlementAction?: 'NONE' | 'REFUND_EXCESS' | 'VOID_AND_REOPEN';
      refundMethod?: 'CASH' | 'TRANSFER';
    },
  ): Promise<OrderItemMutationResultDto> {
    const oldQuantity = item.quantity;
    const newQuantity = opts.newQuantity;
    const reduceQty = oldQuantity - newQuantity;
    const settlementAction = opts.settlementAction ?? 'NONE';
    const now = new Date();
    const targetState = opts.restoreState ?? item.state;

    const updated = await this.prisma.$transaction(async (tx) => {
      const fresh = await lockItem(tx, item.id, item.version, true);
      if (newQuantity === 0) {
        if (['CANCELLATION_REQUESTED', 'CHANGE_REQUESTED'].includes(fresh.state))
          financialConflict('PENDING_ORDER_APPROVAL');
        const fullReason =
          opts.disposition === 'COOKED_WASTE'
            ? `${COOKED_WASTE_PREFIX}${opts.reason}`
            : opts.reason;
        await cancelCharge(
          tx,
          item.id,
          context.staffMembershipId!,
          fullReason,
          opts.disposition,
          settlementAction !== 'NONE'
            ? {
                settlementAction,
                refundMethod: opts.refundMethod,
                actorUserId: context.userId,
              }
            : undefined,
        );
        const cancelled = await tx.orderItem.update({
          where: { id: item.id, version: item.version },
          data: {
            state: 'CANCELLED',
            cancelledAt: now,
            cancelledByMembershipId: context.staffMembershipId!,
            cancellationReason: fullReason,
            version: { increment: 1 },
          },
        });
        if (opts.disposition === 'COOKED_WASTE') {
          await this.inventory.recordWasteForOrderItemAdjustment(
            tx,
            {
              id: cancelled.id,
              tenantId: cancelled.tenantId,
              branchId: cancelled.branchId,
            },
            cancelled.id,
            {
              previousQty: oldQuantity,
              wasteQty: oldQuantity,
              note: fullReason,
            },
            context.staffMembershipId,
          );
        } else {
          await this.inventory.reverseForOrderItem(
            tx,
            {
              id: cancelled.id,
              tenantId: cancelled.tenantId,
              branchId: cancelled.branchId,
            },
            context.staffMembershipId,
            `Not cooked cancel: ${opts.reason}`,
          );
        }
        if (cancelled.tableSessionId) {
          const remaining = await tx.orderItem.count({
            where: {
              tableSessionId: cancelled.tableSessionId,
              cancelledAt: null,
              state: { notIn: ['CANCELLED', 'VOIDED', 'CANNOT_PREPARE'] },
            },
          });
          if (remaining === 0) {
            await tx.tableSession.updateMany({
              where: {
                id: cancelled.tableSessionId,
                status: 'ACTIVE_ORDER',
              },
              data: { status: 'OPEN', version: { increment: 1 } },
            });
          }
        }
        return cancelled;
      }

      let wasteOrderItemId: string | null = null;
      if (opts.disposition === 'COOKED_WASTE') {
        const mods = await tx.orderItemModifier.findMany({
          where: { orderItemId: item.id },
          orderBy: { sortOrder: 'asc' },
        });
        const wasteReason = `${COOKED_WASTE_PREFIX}${opts.reason}`;
        const splitWaste = await tx.orderItem.create({
          data: {
            tenantId: item.tenantId,
            branchId: item.branchId,
            businessDate: item.businessDate,
            orderId: item.orderId,
            tableSessionId: item.tableSessionId,
            roomSessionId: item.roomSessionId,
            outsideOrderId: item.outsideOrderId,
            menuItemId: item.menuItemId,
            itemNameSnapshot: item.itemNameSnapshot,
            unitPriceSnapshot: item.unitPriceSnapshot,
            priceRuleId: item.priceRuleId,
            priceRuleNameSnapshot: item.priceRuleNameSnapshot,
            currencyCode: item.currencyCode,
            quantity: reduceQty,
            originalPreparationStationId: item.originalPreparationStationId,
            currentPreparationStationId: item.currentPreparationStationId,
            stationNameSnapshot: item.stationNameSnapshot,
            expectedPrepMinutesSnapshot: item.expectedPrepMinutesSnapshot,
            specialInstruction: item.specialInstruction,
            state: 'CANCELLED',
            confirmedAt: item.confirmedAt,
            queuedAt: item.queuedAt,
            acknowledgedAt: item.acknowledgedAt,
            preparationStartedAt: item.preparationStartedAt,
            readyAt: item.readyAt,
            servedAt: item.servedAt,
            cancelledAt: now,
            cancelledByMembershipId: context.staffMembershipId!,
            cancellationReason: wasteReason,
          },
        });
        if (mods.length > 0) {
          await tx.orderItemModifier.createMany({
            data: mods.map((m) => ({
              tenantId: m.tenantId,
              orderItemId: splitWaste.id,
              modifierGroupId: m.modifierGroupId,
              modifierOptionId: m.modifierOptionId,
              groupNameSnapshot: m.groupNameSnapshot,
              optionNameSnapshot: m.optionNameSnapshot,
              priceDeltaSnapshot: m.priceDeltaSnapshot,
              currencyCode: m.currencyCode,
              sortOrder: m.sortOrder,
            })),
          });
        }
        wasteOrderItemId = splitWaste.id;
      }

      await adjustBillLineQuantity(tx, {
        orderItemId: item.id,
        wasteOrderItemId,
        oldQuantity,
        newQuantity,
        actor: context.staffMembershipId!,
        reason: opts.reason,
        disposition: opts.disposition,
        ...(settlementAction !== 'NONE'
          ? {
              settlementAction,
              refundMethod: opts.refundMethod,
              actorUserId: context.userId,
            }
          : {}),
      });

      const updatedItem = await tx.orderItem.update({
        where: { id: item.id, version: item.version },
        data: {
          quantity: newQuantity,
          state: targetState,
          version: { increment: 1 },
        },
      });

      if (opts.disposition === 'COOKED_WASTE' && wasteOrderItemId) {
        await this.inventory.recordWasteForOrderItemAdjustment(
          tx,
          {
            id: item.id,
            tenantId: item.tenantId,
            branchId: item.branchId,
          },
          wasteOrderItemId,
          {
            previousQty: oldQuantity,
            wasteQty: reduceQty,
            note: `${COOKED_WASTE_PREFIX}${opts.reason}`,
          },
          context.staffMembershipId,
        );
      } else {
        await this.inventory.reverseQuantityForOrderItem(
          tx,
          {
            id: item.id,
            tenantId: item.tenantId,
            branchId: item.branchId,
          },
          {
            previousQty: oldQuantity,
            reduceQty,
            note: `Human error qty reduction (${oldQuantity} → ${newQuantity}): ${opts.reason}`,
          },
          context.staffMembershipId,
        );
      }

      if (opts.createAppliedChangeRequest) {
        await tx.orderChangeRequest.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            orderItemId: item.id,
            requestedByMembershipId: context.staffMembershipId!,
            reason: opts.reason,
            requestedChangeJson: {
              newQuantity,
              previousQuantity: oldQuantity,
              disposition: opts.disposition,
            } as Prisma.InputJsonValue,
            stateAtRequest: item.state,
            status: 'APPLIED',
            decidedByMembershipId: context.staffMembershipId!,
            decidedAt: now,
            decisionReason: `${opts.disposition}: ${oldQuantity} → ${newQuantity}`,
          },
        });
      }

      return updatedItem;
    });

    return {
      orderItemId: updated.id,
      state: updated.state,
      version: updated.version,
      itemName: updated.itemNameSnapshot,
      quantity: updated.quantity,
      specialInstruction: updated.specialInstruction,
      cancelledAt: updated.cancelledAt,
      applied: true,
    };
  }

  async applyChange(
    context: AuthContextDto,
    item: {
      id: string;
      branchId: string;
      tenantId: string;
      state: string;
      version: number;
      itemNameSnapshot: string;
      specialInstruction: string | null;
    },
    change: {
      menuItemId?: string;
      specialInstruction?: string | null;
    },
    reason: string | null,
    createAppliedRequest: boolean,
  ): Promise<OrderItemMutationResultDto> {
    let menuPatch: Prisma.OrderItemUpdateInput = {};
    if (change.menuItemId) {
      const menuItem = await this.prisma.menuItem.findFirst({
        where: {
          id: change.menuItemId,
          status: 'ACTIVE',
          menu: {
            tenantId: context.tenantId!,
            status: 'ACTIVE',
            branchId: context.branchId!,
          },
          ...menuItemAvailableOnBranch(context.branchId!),
        },
        include: { station: true },
      });
      if (!menuItem || menuItemMissingStation(menuItem)) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'MENU_ITEM_UNAVAILABLE',
          errors: { menuItemId: change.menuItemId },
        });
      }
      if (menuItem.soldOut) {
        throw new UnprocessableEntityException({
          status: 422,
          code: 'MENU_ITEM_SOLD_OUT',
          errors: { menuItemId: change.menuItemId },
        });
      }
      const branchSettings = await this.prisma.branchSettings.findUnique({
        where: { branchId: context.branchId! },
      });
      const rushBuffer =
        branchSettings?.rushModeEnabled &&
        branchSettings.rushModeBufferMinutes > 0
          ? branchSettings.rushModeBufferMinutes
          : 0;

      const seating = await this.prisma.orderItem.findFirst({
        where: { id: item.id },
        select: {
          tableSession: {
            select: {
              table: {
                select: { isVip: true, location: { select: { isVip: true } } },
              },
            },
          },
        },
      });
      const tenantSettings = await this.prisma.tenantSettings.findUnique({
        where: { tenantId: context.tenantId! },
        select: { defaultVipPercent: true },
      });
      const isVip = seating?.tableSession?.table
        ? isEffectiveVip(seating.tableSession.table)
        : false;
      const [priceRules, timeZone] = await Promise.all([
        loadBranchPriceRules(
          this.prisma,
          context.tenantId!,
          context.branchId!,
        ),
        loadBranchTimezone(this.prisma, context.branchId!),
      ]);
      const resolved = resolveUnitPrice({
        currentPrice: menuItem.currentPrice,
        isVip,
        itemVipPercent: menuItem.vipPercent,
        defaultVipPercent: tenantSettings?.defaultVipPercent ?? 0,
        rules: priceRules,
        menuItemId: menuItem.id,
        menuCategoryId: menuItem.menuCategoryId,
        timeZone,
        resolveVip: resolveVipUnitPrice,
      });

      menuPatch = {
        menuItem: { connect: { id: menuItem.id } },
        itemNameSnapshot: menuItem.name,
        unitPriceSnapshot: resolved.unitPrice,
        priceRule: resolved.priceRuleId
          ? { connect: { id: resolved.priceRuleId } }
          : { disconnect: true },
        priceRuleNameSnapshot: resolved.priceRuleName,
        currencyCode: menuItem.currencyCode,
        originalStation: menuItem.station
          ? { connect: { id: menuItem.station.id } }
          : { disconnect: true },
        currentStation: menuItem.station
          ? { connect: { id: menuItem.station.id } }
          : { disconnect: true },
        stationNameSnapshot: menuItem.station?.name ?? PACKAGING_STATION_NAME,
        expectedPrepMinutesSnapshot: menuItem.requiresPreparation
          ? (menuItem.expectedPrepMinutes ?? 15) + rushBuffer
          : 0,
        // New dish goes back to queue so kitchen sees burger instead of pizza.
        // Packaging is a charge-only line and is served immediately.
        state: menuItem.requiresPreparation ? 'QUEUED' : 'SERVED',
        queuedAt: menuItem.requiresPreparation ? new Date() : null,
        servedAt: menuItem.requiresPreparation ? null : new Date(),
        acknowledgedAt: null,
        preparationStartedAt: null,
        readyAt: null,
        unacknowledgedAlertSentAt: null,
        delayAlertSentAt: null,
        modifiers: { deleteMany: {} },
      };
    }

    const instructionPatch =
      change.specialInstruction !== undefined
        ? {
            specialInstruction:
              change.specialInstruction === null ||
              change.specialInstruction.trim() === ''
                ? null
                : change.specialInstruction.trim(),
          }
        : {};

    const statePatch = change.menuItemId
      ? {}
      : {
          // Instruction-only change on early items keeps current state.
          state: DIRECT_CHANGE_STATES.includes(item.state)
            ? item.state
            : 'QUEUED',
        };

    const updated = await this.prisma.$transaction(async (tx) => {
      await lockItem(tx, item.id, item.version);
      if (
        await tx.billLine.findFirst({
          where: { orderItemId: item.id, chargeStatus: 'CHARGED' },
        })
      )
        financialConflict('BILLED_ITEM_CHANGE_REQUIRES_REVIEW');
      if (createAppliedRequest) {
        await tx.orderChangeRequest.create({
          data: {
            tenantId: context.tenantId!,
            branchId: context.branchId!,
            orderItemId: item.id,
            requestedByMembershipId: context.staffMembershipId!,
            reason,
            requestedChangeJson: change as Prisma.InputJsonValue,
            stateAtRequest: item.state,
            status: 'APPLIED',
            decidedByMembershipId: context.staffMembershipId!,
            decidedAt: new Date(),
            decisionReason: 'Applied while still pre-preparation',
          },
        });
      }

      return tx.orderItem.update({
        where: { id: item.id, version: item.version },
        data: {
          ...menuPatch,
          ...instructionPatch,
          ...statePatch,
          version: { increment: 1 },
        },
      });
    });

    return {
      orderItemId: updated.id,
      state: updated.state,
      version: updated.version,
      itemName: updated.itemNameSnapshot,
      specialInstruction: updated.specialInstruction,
      applied: true,
    };
  }
}
