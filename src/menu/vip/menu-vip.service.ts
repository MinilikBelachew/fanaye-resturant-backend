import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { UpdateDefaultVipPercentDto } from '../dto/menu-item.dto';
import { VipPricingResponseDto } from '../dto/menu-item-response.dto';
import { MenuAccessService } from '../access/menu-access.service';
import { MenuReadsService } from '../reads/menu-reads.service';

@Injectable()
export class MenuVipService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: MenuAccessService,
    private readonly reads: MenuReadsService,
  ) {}

  async updateDefaultVipPercent(
    userId: string,
    dto: UpdateDefaultVipPercentDto,
  ): Promise<VipPricingResponseDto> {
    const context = await this.access.requireAdmin(userId);
    await this.prisma.tenantSettings.upsert({
      where: { tenantId: context.tenantId! },
      create: {
        tenantId: context.tenantId!,
        defaultVipPercent: new Prisma.Decimal(dto.defaultVipPercent),
        updatedByMembershipId: context.staffMembershipId ?? null,
      },
      update: {
        defaultVipPercent: new Prisma.Decimal(dto.defaultVipPercent),
        updatedByMembershipId: context.staffMembershipId ?? null,
        settingsVersion: { increment: 1 },
      },
    });
    return this.reads.getVipPricing(userId);
  }
}
