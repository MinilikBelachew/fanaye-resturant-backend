import { createInventoryServiceForTests } from './inventory-test.helpers';

jest.mock('../realtime/ops-notify.service', () => ({
  OpsNotifyService: jest.fn(),
}));

function setup(status: string) {
  const transfer = { id: 'transfer', status, driverId: 'driver' };
  const update = jest.fn().mockImplementation(({ data }) =>
    Promise.resolve({
      ...transfer,
      ...data,
      createdAt: new Date(),
      fromLocation: { branchId: 'source' },
      toLocation: { branchId: 'destination' },
      lines: [],
    }),
  );
  const broadcast = jest.fn();
  const service = createInventoryServiceForTests(
    {
      inventoryTransfer: {
        findFirst: jest.fn().mockResolvedValue(transfer),
        update,
      },
    },
    {
      getByUserId: jest.fn().mockResolvedValue({ tenantId: 'restaurant' }),
    },
    {},
    { broadcast },
  );
  return { service, update, broadcast };
}

describe('inventory transfer socket updates', () => {
  it.each([
    ['SENT', 'startDriverTrip', 'IN_TRANSIT'],
    ['IN_TRANSIT', 'markDriverArrived', 'ARRIVED'],
  ] as const)(
    'should broadcast %s changes to the restaurant after saving',
    async (status, method, next) => {
      const { service, broadcast } = setup(status);
      await service[method]('user', 'transfer');
      expect(broadcast).toHaveBeenCalledTimes(1);
      expect(broadcast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'inventory.transfer.updated',
          tenantId: 'restaurant',
          branchId: 'destination',
          rooms: expect.arrayContaining([
            'tenant:restaurant',
            'branch:destination',
          ]),
          payload: { transferId: 'transfer', status: next },
        }),
      );
    },
  );

  it('should not announce a failed transfer update', async () => {
    const { service, update, broadcast } = setup('SENT');
    update.mockRejectedValueOnce(new Error('write failed'));
    await expect(service.startDriverTrip('user', 'transfer')).rejects.toThrow(
      'write failed',
    );
    expect(broadcast).not.toHaveBeenCalled();
  });
});
