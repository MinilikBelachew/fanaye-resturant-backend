import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { SuperAdminAccessService } from '../access/super-admin-access.service';
import {
  ImpersonateResponseDto,
  ImpersonateSessionDto,
} from '../dto/super-admin-dashboard.dto';
import {
  ensureManagerRole,
  ensureOwnerRole,
} from '../shared/super-admin-credentials';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AllConfigType } from '../../config/config.type';
import { IdentityContextService } from '../../identity/identity-context.service';
import { RoleEnum } from '../../roles/roles.enum';

@Injectable()
export class SuperAdminImpersonationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SuperAdminAccessService,
    private readonly identity: IdentityContextService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService<AllConfigType>,
  ) {}

  async impersonateSession(
    actorUserId: string,
    sessionId: string | number | undefined,
    dto: ImpersonateSessionDto,
  ): Promise<ImpersonateResponseDto> {
    await this.access.verifySuperAdminAccess(actorUserId);

    let targetMembershipId: string;
    let targetUserId: string;
    let targetTenantId: string;
    let targetBranchId: string | null = dto.branchId?.trim() || null;
    let targetRoleLabel: string;
    let targetDisplayName: string;
    let tenantDisplayName: string;

    if (dto.membershipId?.trim()) {
      const membership = await this.prisma.tenantStaffMembership.findUnique({
        where: { id: dto.membershipId.trim() },
        include: {
          tenant: true,
          user: true,
          roleAssignments: {
            where: { status: 'ACTIVE' },
            include: { role: true },
          },
          branchAssignments: {
            where: { status: 'ACTIVE', releasedAt: null },
          },
        },
      });

      if (!membership) {
        throw new NotFoundException('Staff membership not found.');
      }
      if (
        membership.status !== 'ACTIVE' ||
        membership.user.accountStatus !== 'ACTIVE'
      ) {
        throw new BadRequestException(
          'Cannot impersonate a suspended or inactive staff account.',
        );
      }

      targetMembershipId = membership.id;
      targetUserId = membership.userId;
      targetTenantId = membership.tenantId;
      targetBranchId =
        targetBranchId || membership.branchAssignments[0]?.branchId || null;
      targetRoleLabel = membership.roleAssignments[0]?.role?.code || 'STAFF';
      targetDisplayName =
        membership.employeeDisplayName || membership.user.displayName;
      tenantDisplayName =
        membership.tenant.displayName ||
        membership.tenant.legalName ||
        'Tenant';
    } else if (dto.tenantId?.trim()) {
      const desiredRole = dto.targetRole || 'MANAGER';
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: dto.tenantId.trim() },
        include: {
          branches: {
            where: { status: 'ACTIVE' },
            orderBy: { createdAt: 'asc' },
          },
          staffMemberships: {
            where: { status: 'ACTIVE' },
            include: {
              user: {
                include: {
                  platformRoles: { where: { status: 'ACTIVE' } },
                },
              },
              roleAssignments: {
                where: { status: 'ACTIVE', revokedAt: null },
                include: { role: true },
              },
              branchAssignments: {
                where: { status: 'ACTIVE', releasedAt: null },
              },
            },
          },
        },
      });

      if (!tenant) {
        throw new NotFoundException('Tenant not found.');
      }

      tenantDisplayName =
        tenant.displayName || tenant.legalName || 'Restaurant';
      const branchId = targetBranchId || tenant.branches[0]?.id || null;
      targetBranchId = branchId;

      const matchingMemberships = tenant.staffMemberships.filter(
        (m) =>
          m.user.accountStatus === 'ACTIVE' &&
          m.roleAssignments.some((r) => r.role?.code === desiredRole),
      );

      const chosen =
        (branchId
          ? matchingMemberships.find((m) =>
            m.branchAssignments.some((b) => b.branchId === branchId),
          )
          : undefined) || matchingMemberships[0];

      if (!chosen) {
        // Auto-provision an active Owner or Manager account for this tenant so support impersonation always works
        const created = await this.prisma.$transaction(async (tx) => {
          const defaultName =
            desiredRole === 'OWNER_ADMIN'
              ? `${tenantDisplayName} Owner`
              : `${tenantDisplayName} Manager`;
          const user = await tx.appUser.create({
            data: {
              displayName: defaultName,
              accountStatus: 'ACTIVE',
              preferredBranchId: branchId,
            },
          });
          const membership = await tx.tenantStaffMembership.create({
            data: {
              tenantId: tenant.id,
              userId: user.id,
              employeeDisplayName: defaultName,
              status: 'ACTIVE',
              joinedAt: new Date(),
            },
          });
          if (branchId) {
            await tx.branchStaffAssignment.create({
              data: {
                tenantId: tenant.id,
                branchId,
                staffMembershipId: membership.id,
                status: 'ACTIVE',
              },
            });
          }
          if (desiredRole === 'OWNER_ADMIN') {
            await ensureOwnerRole(tx, tenant.id, membership.id);
          } else if (branchId) {
            await ensureManagerRole(
              tx,
              tenant.id,
              branchId,
              membership.id,
            );
          }
          return { user, membership, defaultName };
        });

        targetMembershipId = created.membership.id;
        targetUserId = created.user.id;
        targetTenantId = tenant.id;
        targetRoleLabel = desiredRole;
        targetDisplayName = created.defaultName;
      } else {
        targetMembershipId = chosen.id;
        targetUserId = chosen.userId;
        targetTenantId = tenant.id;
        targetRoleLabel = desiredRole;
        targetDisplayName =
          chosen.employeeDisplayName || chosen.user.displayName;

        if (branchId) {
          await this.prisma.$transaction(async (tx) => {
            await tx.appUser.update({
              where: { id: chosen.userId },
              data: { preferredBranchId: branchId },
            });
            const hasBranchAssignment = chosen.branchAssignments.some(
              (b) => b.branchId === branchId,
            );
            if (!hasBranchAssignment && desiredRole === 'MANAGER') {
              await tx.branchStaffAssignment.create({
                data: {
                  tenantId: tenant.id,
                  branchId,
                  staffMembershipId: chosen.id,
                  status: 'ACTIVE',
                },
              });
            }
          });
        }
      }
    } else {
      throw new BadRequestException(
        'Provide either membershipId or tenantId to impersonate.',
      );
    }

    const expiresInMs = 2 * 60 * 60 * 1000; // 2 hours
    const tokenExpires = Date.now() + expiresInMs;

    const token = await this.jwtService.signAsync(
      {
        id: targetUserId,
        role: { id: RoleEnum.user },
        sessionId: sessionId ?? 'impersonation',
        impersonatedBy: actorUserId,
        impersonatedMembershipId: targetMembershipId,
      },
      {
        secret: this.configService.getOrThrow('auth.secret', { infer: true }),
        expiresIn: '2h',
      },
    );

    await this.prisma.auditEvent.create({
      data: {
        tenantId: targetTenantId,
        branchId: targetBranchId,
        actorUserId,
        action: 'PLATFORM_IMPERSONATION_STARTED',
        entityType: 'STAFF_MEMBERSHIP',
        entityId: targetMembershipId,
        reason: `Super Admin impersonated ${targetDisplayName} (${targetRoleLabel}) at ${tenantDisplayName}`,
      },
    });

    const context = await this.identity.getByUserId(targetUserId, {
      ignorePlatformRoles: true,
      membershipId: targetMembershipId,
      impersonatedBy: actorUserId,
    });

    return {
      token,
      tokenExpires,
      context,
    };
  }
}
