import { Module } from '@nestjs/common';
import { DailyCloseModule } from '../daily-close/daily-close.module';
import { IdentityModule } from '../identity/identity.module';
import { InventoryModule } from '../inventory/inventory.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { OrderItemsServedController } from './order-items-served.controller';
import {
  CancellationRequestsController,
  ChangeRequestsController,
  OrderApprovalsController,
  OrderItemMutationsController,
} from './order-item-mutations.controller';
import { OrderItemMutationsService } from './order-item-mutations.service';
import { OrderItemMutationsAccessService } from './mutations/access/order-item-mutations-access.service';
import { OrderItemMutationsCancelService } from './mutations/cancel/order-item-mutations-cancel.service';
import { OrderItemMutationsChangeService } from './mutations/change/order-item-mutations-change.service';
import { OrderItemMutationsApprovalsService } from './mutations/approvals/order-item-mutations-approvals.service';
import { OrderItemMutationsDecisionsService } from './mutations/decisions/order-item-mutations-decisions.service';
import { OrdersController } from './orders.controller';
import { OrderSlaMonitorService } from './order-sla-monitor.service';
import { OrdersAccessService } from './access/orders-access.service';
import { OrdersConfirmService } from './confirm/orders-confirm.service';
import { OrdersItemsService } from './items/orders-items.service';
import { OrdersService } from './orders.service';
import { OrdersReadsService } from './reads/orders-reads.service';
import { OrderSlaQueueModule } from './queues/order-sla-queue.module';
import { RoomSessionOrdersController } from './room-session-orders.controller';
import { TableSessionOrdersController } from './table-session-orders.controller';
import { WaiterMenuController } from './waiter-menu.controller';

@Module({
  imports: [
    IdentityModule,
    RealtimeModule,
    DailyCloseModule,
    InventoryModule,
    OrderSlaQueueModule,
  ],
  controllers: [
    WaiterMenuController,
    OrdersController,
    TableSessionOrdersController,
    RoomSessionOrdersController,
    OrderItemsServedController,
    OrderItemMutationsController,
    OrderApprovalsController,
    CancellationRequestsController,
    ChangeRequestsController,
  ],
  providers: [
    OrdersService,
    OrdersAccessService,
    OrdersReadsService,
    OrdersConfirmService,
    OrdersItemsService,
    OrderItemMutationsService,
    OrderItemMutationsAccessService,
    OrderItemMutationsCancelService,
    OrderItemMutationsChangeService,
    OrderItemMutationsApprovalsService,
    OrderItemMutationsDecisionsService,
    OrderSlaMonitorService,
  ],
  exports: [
    OrdersService,
    OrderItemMutationsService,
    OrderSlaMonitorService,
    OrderSlaQueueModule,
  ],
})
export class OrdersModule {}
