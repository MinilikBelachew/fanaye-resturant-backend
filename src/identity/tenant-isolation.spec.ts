import { NotFoundException } from '@nestjs/common';
import { BillingService } from '../billing/billing.service';
import { InventoryService } from '../inventory/inventory.service';
import { StaffCoverageService } from '../floor/staff-coverage.service';

jest.mock('../realtime/ops-notify.service', () => ({
  OpsNotifyService: jest.fn(),
}));

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_A = '22222222-2222-4222-8222-222222222221';
const BRANCH_B = '22222222-2222-4222-8222-222222222222';

const managerA = {
  userId: 'user-a',
  tenantId: TENANT_A,
  branchId: BRANCH_A,
  roleCode: 'MANAGER',
  staffMembershipId: 'member-a',
  shiftSessionId: 'shift-a',
};

describe('tenant and branch isolation', () => {
  it('should hide a bill that belongs to another branch', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const billing = new BillingService(
      { bill: { findFirst } } as never,
      { getByUserId: jest.fn().mockResolvedValue(managerA) } as never,
      {} as never,
      {} as never,
      {} as never,
      { assertCan: jest.fn(), can: jest.fn() } as never,
      {} as never,
      {} as never,
    );

    await expect(billing.getBill('user-a', 'bill-from-b')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'bill-from-b', branchId: BRANCH_A },
      }),
    );
  });

  it('should hide an inventory transfer that belongs to another restaurant', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const inventory = new InventoryService(
      { inventoryTransfer: { findFirst } } as never,
      {
        getByUserId: jest.fn().mockResolvedValue({
          ...managerA,
          roleCode: 'OWNER_ADMIN',
        }),
      } as never,
      {
        can: jest.fn().mockReturnValue(true),
      } as never,
      { broadcast: jest.fn() } as never,
    );

    await expect(
      inventory.acceptTransfer('user-a', 'transfer-from-other-tenant', {}),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'transfer-from-other-tenant', tenantId: TENANT_A },
      }),
    );
  });

  it('should block a branch manager from accepting another branch delivery', async () => {
    const inventory = new InventoryService(
      {
        inventoryTransfer: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'transfer-1',
            status: 'SENT',
            toLocation: { branchId: BRANCH_B },
            lines: [],
          }),
        },
      } as never,
      { getByUserId: jest.fn().mockResolvedValue(managerA) } as never,
      { can: jest.fn().mockReturnValue(true) } as never,
      { broadcast: jest.fn() } as never,
    );

    await expect(
      inventory.acceptTransfer('user-a', 'transfer-1', {}),
    ).rejects.toThrow('You can only accept deliveries for your branch store.');
  });

  it('should hide staff that belong to another restaurant', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const staff = new StaffCoverageService(
      { tenantStaffMembership: { findFirst } } as never,
      {
        getByUserId: jest.fn().mockResolvedValue({
          ...managerA,
          roleCode: 'OWNER_ADMIN',
        }),
      } as never,
      { assertCan: jest.fn() } as never,
    );

    await expect(
      staff.getStaffDetail('user-a', 'member-from-other-tenant'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'member-from-other-tenant',
          tenantId: TENANT_A,
        },
      }),
    );
  });
});
