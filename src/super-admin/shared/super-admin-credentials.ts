import { Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';

export async function upsertUserPasswordHash(
  tx: Prisma.TransactionClient,
  userId: string,
  passwordHash: string,
): Promise<void> {
    const existing = await tx.userCredential.findUnique({ where: { userId } });
    if (existing) {
      await tx.userCredential.update({
        where: { userId },
        data: { passwordHash },
      });
      return;
    }
    await tx.userCredential.create({
      data: {
        userId,
        passwordHash,
        authProvider: 'email',
      },
    });
}

export async function upsertUserPassword(
  tx: Prisma.TransactionClient,
  userId: string,
  password: string,
): Promise<void> {
  const passwordHash = await bcrypt.hash(password.slice(0, 72), 10);
  await upsertUserPasswordHash(tx, userId, passwordHash);
}

export async function ensureManagerRole(
  tx: Prisma.TransactionClient,
  tenantId: string,
  branchId: string,
  membershipId: string,
): Promise<void> {
    const role = await tx.restaurantRole.findUnique({
      where: { code: 'MANAGER' },
    });
    if (!role) return;

    const existing = await tx.staffRoleAssignment.findFirst({
      where: {
        tenantId,
        staffMembershipId: membershipId,
        roleId: role.id,
      },
    });
    if (existing) {
      if (existing.status !== 'ACTIVE' || existing.branchId !== branchId) {
        await tx.staffRoleAssignment.update({
          where: { id: existing.id },
          data: { status: 'ACTIVE', branchId, revokedAt: null },
        });
      }
      return;
    }

    await tx.staffRoleAssignment.create({
      data: {
        tenantId,
        branchId,
        staffMembershipId: membershipId,
        roleId: role.id,
        status: 'ACTIVE',
      },
    });
}

export function pickManagerMembership<
  T extends {
    roleAssignments?: { role?: { code: string } | null }[] | null;
    user?: {
      displayName?: string | null;
      email?: string | null;
      phone?: string | null;
    } | null;
    employeeDisplayName?: string | null;
    userId?: string;
    status?: string;
  },
>(memberships: T[]): T | undefined {
    return (
      memberships.find(
        (m) =>
          (m.status === 'ACTIVE' || !m.status) &&
          m.roleAssignments?.some((r) => r.role?.code === 'MANAGER'),
      ) ||
      memberships.find((m) =>
        m.roleAssignments?.some((r) => r.role?.code === 'MANAGER'),
      )
    );
}

export function pickOwnerMembership<
  T extends {
    roleAssignments?: { role?: { code: string } | null }[] | null;
    user?: {
      displayName?: string | null;
      email?: string | null;
      phone?: string | null;
    } | null;
    employeeDisplayName?: string | null;
    userId?: string;
    status?: string;
  },
>(memberships: T[]): T | undefined {
    return (
      memberships.find(
        (m) =>
          (m.status === 'ACTIVE' || !m.status) &&
          m.roleAssignments?.some((r) => r.role?.code === 'OWNER_ADMIN'),
      ) ||
      memberships.find((m) =>
        m.roleAssignments?.some((r) => r.role?.code === 'OWNER_ADMIN'),
      )
    );
}

export async function ensureOwnerRole(
  tx: Prisma.TransactionClient,
  tenantId: string,
  membershipId: string,
): Promise<void> {
    const role = await tx.restaurantRole.findUnique({
      where: { code: 'OWNER_ADMIN' },
    });
    if (!role) return;

    const existing = await tx.staffRoleAssignment.findFirst({
      where: {
        tenantId,
        staffMembershipId: membershipId,
        roleId: role.id,
      },
    });
    if (existing) {
      if (existing.status !== 'ACTIVE') {
        await tx.staffRoleAssignment.update({
          where: { id: existing.id },
          data: { status: 'ACTIVE', revokedAt: null },
        });
      }
      return;
    }

    await tx.staffRoleAssignment.create({
      data: {
        tenantId,
        branchId: null,
        staffMembershipId: membershipId,
        roleId: role.id,
        status: 'ACTIVE',
      },
    });
}
