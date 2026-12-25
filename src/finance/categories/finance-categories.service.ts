import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateFinanceCategoryDto,
  FinanceDirection,
  UpdateFinanceCategoryDto,
} from '../dto/finance.dto';
import { FinanceCategoriesResponseDto } from '../dto/finance-response.dto';
import { FinanceAccessService } from '../access/finance-access.service';
import { FinanceHelpersService } from '../shared/finance-helpers.service';

@Injectable()
export class FinanceCategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: FinanceAccessService,
    private readonly helpers: FinanceHelpersService,
  ) {}

  async listCategories(
    userId: string,
    directionRaw?: string,
  ): Promise<FinanceCategoriesResponseDto> {
    const context = await this.access.requireRead(userId);
    const direction = this.helpers.parseDirectionOptional(directionRaw);

    const categories = await this.prisma.financeCategory.findMany({
      where: {
        tenantId: context.tenantId!,
        ...(direction ? { direction } : {}),
      },
      orderBy: [{ direction: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    });

    return {
      data: categories.map((category) => ({
        id: category.id,
        direction: category.direction as FinanceDirection,
        code: category.code,
        name: category.name,
        amharicName: category.amharicName,
        isSystem: category.isSystem,
        sortOrder: category.sortOrder,
        status: category.status,
      })),
    };
  }

  async createCategory(
    userId: string,
    dto: CreateFinanceCategoryDto,
  ): Promise<FinanceCategoriesResponseDto> {
    const context = await this.access.requireManage(userId);
    const code = (
      dto.code?.trim() || this.helpers.codeFromName(dto.name)
    ).toUpperCase();

    const existing = await this.prisma.financeCategory.findUnique({
      where: {
        tenantId_direction_code: {
          tenantId: context.tenantId!,
          direction: dto.direction,
          code,
        },
      },
    });
    if (existing) {
      throw new ConflictException(`Category "${code}" already exists.`);
    }

    await this.prisma.financeCategory.create({
      data: {
        tenantId: context.tenantId!,
        direction: dto.direction,
        code,
        name: dto.name.trim(),
        amharicName: dto.amharicName?.trim() || null,
        sortOrder: dto.sortOrder ?? 0,
        isSystem: false,
        status: 'ACTIVE',
      },
    });

    return this.listCategories(userId, dto.direction);
  }

  async updateCategory(
    userId: string,
    categoryId: string,
    dto: UpdateFinanceCategoryDto,
  ): Promise<FinanceCategoriesResponseDto> {
    const context = await this.access.requireManage(userId);
    const category = await this.prisma.financeCategory.findFirst({
      where: { id: categoryId, tenantId: context.tenantId! },
    });
    if (!category) {
      throw new NotFoundException('Category not found.');
    }

    await this.prisma.financeCategory.update({
      where: { id: category.id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.amharicName !== undefined
          ? { amharicName: dto.amharicName?.trim() || null }
          : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
      },
    });

    return this.listCategories(userId, category.direction);
  }

  // ---------------------------------------------------------------------------
  // Per-ingredient stock drill-down
  // ---------------------------------------------------------------------------
}
