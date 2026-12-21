import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../casl/casl.service';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { AuthContextDto } from '../identity/dto/auth-context.dto';
import {
  loadBranchPriceRules,
  loadBranchTimezone,
} from '../orders/timed-pricing.loader';
import {
  applyTimedAdjustment,
  asTimedAdjustmentKind,
  asTimedRuleStatus,
  asTimedScheduleKind,
  asTimedScopeKind,
  pickBestTimedRule,
  ruleIsActiveAt,
  type TimedPriceRuleLike,
} from '../orders/timed-pricing.util';
import {
  CreateMenuPriceRuleDto,
  UpdateMenuPriceRuleDto,
} from './dto/price-rule.dto';
import {
  MenuPriceRuleDto,
  MenuPriceRuleListResponseDto,
  MenuPriceRulePreviewResponseDto,
  MenuPriceRuleResponseDto,
} from './dto/price-rule-response.dto';

@Injectable()
export class MenuPriceRulesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async list(userId: string): Promise<MenuPriceRuleListResponseDto> {
    const context = await this.requireAdmin(userId);
    const timeZone = await loadBranchTimezone(this.prisma, context.branchId!);
    const rows = await this.prisma.menuPriceRule.findMany({
      where: {
        tenantId: context.tenantId!,
        branchId: context.branchId!,
        status: { not: 'ENDED' },
      },
      include: {
        targets: {
          select: { menuItemId: true, menuCategoryId: true, fixedPrice: true },
        },
      },
      orderBy: [{ priority: 'desc' }, { updatedAt: 'desc' }],
    });
    const now = new Date();
    return {
      data: rows.map((row) => this.toDto(row, timeZone, now)),
    };
  }

  async getOne(
    userId: string,
    ruleId: string,
  ): Promise<MenuPriceRuleResponseDto> {
    const context = await this.requireAdmin(userId);
    const row = await this.findRule(context, ruleId);
    const timeZone = await loadBranchTimezone(this.prisma, context.branchId!);
    return { data: this.toDto(row, timeZone, new Date()) };
  }

  async create(
    userId: string,
    dto: CreateMenuPriceRuleDto,
  ): Promise<MenuPriceRuleResponseDto> {
    const context = await this.requireAdmin(userId);
    this.validateDto(dto);
    this.validateItemPrices(dto);

    const created = await this.prisma.$transaction(async (tx) => {
      const rule = await tx.menuPriceRule.create({
        data: {
          tenantId: context.tenantId!,
          branchId: context.branchId!,
          name: dto.name.trim(),
          status: dto.status ?? 'DRAFT',
          scheduleKind: dto.scheduleKind,
          daysOfWeek:
            dto.scheduleKind === 'RECURRING' ? (dto.daysOfWeek ?? []) : [],
          startLocalTime:
            dto.scheduleKind === 'RECURRING'
              ? parseLocalTime(dto.startLocalTime)
              : null,
          endLocalTime:
            dto.scheduleKind === 'RECURRING'
              ? parseLocalTime(dto.endLocalTime)
              : null,
          startsAt:
            dto.scheduleKind === 'ONE_OFF' ? new Date(dto.startsAt!) : null,
          endsAt: dto.scheduleKind === 'ONE_OFF' ? new Date(dto.endsAt!) : null,
          adjustmentKind: dto.adjustmentKind,
          adjustmentValue: new Prisma.Decimal(dto.adjustmentValue),
          scopeKind: dto.scopeKind,
          priority: dto.priority ?? 0,
          createdByMembershipId: context.staffMembershipId ?? null,
          targets: {
            create: (
              await this.buildTargets(
                tx,
                context,
                dto.scopeKind,
                dto.menuItemIds,
                dto.menuCategoryIds,
              )
            ).map((t) => ({
              tenantId: context.tenantId!,
              fixedPrice: t.menuItemId ? dto.itemPrices?.[t.menuItemId] : null,
              menuItemId: t.menuItemId ?? null,
              menuCategoryId: t.menuCategoryId ?? null,
            })),
          },
        },
        include: {
          targets: {
            select: {
              menuItemId: true,
              menuCategoryId: true,
              fixedPrice: true,
            },
          },
        },
      });
      return rule;
    });

    const timeZone = await loadBranchTimezone(this.prisma, context.branchId!);
    return { data: this.toDto(created, timeZone, new Date()) };
  }

  async update(
    userId: string,
    ruleId: string,
    dto: UpdateMenuPriceRuleDto,
  ): Promise<MenuPriceRuleResponseDto> {
    const context = await this.requireAdmin(userId);
    const existing = await this.findRule(context, ruleId);
    const scheduleKind = dto.scheduleKind ?? existing.scheduleKind;
    const scopeKind = dto.scopeKind ?? existing.scopeKind;

    const merged = {
      scheduleKind,
      daysOfWeek: dto.daysOfWeek ?? existing.daysOfWeek,
      startLocalTime:
        dto.startLocalTime !== undefined
          ? dto.startLocalTime
          : formatLocalTime(existing.startLocalTime),
      endLocalTime:
        dto.endLocalTime !== undefined
          ? dto.endLocalTime
          : formatLocalTime(existing.endLocalTime),
      startsAt:
        dto.startsAt !== undefined
          ? dto.startsAt
          : (existing.startsAt?.toISOString() ?? null),
      endsAt:
        dto.endsAt !== undefined
          ? dto.endsAt
          : (existing.endsAt?.toISOString() ?? null),
      adjustmentKind: dto.adjustmentKind ?? existing.adjustmentKind,
      adjustmentValue: dto.adjustmentValue ?? Number(existing.adjustmentValue),
      scopeKind,
      menuItemIds: dto.menuItemIds,
      menuCategoryIds: dto.menuCategoryIds,
    };
    this.validateDto(merged as CreateMenuPriceRuleDto);
    const ids =
      dto.menuItemIds ??
      existing.targets.flatMap((t) => (t.menuItemId ? [t.menuItemId] : []));
    this.validateItemPrices({
      ...merged,
      menuItemIds: ids,
      itemPrices: dto.itemPrices,
    });
    const previousPrices = new Map(
      existing.targets.map((t) => [t.menuItemId, t.fixedPrice]),
    );
    // Keep overrides on partial edits, but never carry ETB values into percentages.
    const keepOverrides = merged.adjustmentKind === existing.adjustmentKind;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (
        dto.scopeKind ||
        dto.menuItemIds ||
        dto.menuCategoryIds ||
        dto.itemPrices ||
        merged.adjustmentKind !== existing.adjustmentKind
      ) {
        await tx.menuPriceRuleTarget.deleteMany({ where: { ruleId } });
        const targets = await this.buildTargets(
          tx,
          context,
          scopeKind,
          dto.menuItemIds ??
            existing.targets
              .map((t) => t.menuItemId)
              .filter((id): id is string => Boolean(id)),
          dto.menuCategoryIds ??
            existing.targets
              .map((t) => t.menuCategoryId)
              .filter((id): id is string => Boolean(id)),
        );
        if (targets.length) {
          await tx.menuPriceRuleTarget.createMany({
            data: targets.map((t) => ({
              tenantId: context.tenantId!,
              ruleId,
              fixedPrice:
                scopeKind === 'ITEMS' && t.menuItemId
                  ? (dto.itemPrices?.[t.menuItemId] ??
                    (keepOverrides ? previousPrices.get(t.menuItemId) : null))
                  : null,
              menuItemId: t.menuItemId ?? null,
              menuCategoryId: t.menuCategoryId ?? null,
            })),
          });
        }
      }

      return tx.menuPriceRule.update({
        where: { id: ruleId },
        data: {
          ...(dto.name != null ? { name: dto.name.trim() } : {}),
          ...(dto.status != null ? { status: dto.status } : {}),
          ...(dto.scheduleKind != null
            ? { scheduleKind: dto.scheduleKind }
            : {}),
          ...(dto.daysOfWeek != null ? { daysOfWeek: dto.daysOfWeek } : {}),
          ...(dto.startLocalTime !== undefined
            ? {
                startLocalTime: dto.startLocalTime
                  ? parseLocalTime(dto.startLocalTime)
                  : null,
              }
            : {}),
          ...(dto.endLocalTime !== undefined
            ? {
                endLocalTime: dto.endLocalTime
                  ? parseLocalTime(dto.endLocalTime)
                  : null,
              }
            : {}),
          ...(dto.startsAt !== undefined
            ? { startsAt: dto.startsAt ? new Date(dto.startsAt) : null }
            : {}),
          ...(dto.endsAt !== undefined
            ? { endsAt: dto.endsAt ? new Date(dto.endsAt) : null }
            : {}),
          ...(dto.adjustmentKind != null
            ? { adjustmentKind: dto.adjustmentKind }
            : {}),
          ...(dto.adjustmentValue != null
            ? { adjustmentValue: new Prisma.Decimal(dto.adjustmentValue) }
            : {}),
          ...(dto.scopeKind != null ? { scopeKind: dto.scopeKind } : {}),
          ...(dto.priority != null ? { priority: dto.priority } : {}),
        },
        include: {
          targets: {
            select: {
              menuItemId: true,
              menuCategoryId: true,
              fixedPrice: true,
            },
          },
        },
      });
    });

    const timeZone = await loadBranchTimezone(this.prisma, context.branchId!);
    return { data: this.toDto(updated, timeZone, new Date()) };
  }

  async end(userId: string, ruleId: string): Promise<{ success: boolean }> {
    const context = await this.requireAdmin(userId);
    await this.findRule(context, ruleId);
    await this.prisma.menuPriceRule.update({
      where: { id: ruleId },
      data: { status: 'ENDED' },
    });
    return { success: true };
  }

  async preview(
    userId: string,
    atIso?: string,
  ): Promise<MenuPriceRulePreviewResponseDto> {
    const context = await this.requireAdmin(userId);
    const timeZone = await loadBranchTimezone(this.prisma, context.branchId!);
    const at = atIso ? new Date(atIso) : new Date();
    const rules = await loadBranchPriceRules(
      this.prisma,
      context.tenantId!,
      context.branchId!,
      ['ACTIVE'],
    );
    const items = await this.prisma.menuItem.findMany({
      where: {
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        menu: { branchId: context.branchId! },
      },
      select: {
        id: true,
        name: true,
        currentPrice: true,
        menuCategoryId: true,
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      take: 80,
    });

    return {
      at: at.toISOString(),
      timeZone,
      items: items.map((item) => {
        const best = pickBestTimedRule(
          rules,
          item.id,
          item.menuCategoryId,
          at,
          timeZone,
        );
        const adjusted = best
          ? applyTimedAdjustment(
              item.currentPrice,
              best.adjustmentKind,
              best.adjustmentValue,
            )
          : new Prisma.Decimal(item.currentPrice);
        return {
          id: item.id,
          name: item.name,
          basePrice: money(item.currentPrice),
          adjustedPrice: money(adjusted),
          ruleId: best?.id ?? null,
          ruleName: best?.name ?? null,
        };
      }),
    };
  }

  private async buildTargets(
    tx: Prisma.TransactionClient,
    context: AuthContextDto,
    scopeKind: string,
    menuItemIds?: string[],
    menuCategoryIds?: string[],
  ): Promise<
    Array<{ menuItemId?: string; menuCategoryId?: string; tenantId?: string }>
  > {
    if (scopeKind === 'ALL_ITEMS') return [];
    if (scopeKind === 'ITEMS') {
      const ids = [...new Set(menuItemIds ?? [])];
      if (!ids.length) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { menuItemIds: 'required' },
        });
      }
      const found = await tx.menuItem.count({
        where: {
          id: { in: ids },
          tenantId: context.tenantId!,
          menu: { branchId: context.branchId! },
        },
      });
      if (found !== ids.length) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { menuItemIds: 'invalid' },
        });
      }
      return ids.map((menuItemId) => ({ menuItemId }));
    }
    if (scopeKind === 'CATEGORIES') {
      const ids = [...new Set(menuCategoryIds ?? [])];
      if (!ids.length) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { menuCategoryIds: 'required' },
        });
      }
      const found = await tx.menuCategory.count({
        where: {
          id: { in: ids },
          tenantId: context.tenantId!,
          menu: { branchId: context.branchId! },
        },
      });
      if (found !== ids.length) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { menuCategoryIds: 'invalid' },
        });
      }
      return ids.map((menuCategoryId) => ({ menuCategoryId }));
    }
    return [];
  }

  private validateDto(
    dto: Partial<CreateMenuPriceRuleDto> & {
      scheduleKind: string;
      adjustmentKind?: string;
      adjustmentValue?: number;
    },
  ) {
    if (dto.scheduleKind === 'RECURRING') {
      if (!dto.daysOfWeek?.length) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { daysOfWeek: 'required' },
        });
      }
      if (!dto.startLocalTime || !dto.endLocalTime) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { startLocalTime: 'required', endLocalTime: 'required' },
        });
      }
    }
    if (dto.scheduleKind === 'ONE_OFF') {
      if (!dto.startsAt || !dto.endsAt) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { startsAt: 'required', endsAt: 'required' },
        });
      }
      if (new Date(dto.startsAt).getTime() >= new Date(dto.endsAt).getTime()) {
        throw new UnprocessableEntityException({
          status: 422,
          errors: { endsAt: 'must_be_after_startsAt' },
        });
      }
    }
    if (
      (dto.adjustmentKind === 'PERCENT_OFF' ||
        dto.adjustmentKind === 'PERCENT_ON') &&
      dto.adjustmentValue != null &&
      dto.adjustmentValue > 100
    ) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { adjustmentValue: 'max_100' },
      });
    }
  }

  private validateItemPrices(dto: {
    scopeKind: string;
    adjustmentKind: string;
    menuItemIds?: string[];
    itemPrices?: Record<string, number>;
  }) {
    const prices = dto.itemPrices;
    if (prices == null) return;
    const ids = new Set(dto.menuItemIds);
    if (
      dto.scopeKind !== 'ITEMS' ||
      !ids.size ||
      Object.keys(prices).length !== ids.size ||
      Object.entries(prices).some(
        ([id, price]) =>
          !ids.has(id) ||
          typeof price !== 'number' ||
          !Number.isFinite(price) ||
          price < 0 ||
          ((dto.adjustmentKind === 'PERCENT_OFF' ||
            dto.adjustmentKind === 'PERCENT_ON') &&
            price > 100) ||
          price > Number.MAX_SAFE_INTEGER / 100 ||
          new Prisma.Decimal(price).decimalPlaces() > 2,
      )
    ) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { itemPrices: 'invalid' },
      });
    }
  }

  private async findRule(context: AuthContextDto, ruleId: string) {
    const row = await this.prisma.menuPriceRule.findFirst({
      where: {
        id: ruleId,
        tenantId: context.tenantId!,
        branchId: context.branchId!,
      },
      include: {
        targets: {
          select: { menuItemId: true, menuCategoryId: true, fixedPrice: true },
        },
      },
    });
    if (!row) throw new NotFoundException('Price rule not found.');
    return row;
  }

  private toDto(
    row: {
      id: string;
      name: string;
      status: string;
      scheduleKind: string;
      daysOfWeek: number[];
      startLocalTime: Date | null;
      endLocalTime: Date | null;
      startsAt: Date | null;
      endsAt: Date | null;
      adjustmentKind: string;
      adjustmentValue: Prisma.Decimal;
      scopeKind: string;
      priority: number;
      createdAt: Date;
      updatedAt: Date;
      targets: Array<{
        fixedPrice: Prisma.Decimal | null;
        menuItemId: string | null;
        menuCategoryId: string | null;
      }>;
    },
    timeZone: string,
    now: Date,
  ): MenuPriceRuleDto {
    const like: TimedPriceRuleLike = {
      id: row.id,
      name: row.name,
      status: asTimedRuleStatus(row.status),
      scheduleKind: asTimedScheduleKind(row.scheduleKind),
      daysOfWeek: row.daysOfWeek ?? [],
      startLocalTime: row.startLocalTime,
      endLocalTime: row.endLocalTime,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      adjustmentKind: asTimedAdjustmentKind(row.adjustmentKind),
      adjustmentValue: row.adjustmentValue,
      scopeKind: asTimedScopeKind(row.scopeKind),
      priority: row.priority,
      updatedAt: row.updatedAt,
      targets: row.targets,
    };
    return {
      id: row.id,
      name: row.name,
      status: asTimedRuleStatus(row.status),
      scheduleKind: like.scheduleKind,
      daysOfWeek: like.daysOfWeek,
      startLocalTime: formatLocalTime(row.startLocalTime),
      endLocalTime: formatLocalTime(row.endLocalTime),
      startsAt: row.startsAt?.toISOString() ?? null,
      endsAt: row.endsAt?.toISOString() ?? null,
      adjustmentKind: like.adjustmentKind,
      adjustmentValue: money(row.adjustmentValue),
      scopeKind: like.scopeKind,
      priority: row.priority,
      targets: row.targets.map((t) => ({
        fixedPrice: t.fixedPrice == null ? null : money(t.fixedPrice),
        menuItemId: t.menuItemId,
        menuCategoryId: t.menuCategoryId,
      })),
      isActiveNow: ruleIsActiveAt(like, now, timeZone),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async requireAdmin(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Menu',
      'Menu admin is for managers.',
    );
    return context;
  }
}

function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

function parseLocalTime(value?: string | null): Date {
  if (!value) {
    throw new UnprocessableEntityException({
      status: 422,
      errors: { localTime: 'required' },
    });
  }
  const m = value.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) {
    throw new UnprocessableEntityException({
      status: 422,
      errors: { localTime: 'invalid' },
    });
  }
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 23 || minutes > 59) {
    throw new UnprocessableEntityException({
      status: 422,
      errors: { localTime: 'invalid' },
    });
  }
  return new Date(Date.UTC(1970, 0, 1, hours, minutes, 0));
}

function formatLocalTime(value: Date | null): string | null {
  if (!value) return null;
  const h = value.getUTCHours().toString().padStart(2, '0');
  const m = value.getUTCMinutes().toString().padStart(2, '0');
  return `${h}:${m}`;
}
