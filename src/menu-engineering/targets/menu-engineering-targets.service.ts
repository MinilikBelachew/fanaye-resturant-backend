import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  MenuEngineeringTargetsDto,
  UpdateMenuEngineeringTargetsDto,
} from '../dto/menu-engineering.dto';
import { MenuEngineeringAccessService } from '../access/menu-engineering-access.service';

@Injectable()
export class MenuEngineeringTargetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: MenuEngineeringAccessService,
  ) {}

  async getTargets(userId: string): Promise<MenuEngineeringTargetsDto> {
    const scope = await this.access.resolveScope(userId);
    return this.access.loadTargets(scope.tenantId);
  }

  async updateTargets(
    userId: string,
    dto: UpdateMenuEngineeringTargetsDto,
  ): Promise<MenuEngineeringTargetsDto> {
    const scope = await this.access.resolveScope(userId);
    const current = await this.access.loadTargets(scope.tenantId);

    const data = {
      targetFoodCostPercent:
        dto.targetFoodCostPercent ?? current.targetFoodCostPercent,
      foodCostAlertPercent:
        dto.foodCostAlertPercent ?? current.foodCostAlertPercent,
    };

    await this.prisma.tenantSettings.upsert({
      where: { tenantId: scope.tenantId },
      create: { tenantId: scope.tenantId, ...data },
      update: data,
    });

    return data;
  }
}
