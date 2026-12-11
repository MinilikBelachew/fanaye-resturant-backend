import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { PLATFORM_ROLE_CODE } from '../identity/identity.constants';
import {
  DEFAULT_ENABLED_PAYMENT_BANK_KEYS,
  normalizeBankKey,
  parseBankKeyList,
} from './payment-banks.constants';
import {
  CreatePaymentBankDto,
  PaymentBankDto,
  UpdatePaymentBankDto,
} from './dto/payment-banks.dto';

const SUPER_ADMIN_ROLES = new Set([
  PLATFORM_ROLE_CODE,
  'PLATFORM_ADMIN',
  'SUPER_ADMIN',
]);

@Injectable()
export class PaymentBanksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
  ) {}

  private async assertSuperAdmin(userId: string) {
    const context = await this.identity.getByUserId(userId);
    if (!SUPER_ADMIN_ROLES.has(context.roleCode ?? '')) {
      throw new ForbiddenException('Super admin access required.');
    }
    return context;
  }

  private toDto(row: {
    id: string;
    key: string;
    label: string;
    transferChannelHint: string;
    verifierSupported: boolean;
    sortOrder: number;
    active: boolean;
  }): PaymentBankDto {
    return {
      id: row.id,
      key: row.key,
      label: row.label,
      transferChannelHint: row.transferChannelHint,
      verifierSupported: row.verifierSupported,
      sortOrder: row.sortOrder,
      active: row.active,
    };
  }

  async listCatalog(userId: string, opts?: { includeInactive?: boolean }) {
    await this.assertSuperAdmin(userId);
    const rows = await this.prisma.paymentBank.findMany({
      where: opts?.includeInactive ? undefined : { active: true },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
    });
    return { data: rows.map((r) => this.toDto(r)) };
  }

  /** Active catalog only — used by create-tenant UI and public-ish lookups. */
  async listActiveCatalog() {
    const rows = await this.prisma.paymentBank.findMany({
      where: { active: true },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
    });
    return { data: rows.map((r) => this.toDto(r)) };
  }

  async createBank(userId: string, dto: CreatePaymentBankDto) {
    await this.assertSuperAdmin(userId);
    const key = normalizeBankKey(dto.key);
    if (!key) {
      throw new BadRequestException('Bank key is required.');
    }
    const existing = await this.prisma.paymentBank.findUnique({
      where: { key },
    });
    if (existing) {
      throw new BadRequestException(`Bank key "${key}" already exists.`);
    }
    const row = await this.prisma.paymentBank.create({
      data: {
        key,
        label: dto.label.trim(),
        transferChannelHint: dto.transferChannelHint ?? 'BANK',
        verifierSupported: dto.verifierSupported ?? false,
        sortOrder: dto.sortOrder ?? 100,
        active: dto.active ?? true,
      },
    });
    return { data: this.toDto(row) };
  }

  async updateBank(userId: string, id: string, dto: UpdatePaymentBankDto) {
    await this.assertSuperAdmin(userId);
    const existing = await this.prisma.paymentBank.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Payment bank not found.');
    }
    const row = await this.prisma.paymentBank.update({
      where: { id },
      data: {
        ...(dto.label !== undefined ? { label: dto.label.trim() } : {}),
        ...(dto.transferChannelHint !== undefined
          ? { transferChannelHint: dto.transferChannelHint }
          : {}),
        ...(dto.verifierSupported !== undefined
          ? { verifierSupported: dto.verifierSupported }
          : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
      },
    });
    return { data: this.toDto(row) };
  }

  /**
   * Resolve banks enabled for a branch (branch override → tenant → active catalog).
   */
  async resolveForBranch(tenantId: string, branchId: string) {
    const [catalog, tenantSettings, branchSettings] = await Promise.all([
      this.prisma.paymentBank.findMany({
        where: { active: true },
        orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
      }),
      this.prisma.tenantSettings.findUnique({
        where: { tenantId },
        select: { enabledPaymentBankKeys: true },
      }),
      this.prisma.branchSettings.findUnique({
        where: { branchId },
        select: { enabledPaymentBankKeysJson: true },
      }),
    ]);

    const tenantKeys =
      parseBankKeyList(tenantSettings?.enabledPaymentBankKeys) ??
      [...DEFAULT_ENABLED_PAYMENT_BANK_KEYS];

    const branchOverride = parseBankKeyList(
      branchSettings?.enabledPaymentBankKeysJson,
    );
    const enabledKeys =
      branchOverride != null ? branchOverride : tenantKeys;

    const enabledSet = new Set(enabledKeys.map((k) => k.toLowerCase()));
    const banks = catalog
      .filter((b) => enabledSet.has(b.key.toLowerCase()))
      .map((r) => this.toDto(r));

    return {
      data: {
        tenantId,
        branchId,
        source:
          branchSettings?.enabledPaymentBankKeysJson != null
            ? ('branch' as const)
            : ('tenant' as const),
        enabledKeys: banks.map((b) => b.key),
        banks,
      },
    };
  }

  async resolveForCurrentUser(userId: string, branchId?: string) {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('Tenant context required.');
    }
    const resolvedBranchId = branchId || context.branchId;
    if (!resolvedBranchId) {
      throw new BadRequestException('Branch context required.');
    }
    if (
      !SUPER_ADMIN_ROLES.has(context.roleCode ?? '') &&
      context.tenantId
    ) {
      const branch = await this.prisma.branch.findFirst({
        where: { id: resolvedBranchId, tenantId: context.tenantId },
        select: { id: true },
      });
      if (!branch) {
        throw new NotFoundException('Branch not found.');
      }
    }
    return this.resolveForBranch(context.tenantId, resolvedBranchId);
  }

  async assertBankEnabledForBranch(
    tenantId: string,
    branchId: string,
    bankKey: string | null | undefined,
  ) {
    const key = normalizeBankKey(bankKey);
    if (!key) {
      throw new BadRequestException('Bank provider is required.');
    }
    const resolved = await this.resolveForBranch(tenantId, branchId);
    if (!resolved.data.enabledKeys.includes(key)) {
      throw new BadRequestException(
        `Bank "${key}" is not enabled for this branch.`,
      );
    }
    return resolved.data.banks.find((b) => b.key === key)!;
  }

  async setTenantEnabledBanks(tenantId: string, keys: string[]) {
    const normalized = this.validateEnabledKeys(keys);
    await this.prisma.tenantSettings.upsert({
      where: { tenantId },
      create: {
        tenantId,
        enabledPaymentBankKeys: normalized,
      },
      update: {
        enabledPaymentBankKeys: normalized,
      },
    });
    return { enabledPaymentBankKeys: normalized };
  }

  async setBranchEnabledBanksAsUser(
    userId: string,
    branchId: string,
    keys: string[] | null | undefined,
  ) {
    const context = await this.identity.getByUserId(userId);
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, tenantId: true },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found.');
    }
    const isSuper = SUPER_ADMIN_ROLES.has(context.roleCode ?? '');
    if (!isSuper && context.tenantId !== branch.tenantId) {
      throw new ForbiddenException('Branch not in your tenant.');
    }
    if (!isSuper) {
      const role = (context.roleCode ?? '').toUpperCase();
      const canManage =
        role.includes('MANAGER') ||
        role.includes('OWNER') ||
        role === 'ADMIN' ||
        role === 'RESTAURANT_ADMIN' ||
        role === 'FNB_MANAGER';
      if (!canManage) {
        throw new ForbiddenException(
          'Only managers can update branch payment banks.',
        );
      }
    }
    return this.setBranchEnabledBanks(branchId, keys);
  }

  async setTenantEnabledBanksAsUser(
    userId: string,
    tenantId: string,
    keys: string[],
  ) {
    const context = await this.identity.getByUserId(userId);
    const isSuper = SUPER_ADMIN_ROLES.has(context.roleCode ?? '');
    if (!isSuper && context.tenantId !== tenantId) {
      throw new ForbiddenException('Tenant access required.');
    }
    if (!isSuper) {
      const role = (context.roleCode ?? '').toUpperCase();
      const canManage =
        role.includes('MANAGER') ||
        role.includes('OWNER') ||
        role === 'ADMIN' ||
        role === 'RESTAURANT_ADMIN' ||
        role === 'FNB_MANAGER';
      if (!canManage) {
        throw new ForbiddenException(
          'Only managers can update payment banks.',
        );
      }
    }
    return this.setTenantEnabledBanks(tenantId, keys);
  }

  /** @deprecated use setTenantEnabledBanksAsUser */
  async setTenantEnabledBanksAsSuperAdmin(
    userId: string,
    tenantId: string,
    keys: string[],
  ) {
    return this.setTenantEnabledBanksAsUser(userId, tenantId, keys);
  }

  async setBranchEnabledBanks(
    branchId: string,
    keys: string[] | null | undefined,
  ) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, tenantId: true },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found.');
    }

    // null / undefined → clear override (inherit tenant)
    const value =
      keys === null || keys === undefined
        ? null
        : this.validateEnabledKeys(keys);

    const jsonValue =
      value === null
        ? Prisma.DbNull
        : (value as Prisma.InputJsonValue);

    await this.prisma.branchSettings.upsert({
      where: { branchId },
      create: {
        branchId,
        tenantId: branch.tenantId,
        ...(value !== null
          ? { enabledPaymentBankKeysJson: value as Prisma.InputJsonValue }
          : {}),
      },
      update: {
        enabledPaymentBankKeysJson: jsonValue,
      },
    });

    return this.resolveForBranch(branch.tenantId, branchId);
  }

  private validateEnabledKeys(keys: string[]): string[] {
    const normalized = [
      ...new Set(
        keys
          .map((k) => normalizeBankKey(k))
          .filter((k): k is string => !!k),
      ),
    ];
    if (normalized.length === 0) {
      throw new BadRequestException('Select at least one payment bank.');
    }
    return normalized;
  }

  async labelMap(): Promise<Map<string, string>> {
    const rows = await this.prisma.paymentBank.findMany({
      select: { key: true, label: true },
    });
    return new Map(rows.map((r) => [r.key.toLowerCase(), r.label]));
  }
}
