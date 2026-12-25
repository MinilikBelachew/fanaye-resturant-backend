import {
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import { auditRange } from '../../billing/reconciliation';

@Injectable()
export class SuperAdminFinancialAuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
  ) {}

  async financialAudit(
    userId: string,
    tenantId: string,
    from: string,
    to: string,
    page?: string,
  ) {
    await this.access.verifySuperAdminAccess(userId);
    if (
      typeof tenantId !== 'string' ||
      !/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(
        tenantId,
      )
    )
      throw new BadRequestException('Select a restaurant.');
    return auditRange(this.prisma, userId, tenantId, undefined, from, to, page);
  }
}
