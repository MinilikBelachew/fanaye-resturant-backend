import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import {
  CreateCustomUnitDto,
  CreateUnitConversionDto,
  UpdateCustomUnitDto,
  UpdateUnitConversionDto,
} from '../dto/inventory.dto';
import { compatibleUnitCodes, ensureSizedPackUnits } from '../units';
import { InventoryAccessService } from '../access/inventory-access.service';

function dec(n: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function num(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

@Injectable()
export class InventoryUnitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly access: InventoryAccessService,
  ) {}

  async listUnits(userId: string) {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId) {
      throw new ForbiddenException('No restaurant on this account.');
    }
    await ensureSizedPackUnits(this.prisma);
    const units = await this.prisma.inventoryUnit.findMany({
      where: {
        status: 'ACTIVE',
        OR: [{ tenantId: null }, { tenantId: ctx.tenantId! }],
      },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    });
    return {
      data: units.map((u) => ({
        id: u.id,
        code: u.code,
        name: u.name,
        category: u.category,
        sortOrder: u.sortOrder,
        isBuiltIn: u.tenantId == null,
      })),
    };
  }

  async listCompatibleUnits(userId: string, baseUnit: string) {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId) {
      throw new ForbiddenException('No restaurant on this account.');
    }
    await ensureSizedPackUnits(this.prisma);
    const codes = await compatibleUnitCodes(
      this.prisma,
      ctx.tenantId!,
      baseUnit,
    );
    const units = await this.prisma.inventoryUnit.findMany({
      where: {
        code: { in: codes },
        status: 'ACTIVE',
        OR: [{ tenantId: null }, { tenantId: ctx.tenantId! }],
      },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    });
    return {
      data: units.map((u) => ({
        id: u.id,
        code: u.code,
        name: u.name,
        category: u.category,
        sortOrder: u.sortOrder,
        isBuiltIn: u.tenantId == null,
        tenantId: u.tenantId,
      })),
    };
  }

  async createCustomUnit(userId: string, dto: CreateCustomUnitDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['catalog', 'manage'],
      message: 'Not allowed to manage units.',
    });
    this.access.assertUnitCatalogRole(
      ctx,
      'Only owners, managers, F&B, or store managers can manage units.',
    );
    const code = dto.code.trim().toLowerCase();
    const globalClash = await this.prisma.inventoryUnit.findFirst({
      where: { code, tenantId: null },
    });
    if (globalClash) {
      throw new ConflictException(
        `"${code}" is a built-in unit and cannot be redefined.`,
      );
    }
    try {
      const created = await this.prisma.inventoryUnit.create({
        data: {
          tenantId: ctx.tenantId!,
          code,
          name: dto.name.trim(),
          category: dto.category,
          sortOrder: dto.sortOrder ?? 0,
        },
      });
      return { data: this.toUnitDto(created) };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(`Unit "${code}" already exists.`);
      }
      throw error;
    }
  }

  async updateCustomUnit(userId: string, id: string, dto: UpdateCustomUnitDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['catalog', 'manage'],
      message: 'Not allowed to manage units.',
    });
    this.access.assertUnitCatalogRole(
      ctx,
      'Only owners, managers, F&B, or store managers can manage units.',
    );
    const unit = await this.prisma.inventoryUnit.findFirst({
      where: { id, tenantId: ctx.tenantId! },
    });
    if (!unit) {
      throw new NotFoundException(
        'Custom unit not found. Built-in units cannot be edited.',
      );
    }
    const updated = await this.prisma.inventoryUnit.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.category !== undefined ? { category: dto.category } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
      },
    });
    return { data: this.toUnitDto(updated) };
  }

  async deleteCustomUnit(userId: string, id: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['catalog', 'manage'],
      message: 'Not allowed to manage units.',
    });
    this.access.assertUnitCatalogRole(
      ctx,
      'Only owners, managers, F&B, or store managers can manage units.',
    );
    const unit = await this.prisma.inventoryUnit.findFirst({
      where: { id, tenantId: ctx.tenantId! },
    });
    if (!unit) {
      throw new NotFoundException(
        'Custom unit not found. Built-in units cannot be deleted.',
      );
    }
    await this.prisma.inventoryUnit.update({
      where: { id },
      data: { status: 'INACTIVE' },
    });
    return { success: true };
  }

  async listUnitConversions(userId: string) {
    const ctx = await this.identity.getByUserId(userId);
    if (!ctx.tenantId) {
      throw new ForbiddenException('No restaurant on this account.');
    }
    const rows = await this.prisma.inventoryUnitConversion.findMany({
      where: { tenantId: ctx.tenantId! },
      orderBy: [{ fromUnit: 'asc' }, { toUnit: 'asc' }],
    });
    return {
      data: rows.map((r) => ({
        id: r.id,
        fromUnit: r.fromUnit,
        toUnit: r.toUnit,
        factor: num(r.factor),
        status: r.status,
      })),
    };
  }

  async createUnitConversion(userId: string, dto: CreateUnitConversionDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['catalog', 'manage'],
      message: 'Not allowed to manage unit conversions.',
    });
    this.access.assertUnitCatalogRole(
      ctx,
      'Only owners, managers, F&B, or store managers can manage unit conversions.',
    );
    const fromUnit = dto.fromUnit.trim();
    const toUnit = dto.toUnit.trim();
    if (fromUnit === toUnit) {
      throw new BadRequestException('fromUnit and toUnit must differ.');
    }
    await this.assertUnitCodeKnown(ctx.tenantId!, fromUnit);
    await this.assertUnitCodeKnown(ctx.tenantId!, toUnit);
    try {
      const created = await this.prisma.inventoryUnitConversion.create({
        data: {
          tenantId: ctx.tenantId!,
          fromUnit,
          toUnit,
          factor: dec(dto.factor),
          createdByMembershipId: ctx.staffMembershipId,
        },
      });
      return { data: this.toConversionDto(created) };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          `A conversion for ${fromUnit} → ${toUnit} already exists.`,
        );
      }
      throw error;
    }
  }

  async updateUnitConversion(
    userId: string,
    id: string,
    dto: UpdateUnitConversionDto,
  ) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['catalog', 'manage'],
      message: 'Not allowed to manage unit conversions.',
    });
    this.access.assertUnitCatalogRole(
      ctx,
      'Only owners, managers, F&B, or store managers can manage unit conversions.',
    );
    const existing = await this.prisma.inventoryUnitConversion.findFirst({
      where: { id, tenantId: ctx.tenantId! },
    });
    if (!existing) throw new NotFoundException('Unit conversion not found.');
    const updated = await this.prisma.inventoryUnitConversion.update({
      where: { id },
      data: {
        ...(dto.factor !== undefined ? { factor: dec(dto.factor) } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
      },
    });
    return { data: this.toConversionDto(updated) };
  }

  async deleteUnitConversion(userId: string, id: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
      action: ['catalog', 'manage'],
      message: 'Not allowed to manage unit conversions.',
    });
    this.access.assertUnitCatalogRole(
      ctx,
      'Only owners, managers, F&B, or store managers can manage unit conversions.',
    );
    const existing = await this.prisma.inventoryUnitConversion.findFirst({
      where: { id, tenantId: ctx.tenantId! },
    });
    if (!existing) throw new NotFoundException('Unit conversion not found.');
    await this.prisma.inventoryUnitConversion.update({
      where: { id },
      data: { status: 'INACTIVE' },
    });
    return { success: true };
  }

  private async assertUnitCodeKnown(tenantId: string, code: string) {
    const unit = await this.prisma.inventoryUnit.findFirst({
      where: { code, OR: [{ tenantId: null }, { tenantId }] },
    });
    if (!unit) {
      throw new BadRequestException(
        `Unknown unit "${code}". Create it under Units first.`,
      );
    }
  }

  private toUnitDto(row: {
    id: string;
    code: string;
    name: string;
    category: string;
    sortOrder: number;
    status: string;
    tenantId?: string | null;
  }) {
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      category: row.category,
      sortOrder: row.sortOrder,
      status: row.status,
      isBuiltIn: row.tenantId == null,
    };
  }

  private toConversionDto(row: {
    id: string;
    fromUnit: string;
    toUnit: string;
    factor: Prisma.Decimal;
    status: string;
  }) {
    return {
      id: row.id,
      fromUnit: row.fromUnit,
      toUnit: row.toUnit,
      factor: num(row.factor),
      status: row.status,
    };
  }
}
