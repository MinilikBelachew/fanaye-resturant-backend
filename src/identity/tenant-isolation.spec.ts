import { NotFoundException } from '@nestjs/common';
import { createBillingServiceForTests } from '../billing/billing-test.helpers';
import { createInventoryServiceForTests } from '../inventory/inventory-test.helpers';
import { StaffCoverageService } from '../floor/staff-coverage.service';
import { StaffCoverageAccessService } from '../floor/staff-coverage/access/staff-coverage-access.service';
import { StaffCoverageReadsService } from '../floor/staff-coverage/reads/staff-coverage-reads.service';
import { StaffCoverageShiftsService } from '../floor/staff-coverage/shifts/staff-coverage-shifts.service';
import { StaffCoverageStaffService } from '../floor/staff-coverage/staff/staff-coverage-staff.service';
import { StaffCoverageTablesService } from '../floor/staff-coverage/tables/staff-coverage-tables.service';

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
    const billing = createBillingServiceForTests(
      { bill: { findFirst } },
      { getByUserId: jest.fn().mockResolvedValue(managerA) },
      {},
      {},
      {},
      { assertCan: jest.fn(), can: jest.fn() },
      {},
      {},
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
    const inventory = createInventoryServiceForTests(
      { inventoryTransfer: { findFirst } },
      {
        getByUserId: jest.fn().mockResolvedValue({
          ...managerA,
          roleCode: 'OWNER_ADMIN',
        }),
      },
      {
        can: jest.fn().mockReturnValue(true),
      },
      { broadcast: jest.fn() },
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
    const inventory = createInventoryServiceForTests(
      {
        inventoryTransfer: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'transfer-1',
            status: 'SENT',
            toLocation: { branchId: BRANCH_B },
            lines: [],
          }),
        },
      },
      { getByUserId: jest.fn().mockResolvedValue(managerA) },
      { can: jest.fn().mockReturnValue(true) },
      { broadcast: jest.fn() },
    );

    await expect(
      inventory.acceptTransfer('user-a', 'transfer-1', {}),
    ).rejects.toThrow('You can only accept deliveries for your branch store.');
  });

  it('should hide staff that belong to another restaurant', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const prisma = { tenantStaffMembership: { findFirst } } as never;
    const identity = {
      getByUserId: jest.fn().mockResolvedValue({
        ...managerA,
        roleCode: 'OWNER_ADMIN',
      }),
    } as never;
    const casl = { assertCan: jest.fn() } as never;
    const access = new StaffCoverageAccessService(prisma, identity, casl);
    const reads = new StaffCoverageReadsService(prisma, access);
    const tables = new StaffCoverageTablesService(prisma, access);
    const staff = new StaffCoverageService(
      prisma,
      identity,
      casl,
      access,
      reads,
      new StaffCoverageStaffService(prisma, access, reads, tables),
      new StaffCoverageShiftsService(prisma, access),
      tables,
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
