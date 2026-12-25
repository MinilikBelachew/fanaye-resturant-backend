import { Injectable } from '@nestjs/common';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { InventoryService } from '../inventory/inventory.service';
import {
  CreateMenuItemDto,
  CreateModifierGroupDto,
  UpdateDefaultVipPercentDto,
  UpdateMenuItemDto,
} from './dto/menu-item.dto';
import {
  AdminMenuItemListResponseDto,
  AdminMenuItemResponseDto,
  AdminMenuMetaResponseDto,
  AdminModifierGroupListResponseDto,
  AdminModifierGroupResponseDto,
  VipPricingResponseDto,
} from './dto/menu-item-response.dto';
import { MenuAccessService } from './access/menu-access.service';
import { MenuItemsService } from './items/menu-items.service';
import { MenuModifiersService } from './modifiers/menu-modifiers.service';
import { MenuReadsService } from './reads/menu-reads.service';
import { MenuVipService } from './vip/menu-vip.service';

@Injectable()
export class MenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly inventory: InventoryService,
    private readonly casl: CaslService,
    private readonly reads: MenuReadsService,
    private readonly items: MenuItemsService,
    private readonly modifiers: MenuModifiersService,
    private readonly vip: MenuVipService,
    private readonly access: MenuAccessService,
  ) {}

  async meta(userId: string): Promise<AdminMenuMetaResponseDto> {
    return this.reads.meta(userId);
  }

  async list(
    userId: string,
    opts?: { q?: string; stationId?: string; page?: number; limit?: number },
  ): Promise<AdminMenuItemListResponseDto> {
    return this.reads.list(userId, opts);
  }

  async listModifierGroups(
    userId: string,
  ): Promise<AdminModifierGroupListResponseDto> {
    return this.reads.listModifierGroups(userId);
  }

  async createModifierGroup(
    userId: string,
    dto: CreateModifierGroupDto,
  ): Promise<AdminModifierGroupResponseDto> {
    return this.modifiers.createModifierGroup(userId, dto);
  }

  async updateModifierGroup(
    userId: string,
    id: string,
    dto: CreateModifierGroupDto,
  ): Promise<AdminModifierGroupResponseDto> {
    return this.modifiers.updateModifierGroup(userId, id, dto);
  }

  async deleteModifierGroup(
    userId: string,
    id: string,
  ): Promise<{ success: boolean }> {
    return this.modifiers.deleteModifierGroup(userId, id);
  }

  async getOne(
    userId: string,
    menuItemId: string,
  ): Promise<AdminMenuItemResponseDto> {
    return this.reads.getOne(userId, menuItemId);
  }

  async create(
    userId: string,
    dto: CreateMenuItemDto,
  ): Promise<AdminMenuItemResponseDto> {
    return this.items.create(userId, dto);
  }

  async update(
    userId: string,
    menuItemId: string,
    dto: UpdateMenuItemDto,
  ): Promise<AdminMenuItemResponseDto> {
    return this.items.update(userId, menuItemId, dto);
  }

  async markSoldOut(
    userId: string,
    menuItemId: string,
    soldOut: boolean,
  ): Promise<AdminMenuItemResponseDto> {
    return this.items.markSoldOut(userId, menuItemId, soldOut);
  }

  async delete(
    userId: string,
    menuItemId: string,
  ): Promise<{ success: boolean }> {
    return this.items.delete(userId, menuItemId);
  }

  async getVipPricing(userId: string): Promise<VipPricingResponseDto> {
    return this.reads.getVipPricing(userId);
  }

  async updateDefaultVipPercent(
    userId: string,
    dto: UpdateDefaultVipPercentDto,
  ): Promise<VipPricingResponseDto> {
    return this.vip.updateDefaultVipPercent(userId, dto);
  }
}
