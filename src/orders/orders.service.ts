import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import { DailyCloseService } from '../daily-close/daily-close.service';
import { InventoryService } from '../inventory/inventory.service';
import { OrderSlaQueueService } from './queues/order-sla.queue';
import { CaslService } from '../casl/casl.service';
import { ConfirmOrderDto } from './dto/confirm-order.dto';
import {
  ConfirmOrderResponseDto,
  ServedOrderItemDto,
  SessionOrdersResponseDto,
} from './dto/order-response.dto';
import { WaiterMenuResponseDto } from './dto/waiter-menu-response.dto';
import { OrdersReadsService } from './reads/orders-reads.service';
import { OrdersConfirmService } from './confirm/orders-confirm.service';
import { OrdersItemsService } from './items/orders-items.service';
import { OrdersAccessService } from './access/orders-access.service';

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly dailyClose: DailyCloseService,
    private readonly inventory: InventoryService,
    private readonly orderSlaQueue: OrderSlaQueueService,
    private readonly casl: CaslService,
    private readonly reads: OrdersReadsService,
    private readonly confirm: OrdersConfirmService,
    private readonly items: OrdersItemsService,
    private readonly access: OrdersAccessService,
  ) {}

  async waiterMenu(
    userId: string,
    query: {
      tableSessionId?: string;
      search?: string;
      categoryId?: string;
      periodId?: string;
    },
  ): Promise<WaiterMenuResponseDto> {
    return this.reads.waiterMenu(userId, query);
  }

  async confirmOrder(
    userId: string,
    dto: ConfirmOrderDto,
    idempotencyKey?: string,
  ): Promise<ConfirmOrderResponseDto> {
    return this.confirm.confirmOrder(userId, dto, idempotencyKey);
  }

  async listSessionOrders(
    userId: string,
    tableSessionId: string,
  ): Promise<SessionOrdersResponseDto> {
    return this.reads.listSessionOrders(userId, tableSessionId);
  }

  async listRoomSessionOrders(
    userId: string,
    roomSessionId: string,
  ): Promise<SessionOrdersResponseDto> {
    return this.reads.listRoomSessionOrders(userId, roomSessionId);
  }

  async markServed(
    userId: string,
    orderItemId: string,
    expectedVersion: number,
  ): Promise<ServedOrderItemDto> {
    return this.items.markServed(userId, orderItemId, expectedVersion);
  }

  async sendToKitchen(
    userId: string,
    tableSessionId: string,
    orderId?: string,
  ): Promise<{ success: boolean; count: number; message: string }> {
    return this.items.sendToKitchen(userId, tableSessionId, orderId);
  }
}
