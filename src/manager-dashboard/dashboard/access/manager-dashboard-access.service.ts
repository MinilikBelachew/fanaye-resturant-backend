import { ForbiddenException, Injectable } from '@nestjs/common';
import { CaslService } from '../../../casl/casl.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import { IdentityContextService } from '../../../identity/identity-context.service';

type TenantAuthContext = AuthContextDto & { tenantId: string };

@Injectable()
export class ManagerDashboardAccessService {
  constructor(
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async requireDashboard(userId: string): Promise<TenantAuthContext> {
    const context = await this.identity.getByUserId(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Dashboard',
      'Manager dashboard requires manager access.',
    );
    if (!context.tenantId) {
      throw new ForbiddenException(
        'No restaurant tenant on this account. Dashboard is tenant-scoped.',
      );
    }
    return context as TenantAuthContext;
  }

  async requireRevenue(userId: string): Promise<TenantAuthContext> {
    const context = await this.identity.getByUserId(userId);
    this.casl.assertCan(
      context,
      'manage',
      'Dashboard',
      'Branch revenue requires manager access.',
    );
    if (!context.tenantId) {
      throw new ForbiddenException(
        'No restaurant tenant on this account. Revenue is tenant-scoped.',
      );
    }
    return context as TenantAuthContext;
  }
}
