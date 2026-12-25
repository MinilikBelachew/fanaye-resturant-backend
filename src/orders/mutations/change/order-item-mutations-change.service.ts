import { lockItem, financialConflict } from '../../../billing/financial-guard';
import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import { OpsEventType } from '../../../realtime/ops-events';
import { OpsNotifyService } from '../../../realtime/ops-notify.service';
import { managerRoom } from '../../../realtime/ops-rooms';
import { CreateChangeRequestDto } from '../../dto/order-item-mutation.dto';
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
  DIRECT_CHANGE_STATES,
  PROTECTED_CHANGE_STATES,
} from '../shared/order-item-mutations.constants';

@Injectable()
export class OrderItemMutationsChangeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opsNotify: OpsNotifyService,
    private readonly access: OrderItemMutationsAccessService,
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
    if (
      change.menuItemId === undefined &&
      change.specialInstruction === undefined
    ) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { requestedChange: 'empty' },
      });
    }

    if (DIRECT_CHANGE_STATES.includes(item.state)) {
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

    const result = await this.prisma.$transaction(async (tx) => {
      await lockItem(tx, item.id, item.version);
      const request = await tx.orderChangeRequest.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          orderItemId: item.id,
          requestedByMembershipId: context.staffMembershipId!,
          reason: dto.reason?.trim() || null,
          requestedChangeJson: change as Prisma.InputJsonValue,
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
      title: `Change approval · ${result.updated.itemNameSnapshot}`,
      body: dto.reason?.trim() || 'Waiter requested an item change.',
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
        changeRequestId: result.request.id,
        status: result.request.status,
        applied: false,
      },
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
          station: {
            status: 'ACTIVE',
            branchId: context.branchId!,
          },
        },
        include: { station: true },
      });
      if (
        !menuItem ||
        !menuItem.station ||
        menuItem.station.status !== 'ACTIVE'
      ) {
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
        originalStation: { connect: { id: menuItem.station.id } },
        currentStation: { connect: { id: menuItem.station.id } },
        stationNameSnapshot: menuItem.station.name,
        expectedPrepMinutesSnapshot:
          (menuItem.expectedPrepMinutes ?? 15) + rushBuffer,
        // New dish goes back to queue so kitchen sees burger instead of pizza.
        state: 'QUEUED',
        queuedAt: new Date(),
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
