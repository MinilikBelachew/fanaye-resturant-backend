import { ForbiddenException, Injectable } from '@nestjs/common';
import { CaslService } from '../../casl/casl.service';
import { IdentityContextService } from '../../identity/identity-context.service';
import { MARKET_REPORTER_ROLE_CODE } from '../../identity/identity.constants';
import { SUPER_ADMIN_ROLES } from '../shared/market-prices.constants';

@Injectable()
export class MarketPricesAccessService {
  constructor(
    private readonly identityContext: IdentityContextService,
    private readonly caslService: CaslService,
  ) {}

  async getPlatformActor(userId: string) {
    const ctx = await this.identityContext.getByUserId(userId);
    const isSuperAdmin = SUPER_ADMIN_ROLES.has(ctx.roleCode);
    const isReporter = ctx.roleCode === MARKET_REPORTER_ROLE_CODE;

    if (!isSuperAdmin && !isReporter) {
      throw new ForbiddenException(
        'Platform Super Admin or Market Reporter access required.',
      );
    }

    const permSet = new Set(ctx.permissions ?? []);
    return {
      ctx,
      isSuperAdmin,
      isReporter,
      canUpdatePrices: isSuperAdmin || permSet.has('market.prices.update'),
      canManageItems: isSuperAdmin || permSet.has('market.items.manage'),
      canManageLocations:
        isSuperAdmin || permSet.has('market.locations.manage'),
    };
  }

  async getMyPlatformPermissions(userId: string) {
    const actor = await this.getPlatformActor(userId);
    return {
      roleCode: actor.ctx.roleCode,
      isSuperAdmin: actor.isSuperAdmin,
      canUpdatePrices: actor.canUpdatePrices,
      canManageItems: actor.canManageItems,
      canManageLocations: actor.canManageLocations,
    };
  }

  async assertTenantCanRead(userId: string) {
    const ctx = await this.identityContext.getByUserId(userId);
    if (
      SUPER_ADMIN_ROLES.has(ctx.roleCode) ||
      ctx.roleCode === MARKET_REPORTER_ROLE_CODE
    ) {
      return ctx;
    }
    if (!ctx.tenantId) {
      throw new ForbiddenException('Tenant context is required.');
    }
    const ability = this.caslService.abilityFor(ctx);
    if (!ability.can('read', 'MarketPrices')) {
      throw new ForbiddenException('Not allowed to read Market Prices.');
    }
    return ctx;
  }

  async assertSuperAdmin(userId: string) {
    const actor = await this.getPlatformActor(userId);
    if (!actor.isSuperAdmin) {
      throw new ForbiddenException('Super Admin access required.');
    }
    return actor;
  }
}
