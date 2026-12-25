import { ForbiddenException, Injectable } from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { IdentityContextService } from '../../identity/identity-context.service';

@Injectable()
export class ManagerReportsAccessService {
  constructor(
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async requireAdmin(userId: string) {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId || !context.staffMembershipId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Report',
      'Reports are for managers.',
    );
    return context;
  }
}
