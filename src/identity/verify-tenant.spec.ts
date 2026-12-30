import {
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { IdentityContextService } from './identity-context.service';

const TENANT = {
  id: '11111111-1111-4111-8111-111111111111',
  displayName: "Mama's Kitchen",
  legalName: "Mama's Kitchen PLC",
  sites: [{ slug: 'mamas-kitchen' }],
};

function identityWithPrisma(prisma: Record<string, unknown>) {
  return new IdentityContextService(prisma as never);
}

describe('restaurant pairing by name', () => {
  it('should pair when the exact restaurant name is given', async () => {
    const findMany = jest.fn().mockResolvedValue([TENANT]);
    const identity = identityWithPrisma({ tenant: { findMany } });

    await expect(identity.verifyTenant("Mama's Kitchen")).resolves.toEqual({
      tenant: {
        id: TENANT.id,
        name: TENANT.displayName,
        slug: 'mamas-kitchen',
      },
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { displayName: { equals: "Mama's Kitchen", mode: 'insensitive' } },
            { legalName: { equals: "Mama's Kitchen", mode: 'insensitive' } },
          ],
        }),
      }),
    );
  });

  it('should not pair from a slug or restaurant id', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const identity = identityWithPrisma({ tenant: { findMany } });

    await expect(identity.verifyTenant('mamas-kitchen')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(identity.verifyTenant(TENANT.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('should refuse pairing when two restaurants share the same name', async () => {
    const findMany = jest.fn().mockResolvedValue([
      TENANT,
      { ...TENANT, id: '33333333-3333-4333-8333-333333333333' },
    ]);
    const identity = identityWithPrisma({ tenant: { findMany } });

    await expect(identity.verifyTenant("Mama's Kitchen")).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('should pair uniquely when another renamed restaurant only kept a stale legalName', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: '22222222-2222-4222-8222-222222222222',
        displayName: 'Renamed Old Branch',
        legalName: "Mama's Kitchen",
        sites: [{ slug: 'renamed-old' }],
      },
      TENANT,
    ]);
    const identity = identityWithPrisma({ tenant: { findMany } });

    await expect(identity.verifyTenant("Mama's Kitchen")).resolves.toEqual({
      tenant: {
        id: TENANT.id,
        name: TENANT.displayName,
        slug: 'mamas-kitchen',
      },
    });
  });
});
