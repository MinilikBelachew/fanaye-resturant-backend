import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { IdentityContextService } from '../identity/identity-context.service';
import {
  MenuEngineeringQueryDto,
  MenuEngineeringResponseDto,
  MenuEngineeringTargetsDto,
  UpdateMenuEngineeringTargetsDto,
} from './dto/menu-engineering.dto';
import { MenuEngineeringAnalyticsService } from './analytics/menu-engineering-analytics.service';
import { MenuEngineeringTargetsService } from './targets/menu-engineering-targets.service';

@Injectable()
export class MenuEngineeringService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly targets: MenuEngineeringTargetsService,
    private readonly analytics: MenuEngineeringAnalyticsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Targets (tenant settings)
  // ---------------------------------------------------------------------------

  async getTargets(userId: string): Promise<MenuEngineeringTargetsDto> {
    return this.targets.getTargets(userId);
  }

  async updateTargets(
    userId: string,
    dto: UpdateMenuEngineeringTargetsDto,
  ): Promise<MenuEngineeringTargetsDto> {
    return this.targets.updateTargets(userId, dto);
  }

  // ---------------------------------------------------------------------------
  // Analytics
  // ---------------------------------------------------------------------------

  async getAnalytics(
    userId: string,
    query: MenuEngineeringQueryDto,
  ): Promise<MenuEngineeringResponseDto> {
    return this.analytics.getAnalytics(userId, query);
  }
}
