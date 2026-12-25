import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateDriverDto,
  InventoryListQueryDto,
  UpdateDriverDto,
} from '../dto/inventory.dto';
import { InventoryAccessService } from '../access/inventory-access.service';
import { pageOf } from '../inventory-page';

@Injectable()
export class InventoryDriversService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: InventoryAccessService,
  ) {}

  async listDrivers(userId: string, query: InventoryListQueryDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
    });
    const { page, limit, skip } = pageOf(query);
    const term = { contains: query.q?.trim(), mode: 'insensitive' as const };
    const where: Prisma.DriverWhereInput = {
      tenantId: ctx.tenantId!,
      ...(query.status ? { status: query.status } : {}),
      ...(term.contains
        ? {
            OR: [
              { displayName: term },
              { phone: term },
              { licencePlate: term },
              { vehicleDesc: term },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.driver.findMany({
        where,
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
      }),
      this.prisma.driver.count({ where }),
    ]);
    return {
      data: rows.map((d) => this.toDriverDto(d)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  async createDriver(userId: string, dto: CreateDriverDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can register drivers.',
    );
    const driver = await this.prisma.driver.create({
      data: {
        tenantId: ctx.tenantId!,
        displayName: dto.displayName.trim(),
        phone: dto.phone?.trim() || null,
        licencePlate: dto.licencePlate?.trim() || null,
        vehicleDesc: dto.vehicleDesc?.trim() || null,
        registeredByMembershipId: ctx.staffMembershipId,
      },
    });
    return { data: this.toDriverDto(driver) };
  }

  async updateDriver(userId: string, driverId: string, dto: UpdateDriverDto) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can update drivers.',
    );
    const existing = await this.prisma.driver.findFirst({
      where: { id: driverId, tenantId: ctx.tenantId! },
    });
    if (!existing) throw new NotFoundException('Driver not found.');
    const driver = await this.prisma.driver.update({
      where: { id: driverId },
      data: {
        ...(dto.displayName ? { displayName: dto.displayName.trim() } : {}),
        ...(dto.phone !== undefined
          ? { phone: dto.phone?.trim() || null }
          : {}),
        ...(dto.licencePlate !== undefined
          ? { licencePlate: dto.licencePlate?.trim() || null }
          : {}),
        ...(dto.vehicleDesc !== undefined
          ? { vehicleDesc: dto.vehicleDesc?.trim() || null }
          : {}),
        ...(dto.status ? { status: dto.status } : {}),
      },
    });
    return { data: this.toDriverDto(driver) };
  }

  async deleteDriver(userId: string, driverId: string) {
    const ctx = await this.access.requireInventoryAccess(userId, {
      requireBranch: false,
    });
    await this.access.assertCentralInventoryScope(
      ctx,
      'Only owners or central store managers can delete drivers.',
    );
    const existing = await this.prisma.driver.findFirst({
      where: { id: driverId, tenantId: ctx.tenantId! },
    });
    if (!existing) throw new NotFoundException('Driver not found.');
    await this.prisma.driver.delete({ where: { id: driverId } });
    return { success: true };
  }

  private toDriverDto(d: {
    id: string;
    tenantId: string;
    displayName: string;
    phone: string | null;
    licencePlate: string | null;
    vehicleDesc: string | null;
    status: string;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: d.id,
      displayName: d.displayName,
      phone: d.phone,
      licencePlate: d.licencePlate,
      vehicleDesc: d.vehicleDesc,
      status: d.status,
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };
  }
}
