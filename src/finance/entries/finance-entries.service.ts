import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { businessDateUtc } from '../../common/business-date';
import {
  CreateFinanceEntryDto,
  FinanceDirection,
  UpdateFinanceEntryDto,
  VoidFinanceEntryDto,
} from '../dto/finance.dto';
import { FinanceEntryResponseDto } from '../dto/finance-response.dto';
import { FinanceAccessService } from '../access/finance-access.service';
import { FinanceHelpersService } from '../shared/finance-helpers.service';

@Injectable()
export class FinanceEntriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: FinanceAccessService,
    private readonly helpers: FinanceHelpersService,
  ) {}

  async createEntry(
    userId: string,
    dto: CreateFinanceEntryDto,
  ): Promise<FinanceEntryResponseDto> {
    const context = await this.access.requireManage(userId);
    const scope = await this.access.resolveScope(context, dto.branchId);
    if (scope.scope !== 'BRANCH' || !scope.branchId) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { branchId: 'branch_required' },
      });
    }

    const categoryId = await this.resolveCategoryId(
      context.tenantId!,
      dto.direction,
      dto.categoryId,
      dto.newCategoryName,
    );

    const entry = await this.prisma.manualFinanceEntry.create({
      data: {
        tenantId: context.tenantId!,
        branchId: scope.branchId,
        businessDate: dto.businessDate
          ? new Date(`${dto.businessDate}T00:00:00.000Z`)
          : businessDateUtc(),
        direction: dto.direction,
        categoryId,
        label: dto.label.trim(),
        amount: new Prisma.Decimal(dto.amount),
        settledVia: dto.settledVia ?? 'CASH',
        counterparty: dto.counterparty?.trim() || null,
        note: dto.note?.trim() || null,
        receiptFileId: dto.receiptFileId || null,
        status: 'POSTED',
        createdByMembershipId: context.staffMembershipId!,
      },
    });

    return { data: this.helpers.toEntryDto(entry) };
  }

  async updateEntry(
    userId: string,
    entryId: string,
    dto: UpdateFinanceEntryDto,
  ): Promise<FinanceEntryResponseDto> {
    const context = await this.access.requireManage(userId);
    const entry = await this.access.loadEntry(context, entryId);

    if (entry.status !== 'POSTED') {
      throw new ConflictException('Only posted entries can be edited.');
    }
    if (dto.version != null && dto.version !== entry.version) {
      throw new ConflictException(
        'This entry was changed elsewhere. Reload and retry.',
      );
    }

    let categoryId: string | null | undefined;
    if (dto.categoryId !== undefined) {
      categoryId = dto.categoryId
        ? await this.resolveCategoryId(
            context.tenantId!,
            entry.direction as FinanceDirection,
            dto.categoryId,
          )
        : null;
    }

    const updated = await this.prisma.manualFinanceEntry.update({
      where: { id: entry.id },
      data: {
        ...(dto.label !== undefined ? { label: dto.label.trim() } : {}),
        ...(dto.amount != null
          ? { amount: new Prisma.Decimal(dto.amount) }
          : {}),
        ...(dto.businessDate
          ? { businessDate: new Date(`${dto.businessDate}T00:00:00.000Z`) }
          : {}),
        ...(categoryId !== undefined ? { categoryId } : {}),
        ...(dto.settledVia ? { settledVia: dto.settledVia } : {}),
        ...(dto.counterparty !== undefined
          ? { counterparty: dto.counterparty?.trim() || null }
          : {}),
        ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
        ...(dto.receiptFileId !== undefined
          ? { receiptFileId: dto.receiptFileId || null }
          : {}),
        version: { increment: 1 },
      },
    });

    return { data: this.helpers.toEntryDto(updated) };
  }

  async voidEntry(
    userId: string,
    entryId: string,
    dto: VoidFinanceEntryDto,
  ): Promise<FinanceEntryResponseDto> {
    const context = await this.access.requireManage(userId);
    const entry = await this.access.loadEntry(context, entryId);

    if (entry.status === 'VOID') {
      return { data: this.helpers.toEntryDto(entry) };
    }
    if (dto.version != null && dto.version !== entry.version) {
      throw new ConflictException(
        'This entry was changed elsewhere. Reload and retry.',
      );
    }

    const voided = await this.prisma.manualFinanceEntry.update({
      where: { id: entry.id },
      data: {
        status: 'VOID',
        voidedAt: new Date(),
        voidedByMembershipId: context.staffMembershipId!,
        voidReason: dto.reason?.trim() || null,
        version: { increment: 1 },
      },
    });

    return { data: this.helpers.toEntryDto(voided) };
  }

  async resolveCategoryId(
    tenantId: string,
    direction: FinanceDirection,
    categoryId?: string,
    newCategoryName?: string,
  ): Promise<string | null> {
    if (newCategoryName?.trim()) {
      const name = newCategoryName.trim();
      const code = this.helpers.codeFromName(name);
      const existing = await this.prisma.financeCategory.findUnique({
        where: { tenantId_direction_code: { tenantId, direction, code } },
        select: { id: true },
      });
      if (existing) return existing.id;
      const created = await this.prisma.financeCategory.create({
        data: {
          tenantId,
          direction,
          code,
          name,
          isSystem: false,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      return created.id;
    }

    if (!categoryId) return null;

    const category = await this.prisma.financeCategory.findFirst({
      where: { id: categoryId, tenantId },
      select: { id: true, direction: true },
    });
    if (!category) {
      throw new NotFoundException('Finance category not found.');
    }
    if (category.direction !== direction) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { categoryId: 'direction_mismatch' },
      });
    }
    return category.id;
  }
}
