import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { InventoryService } from '../inventory/inventory.service';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import {
  AdjustOrderItemQuantityDto,
  CancelOrderItemDto,
  CreateChangeRequestDto,
  DecideCancellationDto,
  DecideChangeDto,
} from './dto/order-item-mutation.dto';
import {
  ApprovalDetailResponseDto,
  ApprovalHistoryResponseDto,
  ApprovalQueueResponseDto,
  MutationDataResponseDto,
} from './dto/order-item-mutation-response.dto';
import { OrderItemMutationsApprovalsService } from './mutations/approvals/order-item-mutations-approvals.service';
import { OrderItemMutationsCancelService } from './mutations/cancel/order-item-mutations-cancel.service';
import { OrderItemMutationsChangeService } from './mutations/change/order-item-mutations-change.service';
import { OrderItemMutationsDecisionsService } from './mutations/decisions/order-item-mutations-decisions.service';

@Injectable()
export class OrderItemMutationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly inventory: InventoryService,
    private readonly casl: CaslService,
    private readonly cancel: OrderItemMutationsCancelService,
    private readonly change: OrderItemMutationsChangeService,
    private readonly approvals: OrderItemMutationsApprovalsService,
    private readonly decisions: OrderItemMutationsDecisionsService,
  ) {}

  async directCancel(
    userId: string,
    orderItemId: string,
    dto: CancelOrderItemDto,
  ): Promise<MutationDataResponseDto> {
    return this.cancel.directCancel(userId, orderItemId, dto);
  }

  /** Manager daily-close: cancel any non-terminal ticket with a reason. */
  async forceCancel(
    userId: string,
    orderItemId: string,
    dto: CancelOrderItemDto,
  ): Promise<MutationDataResponseDto> {
    return this.cancel.forceCancel(userId, orderItemId, dto);
  }

  async requestCancellation(
    userId: string,
    orderItemId: string,
    dto: CancelOrderItemDto,
  ): Promise<MutationDataResponseDto> {
    return this.cancel.requestCancellation(userId, orderItemId, dto);
  }

  async requestChange(
    userId: string,
    orderItemId: string,
    dto: CreateChangeRequestDto,
  ): Promise<MutationDataResponseDto> {
    return this.change.requestChange(userId, orderItemId, dto);
  }

  async listApprovals(userId: string): Promise<ApprovalQueueResponseDto> {
    return this.approvals.listApprovals(userId);
  }

  async getApprovalDetail(
    userId: string,
    typeRaw: string,
    requestId: string,
  ): Promise<ApprovalDetailResponseDto> {
    return this.approvals.getApprovalDetail(userId, typeRaw, requestId);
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
    return this.approvals.listApprovalHistory(userId, opts);
  }

  async approveCancellation(
    userId: string,
    requestId: string,
    dto: DecideCancellationDto,
  ): Promise<MutationDataResponseDto> {
    return this.decisions.approveCancellation(userId, requestId, dto);
  }

  async rejectCancellation(
    userId: string,
    requestId: string,
    dto: DecideCancellationDto,
  ): Promise<MutationDataResponseDto> {
    return this.decisions.rejectCancellation(userId, requestId, dto);
  }

  async approveChange(
    userId: string,
    requestId: string,
    dto: DecideChangeDto,
  ): Promise<MutationDataResponseDto> {
    return this.decisions.approveChange(userId, requestId, dto);
  }

  async rejectChange(
    userId: string,
    requestId: string,
    dto: DecideChangeDto,
  ): Promise<MutationDataResponseDto> {
    return this.decisions.rejectChange(userId, requestId, dto);
  }

  async adjustQuantity(
    userId: string,
    orderItemId: string,
    dto: AdjustOrderItemQuantityDto,
  ): Promise<MutationDataResponseDto> {
    return this.change.adjustQuantityDirectly(userId, orderItemId, dto);
  }
}
