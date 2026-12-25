import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { AuthService } from './auth.service';
import { IdentityContextService } from '../identity/identity-context.service';
import { pinLookupHash } from './pin-lookup.util';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const STAFF_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

async function hashPin(pin: string) {
  return bcrypt.hash(pin, 4);
}

function identityWithPrisma(prisma: Record<string, unknown>) {
  return new IdentityContextService(prisma as never);
}

describe('staff PIN login', () => {
  it('should require restaurant pairing when no staff id is given', async () => {
    const identity = identityWithPrisma({});
    await expect(identity.findUserByPin('1234')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('should return null for an unknown restaurant instead of scanning every tenant', async () => {
    const findMany = jest.fn();
    const identity = identityWithPrisma({
      tenant: { findFirst: jest.fn().mockResolvedValue(null) },
      appUser: { findMany },
    });

    await expect(
      identity.findUserByPin('1234', undefined, 'missing-restaurant'),
    ).resolves.toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('should accept a matching PIN only for staff in the paired restaurant', async () => {
    const passwordHash = await hashPin('4321');
    const findMany = jest.fn().mockResolvedValue([
      {
        id: STAFF_A,
        email: 'dawit.bole@mamas.et',
        displayName: 'Dawit Alemu',
        credential: { passwordHash, pinLookupHash: pinLookupHash('4321') },
        staffMemberships: [
          {
            tenantId: TENANT_A,
            employeeDisplayName: 'Dawit Alemu',
            tenant: { displayName: "Mama's Kitchen", legalName: null },
            roleAssignments: [{ role: { code: 'WAITER' } }],
          },
        ],
      },
    ]);
    const identity = identityWithPrisma({
      tenant: { findFirst: jest.fn().mockResolvedValue({ id: TENANT_A }) },
      appUser: { findMany },
    });

    await expect(
      identity.findUserByPin('4321', undefined, TENANT_A),
    ).resolves.toBe('dawit.bole@mamas.et');

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          staffMemberships: {
            some: { status: 'ACTIVE', tenantId: TENANT_A },
          },
        }),
      }),
    );
  });

  it('should reject a wrong PIN even when the restaurant is paired', async () => {
    const passwordHash = await hashPin('4321');
    const identity = identityWithPrisma({
      tenant: { findFirst: jest.fn().mockResolvedValue({ id: TENANT_A }) },
      appUser: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: STAFF_A,
            email: 'dawit.bole@mamas.et',
            displayName: 'Dawit Alemu',
            credential: { passwordHash, pinLookupHash: pinLookupHash('9999') },
            staffMemberships: [
              {
                tenantId: TENANT_A,
                employeeDisplayName: 'Dawit Alemu',
                tenant: { displayName: "Mama's Kitchen", legalName: null },
                roleAssignments: [{ role: { code: 'WAITER' } }],
              },
            ],
          },
        ]),
      },
    });

    await expect(
      identity.findUserByPin('9999', undefined, TENANT_A),
    ).resolves.toBeNull();
  });

  it('should not accept a staff PIN from another restaurant', async () => {
    const passwordHash = await hashPin('4321');
    const identity = identityWithPrisma({
      appUser: {
        findUnique: jest.fn().mockResolvedValue({
          id: STAFF_A,
          email: 'dawit.bole@mamas.et',
          accountStatus: 'ACTIVE',
          credential: { passwordHash, pinLookupHash: pinLookupHash('4321') },
          staffMemberships: [],
        }),
      },
      tenant: { findFirst: jest.fn().mockResolvedValue({ id: TENANT_B }) },
    });

    await expect(
      identity.findUserByPin('4321', STAFF_A, TENANT_B),
    ).resolves.toBeNull();
  });

  it('should turn a missing PIN match into an invalid PIN error', async () => {
    const identity = {
      findUserByPin: jest.fn().mockResolvedValue(null),
    };
    const lockout = {
      assertNotLocked: jest.fn(),
      recordFailure: jest.fn(),
      recordSuccess: jest.fn(),
    };
    const service = new AuthService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      identity as never,
      {} as never,
      lockout as never,
    );

    await expect(
      service.validatePinLogin({
        pin: '0000',
        tenantSlug: TENANT_A,
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });
});
