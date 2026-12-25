import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { CaslService } from '../casl/casl.service';
import {
  CreateFinanceCategoryDto,
  CreateFinanceEntryDto,
  FinanceEntriesQueryDto,
  FinanceInventoryItemsQueryDto,
  FinanceSummaryQueryDto,
  UpdateFinanceCategoryDto,
  UpdateFinanceEntryDto,
  VoidFinanceEntryDto,
} from './dto/finance.dto';
import {
  FinanceCategoriesResponseDto,
  FinanceEntriesResponseDto,
  FinanceEntryResponseDto,
  FinanceIngredientMovementsDto,
  FinanceIngredientUsageResponseDto,
  FinanceSummaryResponseDto,
} from './dto/finance-response.dto';
import { IngredientOrdersResponseDto } from './dto/ingredient-orders.dto';
import { FinanceAccessService } from './access/finance-access.service';
import { FinanceCategoriesService } from './categories/finance-categories.service';
import { FinanceEntriesService } from './entries/finance-entries.service';
import { FinanceReadsService } from './reads/finance-reads.service';
import { FinanceHelpersService } from './shared/finance-helpers.service';

@Injectable()
export class FinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
    private readonly reads: FinanceReadsService,
    private readonly entries: FinanceEntriesService,
    private readonly categories: FinanceCategoriesService,
    private readonly access: FinanceAccessService,
    private readonly helpers: FinanceHelpersService,
  ) {}

  async getSummary(
    userId: string,
    query: FinanceSummaryQueryDto,
  ): Promise<FinanceSummaryResponseDto> {
    return this.reads.getSummary(userId, query);
  }

  async listEntries(
    userId: string,
    query: FinanceEntriesQueryDto,
  ): Promise<FinanceEntriesResponseDto> {
    return this.reads.listEntries(userId, query);
  }

  async getInventoryItems(
    userId: string,
    query: FinanceInventoryItemsQueryDto,
  ): Promise<FinanceIngredientMovementsDto> {
    return this.reads.getInventoryItems(userId, query);
  }

  async getInventoryItemUsage(
    userId: string,
    ingredientId: string,
    query: FinanceSummaryQueryDto,
  ): Promise<FinanceIngredientUsageResponseDto> {
    return this.reads.getInventoryItemUsage(userId, ingredientId, query);
  }

  async getInventoryItemOrders(
    userId: string,
    ingredientId: string,
    query: FinanceSummaryQueryDto,
  ): Promise<IngredientOrdersResponseDto> {
    return this.reads.getInventoryItemOrders(userId, ingredientId, query);
  }

  async listCategories(
    userId: string,
    directionRaw?: string,
  ): Promise<FinanceCategoriesResponseDto> {
    return this.categories.listCategories(userId, directionRaw);
  }

  async createEntry(
    userId: string,
    dto: CreateFinanceEntryDto,
  ): Promise<FinanceEntryResponseDto> {
    return this.entries.createEntry(userId, dto);
  }

  async updateEntry(
    userId: string,
    entryId: string,
    dto: UpdateFinanceEntryDto,
  ): Promise<FinanceEntryResponseDto> {
    return this.entries.updateEntry(userId, entryId, dto);
  }

  async voidEntry(
    userId: string,
    entryId: string,
    dto: VoidFinanceEntryDto,
  ): Promise<FinanceEntryResponseDto> {
    return this.entries.voidEntry(userId, entryId, dto);
  }

  async createCategory(
    userId: string,
    dto: CreateFinanceCategoryDto,
  ): Promise<FinanceCategoriesResponseDto> {
    return this.categories.createCategory(userId, dto);
  }

  async updateCategory(
    userId: string,
    categoryId: string,
    dto: UpdateFinanceCategoryDto,
  ): Promise<FinanceCategoriesResponseDto> {
    return this.categories.updateCategory(userId, categoryId, dto);
  }
}
