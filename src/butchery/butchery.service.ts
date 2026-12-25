import { Injectable } from '@nestjs/common';
import { InventoryService } from '../inventory/inventory.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { OpsNotifyService } from '../realtime/ops-notify.service';
import { ButcheryAccessService } from './access/butchery-access.service';
import { ButcheryCashService } from './cash/butchery-cash.service';
import { ButcheryReadsService } from './reads/butchery-reads.service';
import { ButcherySalesService } from './sales/butchery-sales.service';
import { ButcherySettingsService } from './settings/butchery-settings.service';
import { ButcheryTicketsService } from './tickets/butchery-tickets.service';

@Injectable()
export class ButcheryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly opsNotify: OpsNotifyService,
    private readonly inventory: InventoryService,
    private readonly reads: ButcheryReadsService,
    private readonly settings: ButcherySettingsService,
    private readonly sales: ButcherySalesService,
    private readonly tickets: ButcheryTicketsService,
    private readonly cash: ButcheryCashService,
    private readonly access: ButcheryAccessService,
  ) {}

  async getSettings(userId: string, branchId?: string) {
    return this.reads.getSettings(userId, branchId);
  }

  async updateSettings(
    userId: string,
    dto: {
      branchId?: string;
      butcheryEnabled?: boolean;
      butcherTicketsEnabled?: boolean;
      butcheryCategoryId?: string | null;
      approveOnlyMembershipIds?: string[];
    },
  ) {
    return this.settings.updateSettings(userId, dto);
  }

  async listMenuItems(userId: string) {
    return this.reads.listMenuItems(userId);
  }

  async listTakeawaySales(userId: string, pageRaw?: number, limitRaw?: number) {
    return this.reads.listTakeawaySales(userId, pageRaw, limitRaw);
  }

  async createTakeawaySale(
    userId: string,
    dto: {
      menuItemId?: string;
      quantity?: number;
      items?: Array<{ menuItemId: string; quantity: number; note?: string }>;
      paymentMethod: 'CASH' | 'TRANSFER';
      transferChannel?: string;
      transferReference?: string;
      receiptImageUrl?: string;
      note?: string;
    },
  ) {
    return this.sales.createTakeawaySale(userId, dto);
  }

  async approveTakeawaySale(userId: string, saleId: string) {
    return this.sales.approveTakeawaySale(userId, saleId);
  }

  async rejectTakeawaySale(userId: string, saleId: string, reason?: string) {
    return this.sales.rejectTakeawaySale(userId, saleId, reason);
  }

  async createKitchenOrder(
    userId: string,
    dto: {
      menuItemId?: string;
      quantity?: number;
      note?: string;
      items?: Array<{
        menuItemId: string;
        quantity: number;
        note?: string;
      }>;
    },
  ) {
    return this.sales.createKitchenOrder(userId, dto);
  }

  async listKitchenOrders(userId: string, pageRaw?: number, limitRaw?: number) {
    return this.reads.listKitchenOrders(userId, pageRaw, limitRaw);
  }

  async listUnclaimedOrders(
    userId: string,
    pageRaw?: number,
    limitRaw?: number,
  ) {
    return this.reads.listUnclaimedOrders(userId, pageRaw, limitRaw);
  }

  async listTableMeatJobs(userId: string) {
    return this.reads.listTableMeatJobs(userId);
  }

  async issueMeatTicket(userId: string, orderItemId: string) {
    return this.tickets.issueMeatTicket(userId, orderItemId);
  }

  async markMeatTicketPrinted(userId: string, orderItemId: string) {
    return this.tickets.markMeatTicketPrinted(userId, orderItemId);
  }

  async listWaiterMeatTickets(userId: string) {
    return this.reads.listWaiterMeatTickets(userId);
  }

  async markMeatReady(userId: string, orderItemId: string) {
    return this.tickets.markMeatReady(userId, orderItemId);
  }

  async markMeatCantFulfill(
    userId: string,
    orderItemId: string,
    reason?: string,
  ) {
    return this.tickets.markMeatCantFulfill(userId, orderItemId, reason);
  }

  async claimOrderToTable(
    userId: string,
    orderId: string,
    tableSessionId: string,
  ) {
    return this.tickets.claimOrderToTable(userId, orderId, tableSessionId);
  }

  async getCashSummary(userId: string, query?: { from?: string; to?: string }) {
    return this.reads.getCashSummary(userId, query);
  }

  async createCashHandover(
    userId: string,
    dto: { amount: number; note?: string },
  ) {
    return this.cash.createCashHandover(userId, dto);
  }

  async confirmCashHandover(userId: string, handoverId: string) {
    return this.cash.confirmCashHandover(userId, handoverId);
  }
}
