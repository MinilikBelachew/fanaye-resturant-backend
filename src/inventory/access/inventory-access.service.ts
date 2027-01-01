import {
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslService } from '../../casl/casl.service';
import { AppAction } from '../../casl/casl-ability.types';
import { PrismaService } from '../../database/prisma.service';
import { AuthContextDto } from '../../identity/dto/auth-context.dto';
import { IdentityContextService } from '../../identity/identity-context.service';

@Injectable()
export class InventoryAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async findMainWarehouse(
    tenantId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    return db.inventoryLocation.findFirst({
      where: { tenantId, type: 'MAIN_WAREHOUSE', status: 'ACTIVE' },
      orderBy: { createdAt: 'asc' },
    });
  }

  async isCentralWarehouseFeatureEnabled(tenantId: string): Promise<boolean> {
    const ent = await this.prisma.tenantEntitlement.findFirst({
      where: {
        tenantId,
        entitlementKey: 'TENANT_PROFILE',
        effectiveTo: null,
      },
      select: { valueJson: true },
    });
    const val = ent?.valueJson;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return (val as Record<string, unknown>).featureCentralWarehouse !== false;
    }
    return true;
  }

  async hasCentralInventoryScope(ctx: AuthContextDto): Promise<boolean> {
    if (ctx.roleCode === 'OWNER_ADMIN') return true;
    if (ctx.roleCode !== 'STORE_MANAGER' || !ctx.tenantId) return false;
    const [featureOn, main] = await Promise.all([
      this.isCentralWarehouseFeatureEnabled(ctx.tenantId),
      this.findMainWarehouse(ctx.tenantId),
    ]);
    return featureOn && Boolean(main);
  }

  async assertCentralInventoryScope(
    ctx: AuthContextDto,
    message: string,
  ): Promise<void> {
    if (!(await this.hasCentralInventoryScope(ctx))) {
      throw new ForbiddenException(message);
    }
  }

  isCentralInventoryRole(roleCode?: string | null): boolean {
    return roleCode === 'OWNER_ADMIN' || roleCode === 'STORE_MANAGER';
  }

  assertCentralInventoryRole(ctx: AuthContextDto, message: string): void {
    if (!this.isCentralInventoryRole(ctx.roleCode)) {
      throw new ForbiddenException(message);
    }
  }

  isUnitCatalogRole(roleCode?: string | null): boolean {
    return (
      roleCode === 'OWNER_ADMIN' ||
      roleCode === 'STORE_MANAGER' ||
      roleCode === 'MANAGER' ||
      roleCode === 'FNB_MANAGER'
    );
  }

  assertUnitCatalogRole(ctx: AuthContextDto, message: string): void {
    if (!this.isUnitCatalogRole(ctx.roleCode)) {
      throw new ForbiddenException(message);
    }
  }

  async isCrossBranchPurchaser(ctx: AuthContextDto): Promise<boolean> {
    if (
      ctx.roleCode !== 'PURCHASER' ||
      !ctx.tenantId ||
      !ctx.staffMembershipId
    ) {
      return false;
    }
    const [featureOn, main, activeAssignment] = await Promise.all([
      this.isCentralWarehouseFeatureEnabled(ctx.tenantId),
      this.findMainWarehouse(ctx.tenantId),
      this.prisma.staffRoleAssignment.findFirst({
        where: {
          staffMembershipId: ctx.staffMembershipId,
          status: 'ACTIVE',
          revokedAt: null,
        },
        select: { branchId: true },
      }),
    ]);
    return featureOn && Boolean(main) && activeAssignment?.branchId === null;
  }

  assertNotPurchaserMutation(ctx: AuthContextDto, resource: string) {
    if (ctx.roleCode === 'PURCHASER') {
      throw new ForbiddenException(
        `Purchasers can add new ${resource}, but cannot edit or delete existing ones.`,
      );
    }
  }

  canManageVendors(ctx: AuthContextDto): boolean {
    return (
      this.isCentralInventoryRole(ctx.roleCode) ||
      ctx.roleCode === 'BRANCH_MANAGER' ||
      ctx.roleCode === 'MANAGER' ||
      ctx.roleCode === 'PURCHASER' ||
      this.casl.can(ctx, 'manage', 'Inventory') ||
      this.casl.can(ctx, 'receive', 'Inventory')
    );
  }

  assertVendorManageAccess(
    ctx: AuthContextDto,
    message = 'Only owners, store managers, or managers can register vendors.',
  ): void {
    if (!this.canManageVendors(ctx)) {
      throw new ForbiddenException(message);
    }
  }

  permissionCodeForInventoryAction(action: AppAction): string | null {
    switch (action) {
      case 'count':
        return 'inventory.count';
      case 'waste':
        return 'inventory.waste';
      case 'read':
        return 'inventory.view';
      case 'receive':
        return 'inventory.receive_purchase';
      default:
        return null;
    }
  }

  async requireInventoryAccess(
    userId: string,
    opts?: {
      requireBranch?: boolean;
      action?: AppAction | AppAction[];
      strictAction?: boolean;
      message?: string;
    },
  ): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('No restaurant on this account.');
    }
    const requireBranch = opts?.requireBranch !== false;
    if (requireBranch && !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    const actions = Array.isArray(opts?.action)
      ? opts.action
      : [opts?.action ?? 'manage'];
    const isElevated = this.casl.can(context, 'manage', 'all');
    let allowed: boolean;
    if (opts?.strictAction) {
      const perms = new Set(context.permissions ?? []);
      allowed =
        isElevated ||
        actions.some((action) => {
          const code = this.permissionCodeForInventoryAction(action);
          return code ? perms.has(code) : false;
        });
    } else {
      allowed =
        actions.some((action) => this.casl.can(context, action, 'Inventory')) ||
        this.casl.can(context, 'manage', 'Inventory') ||
        isElevated;
    }
    if (!allowed) {
      throw new ForbiddenException(
        opts?.message ??
          'Inventory is for managers, owners, and store managers.',
      );
    }
    return context;
  }

  /**
   * Food log: owner and managers always; cashier (and other roles) only
   * when inventory.waste is granted.
   */
  async requireFoodLogAccess(userId: string): Promise<AuthContextDto> {
    const context = await this.requireInventoryAccess(userId, {
      requireBranch: true,
      action: 'read',
      message: 'Food log is for managers, owners, and permitted staff.',
    });
    const role = context.roleCode ?? '';
    const alwaysAllowed =
      this.casl.can(context, 'manage', 'all') ||
      role === 'OWNER_ADMIN' ||
      role === 'MANAGER' ||
      role === 'FNB_MANAGER' ||
      role === 'BRANCH_MANAGER';
    if (alwaysAllowed) return context;
    const perms = new Set(context.permissions ?? []);
    if (perms.has('inventory.waste') || perms.has('inventory.manage')) {
      return context;
    }
    throw new ForbiddenException(
      'Food log is for managers, owners, and permitted staff.',
    );
  }

  async requireMaterialAccess(
    userId: string,
    action: AppAction = 'read',
  ): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId) {
      throw new ForbiddenException('No restaurant on this account.');
    }
    const allowed =
      this.casl.can(context, action, 'InventoryMaterial') ||
      this.casl.can(context, 'manage', 'InventoryMaterial') ||
      this.casl.can(context, 'issue', 'InventoryMaterial') ||
      this.casl.can(context, 'approve', 'InventoryMaterial') ||
      this.casl.can(context, 'return', 'InventoryMaterial') ||
      this.casl.can(context, 'manage', 'Inventory') ||
      this.casl.can(context, 'manage', 'all');
    if (!allowed) {
      throw new ForbiddenException(
        'Materials access requires kitchen or inventory permissions.',
      );
    }
    return context;
  }
}
