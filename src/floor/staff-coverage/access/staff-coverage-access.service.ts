import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { CaslService } from '../../../casl/casl.service';
import {
  actorMayAssignTables,
  loadFloorGrants,
} from '../../../common/floor-grants';
import { PrismaService } from '../../../database/prisma.service';
import { AuthContextDto } from '../../../identity/dto/auth-context.dto';
import { IdentityContextService } from '../../../identity/identity-context.service';
import { pinLookupHash } from '../../../auth/pin-lookup.util';

@Injectable()
export class StaffCoverageAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityContextService,
    private readonly casl: CaslService,
  ) {}

  async requireWaiter(
    context: AuthContextDto,
    membershipId: string,
    branchId?: string,
  ) {
    const targetBranchId = branchId || context.branchId!;
    const waiter = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        status: 'ACTIVE',
        branchAssignments: {
          some: { branchId: targetBranchId, status: 'ACTIVE' },
        },
        roleAssignments: {
          some: { status: 'ACTIVE', role: { code: 'WAITER' } },
        },
      },
    });
    if (!waiter) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { waiterMembershipId: 'invalid' },
      });
    }
    return waiter;
  }

  async resolveStaffScope(
    context: AuthContextDto,
    opts?: { scope?: string; branchId?: string },
  ): Promise<{ branchIds: string[]; scopeAll: boolean }> {
    const isOwner = context.roleCode === 'OWNER_ADMIN';
    if (isOwner && opts?.branchId) {
      const branch = await this.prisma.branch.findFirst({
        where: {
          id: opts.branchId,
          tenantId: context.tenantId!,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (!branch) {
        throw new NotFoundException('Branch not found.');
      }
      return { branchIds: [branch.id], scopeAll: false };
    }

    const scopeAll =
      isOwner && String(opts?.scope || '').toLowerCase() === 'all';
    if (scopeAll) {
      const branches = await this.prisma.branch.findMany({
        where: { tenantId: context.tenantId!, status: 'ACTIVE' },
        select: { id: true },
      });
      return {
        branchIds: branches.map((branch) => branch.id),
        scopeAll: true,
      };
    }

    return { branchIds: [context.branchId!], scopeAll: false };
  }

  async resolveCreateBranchId(
    context: AuthContextDto,
    branchId?: string,
  ): Promise<string> {
    if (!branchId || context.roleCode !== 'OWNER_ADMIN') {
      return context.branchId!;
    }
    const branch = await this.prisma.branch.findFirst({
      where: {
        id: branchId,
        tenantId: context.tenantId!,
        status: 'ACTIVE',
      },
      select: { id: true },
    });
    if (!branch) {
      throw new UnprocessableEntityException({
        status: 422,
        errors: { branchId: 'invalid' },
      });
    }
    return branch.id;
  }

  async resolveMembershipBranchId(
    context: AuthContextDto,
    membershipId: string,
  ): Promise<string> {
    if (context.roleCode !== 'OWNER_ADMIN') {
      return context.branchId!;
    }
    const assignment = await this.prisma.branchStaffAssignment.findFirst({
      where: {
        staffMembershipId: membershipId,
        status: 'ACTIVE',
        branch: { tenantId: context.tenantId! },
      },
      select: { branchId: true },
      orderBy: { assignedAt: 'asc' },
    });
    return assignment?.branchId ?? context.branchId!;
  }

  async requireTenantStaffAccess(
    context: AuthContextDto,
    membershipId: string,
  ): Promise<void> {
    if (context.roleCode === 'OWNER_ADMIN') {
      const membership = await this.prisma.tenantStaffMembership.findFirst({
        where: {
          id: membershipId,
          tenantId: context.tenantId!,
        },
        select: { id: true },
      });
      if (!membership) {
        throw new NotFoundException('Staff member not found.');
      }
      return;
    }

    const membership = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        id: membershipId,
        tenantId: context.tenantId!,
        branchAssignments: {
          some: { branchId: context.branchId!, status: 'ACTIVE' },
        },
      },
      select: { id: true },
    });
    if (!membership) {
      throw new NotFoundException('Staff member not found.');
    }
  }

  async verifyPinUniqueInTenant(
    tenantId: string,
    pin: string,
    excludeUserId?: string,
  ): Promise<void> {
    const trimmedPin = pin.trim();
    if (!trimmedPin) return;

    const lookup = pinLookupHash(trimmedPin);
    const conflictMessage = (staffName: string) =>
      `This PIN is already in use by ${staffName} in this restaurant. Please choose a different PIN.`;

    // Fast path: indexed fingerprint.
    const byLookup = await this.prisma.tenantStaffMembership.findFirst({
      where: {
        tenantId,
        status: 'ACTIVE',
        ...(excludeUserId ? { userId: { not: excludeUserId } } : {}),
        user: {
          credential: { is: { pinLookupHash: lookup } },
        },
      },
      include: { user: true },
    });
    if (byLookup) {
      throw new ConflictException({
        status: 409,
        errors: { pin: 'already_exists' },
        message: conflictMessage(
          byLookup.employeeDisplayName ||
            byLookup.user.displayName ||
            'another staff member',
        ),
      });
    }

    // Legacy: only credentials without pinLookupHash (bounded).
    const legacy = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        ...(excludeUserId ? { userId: { not: excludeUserId } } : {}),
        user: {
          credential: { is: { pinLookupHash: null } },
        },
      },
      include: {
        user: { include: { credential: true } },
      },
      take: 64,
    });

    for (const membership of legacy) {
      const hash = membership.user.credential?.passwordHash;
      if (!hash) continue;
      const isMatch = await bcrypt.compare(trimmedPin, hash);
      if (isMatch) {
        throw new ConflictException({
          status: 409,
          errors: { pin: 'already_exists' },
          message: conflictMessage(
            membership.employeeDisplayName ||
              membership.user.displayName ||
              'another staff member',
          ),
        });
      }
    }
  }

  async isCentralWarehouseActive(tenantId: string): Promise<boolean> {
    const [ent, main] = await Promise.all([
      this.prisma.tenantEntitlement.findFirst({
        where: {
          tenantId,
          entitlementKey: 'TENANT_PROFILE',
          effectiveTo: null,
        },
        select: { valueJson: true },
      }),
      this.prisma.inventoryLocation.findFirst({
        where: {
          tenantId,
          type: 'MAIN_WAREHOUSE',
          status: 'ACTIVE',
        },
        select: { id: true },
      }),
    ]);
    if (!main) return false;
    const val = ent?.valueJson;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return (val as Record<string, unknown>).featureCentralWarehouse !== false;
    }
    return true;
  }

  assertCanAssignRole(actorRole: string, targetRole: string): void {
    if (actorRole === 'MANAGER' && targetRole === 'OWNER_ADMIN') {
      throw new ForbiddenException({
        status: 403,
        errors: { role: 'owner_forbidden' },
        message:
          'Managers cannot create or promote staff to Owner. Owners are created by platform super-admin only.',
      });
    }
    if (actorRole === 'MANAGER' && targetRole === 'MANAGER') {
      throw new ForbiddenException({
        status: 403,
        errors: { role: 'manager_forbidden' },
        message:
          'Managers cannot create other managers. Branch managers are created when a branch is set up.',
      });
    }
  }

  async requireAdmin(userId: string): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    this.casl.assertCan(
      context,
      'manage',
      'Staff',
      'Staff coverage is for managers.',
    );
    return context;
  }

  /** Manager always; supervisor/cashier only when branch assign-tables grant is on. */
  async requireCoverageActor(
    userId: string,
  ): Promise<AuthContextDto> {
    const context = await this.identity.getByUserId(userId);
    if (!context.tenantId || !context.branchId) {
      throw new ForbiddenException('No restaurant branch on this account.');
    }
    const grants = await loadFloorGrants(
      this.prisma,
      context.tenantId,
      context.branchId,
    );
    if (actorMayAssignTables(context.roleCode, grants)) {
      return context;
    }
    this.casl.assertCan(
      context,
      'manage',
      'Staff',
      'Table assignment is for managers (or granted cashier/supervisor).',
    );
    return context;
  }
}
