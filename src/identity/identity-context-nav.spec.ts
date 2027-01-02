import { IdentityContextService } from './identity-context.service';

describe('IdentityContextService nav hydration', () => {
  it('should include abilityRules, feature flags, and stationInventoryEnabled in context', async () => {
    const identity = new IdentityContextService({
      appUser: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          email: 'mgr@zema.et',
          phone: null,
          displayName: 'Surafel',
          accountStatus: 'ACTIVE',
          preferredBranchId: 'branch-1',
          preferredBranch: {
            id: 'branch-1',
            tenantId: 'tenant-1',
            name: 'Main Branch',
            serviceMode: 'RESTAURANT',
            status: 'ACTIVE',
          },
          platformRoles: [],
          staffMemberships: [
            {
              id: 'member-1',
              tenantId: 'tenant-1',
              employeeDisplayName: 'Surafel',
              tenant: { displayName: 'Zema Kitchen', legalName: null },
              branchAssignments: [
                {
                  branchId: 'branch-1',
                  branch: {
                    id: 'branch-1',
                    name: 'Main Branch',
                    serviceMode: 'RESTAURANT',
                  },
                },
              ],
              roleAssignments: [
                {
                  role: {
                    code: 'MANAGER',
                    permissions: [
                      { permission: { code: 'inventory.view' } },
                      { permission: { code: 'inventory.count' } },
                    ],
                  },
                },
              ],
              stationAssignments: [],
              shiftSessions: [],
            },
          ],
        }),
      },
      inventoryLocation: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      tenantEntitlement: {
        findFirst: jest.fn().mockResolvedValue({
          valueJson: {
            featureInventory: true,
            featureCentralWarehouse: false,
            featureOutsideOrders: true,
          },
        }),
      },
      hotelRoom: {
        count: jest.fn().mockResolvedValue(0),
      },
      branchSettings: {
        findUnique: jest.fn().mockResolvedValue({
          waiterCanGenerateBill: false,
          dispatcherCanGenerateBill: false,
          customerCreditEnabled: false,
          waiterFloorMode: 'SHIFT',
          businessDayCutoffHour: 0,
          stationInventoryEnabled: true,
        }),
      },
    } as never);

    const ctx = await identity.getByUserId('user-1');
    expect(ctx.featureInventory).toBe(true);
    expect(ctx.featureCentralWarehouse).toBe(false);
    expect(ctx.stationInventoryEnabled).toBe(true);
    expect(ctx.waiterDetailHistoryEnabled).toBe(true);
    expect(ctx.abilityRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'read', subject: 'Inventory' }),
        expect.objectContaining({ action: 'count', subject: 'Inventory' }),
      ]),
    );
  });
});
