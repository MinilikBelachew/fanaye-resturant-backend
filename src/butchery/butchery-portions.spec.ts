import { ButcheryService } from './butchery.service';
import { ButcheryAccessService } from './access/butchery-access.service';
import { ButcheryCashService } from './cash/butchery-cash.service';
import { ButcheryReadsService } from './reads/butchery-reads.service';
import { ButcherySalesService } from './sales/butchery-sales.service';
import { ButcherySettingsService } from './settings/butchery-settings.service';
import { ButcheryTicketsService } from './tickets/butchery-tickets.service';
import { BadRequestException } from '@nestjs/common';

jest.mock('../realtime/ops-notify.service', () => ({
  OpsNotifyService: class {},
}));
jest.mock('../inventory/inventory.service', () => ({
  InventoryService: class {},
}));
jest.mock('./butcher-ticket.util', () => ({
  createButcherTicketForOrderItem: jest.fn(() => ({
    ticketNumber: 7,
    issuedAt: new Date(),
  })),
}));

function setup() {
  const item = {
    id: 'half',
    name: 'Gmash Gaslight',
    currentPrice: 700,
    currencyCode: 'ETB',
    station: { id: 'k', name: 'Kitchen' },
  };
  const createOrder = jest.fn(({ data }) => ({
    id: 'order',
    items: data.items.create,
  }));
  const createSale = jest.fn(({ data }) => data);
  const db = {
    branchSettings: { findUnique: () => ({ butcheryEnabled: true }) },
    tenantEntitlement: { findFirst: () => null },
    branch: { findUnique: () => ({ timezone: 'Africa/Addis_Ababa' }) },
    menuItem: {
      findMany: () => [
        item,
        { ...item, id: 'tibs', name: 'Tibs', currentPrice: 1500 },
      ],
      findFirst: () => item,
    },
    preparationStation: { findFirst: () => item.station },
    butcherySale: { count: () => 0, create: createSale },
    $transaction: (run: (tx: unknown) => unknown) =>
      run({ order: { create: createOrder } }),
  };
  const identity = {
    getByUserId: () => ({
      roleCode: 'BUTCHER',
      tenantId: 't',
      branchId: 'b',
      staffMembershipId: 'm',
      shiftSessionId: 's',
    }),
  };
  const opsNotify = { broadcast: jest.fn() };
  const access = new ButcheryAccessService(db as never, identity as never);
  const service = new ButcheryService(
    db as never,
    identity as never,
    opsNotify as never,
    {} as never,
    new ButcheryReadsService(db as never, access),
    new ButcherySettingsService(db as never, access),
    new ButcherySalesService(db as never, opsNotify as never, access),
    new ButcheryTicketsService(
      db as never,
      opsNotify as never,
      {} as never,
      access,
    ),
    new ButcheryCashService(db as never, opsNotify as never, access),
    access,
  );
  return { service, createOrder, createSale };
}

describe('Butcher menu portions', () => {
  const items = [
    { menuItemId: 'half', quantity: 2, note: ' mild ' },
    { menuItemId: 'tibs', quantity: 1, note: 'hot' },
  ];
  it('should send one ticket with independent lines at the menu prices', async () => {
    const { service, createOrder } = setup();
    const result = await service.createKitchenOrder('user', { items });
    expect(result.data.totalAmount).toBe(2900);
    expect(result.data.tickets).toHaveLength(1);
    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(createOrder.mock.calls[0][0].data.items.create).toMatchObject([
      {
        itemNameSnapshot: 'Gmash Gaslight',
        quantity: 2,
        specialInstruction: 'mild',
      },
      { itemNameSnapshot: 'Tibs', quantity: 1, specialInstruction: 'hot' },
    ]);
  });
  it('should keep one takeaway payment and both line snapshots', async () => {
    const { service, createSale } = setup();
    const result = await service.createTakeawaySale('user', {
      items,
      paymentMethod: 'CASH',
    });
    expect(result.data.totalAmount).toBe(2900);
    expect(createSale).toHaveBeenCalledTimes(1);
    expect(createSale.mock.calls[0][0].data).toMatchObject({
      quantity: 3,
      unitPrice: null,
      itemsSnapshot: [
        { quantity: 2, unitPrice: '700.00', note: 'mild' },
        { quantity: 1, unitPrice: '1500.00', note: 'hot' },
      ],
    });
  });
  it('should reject the entire basket if one item is unavailable', async () => {
    const { service, createSale, createOrder } = setup();
    const mixed = [...items, { menuItemId: 'missing', quantity: 1 }];
    await expect(
      service.createTakeawaySale('user', {
        items: mixed,
        paymentMethod: 'CASH',
      }),
    ).rejects.toThrow('unavailable');
    await expect(
      service.createKitchenOrder('user', { items: mixed }),
    ).rejects.toThrow('unavailable');
    expect(createOrder).not.toHaveBeenCalled();
    expect(createSale).not.toHaveBeenCalled();
  });
  it.each([1, 2])(
    'should charge the listed price for each of %i portions and keep one ticket',
    async (quantity) => {
      const { service, createOrder } = setup();
      const result = await service.createKitchenOrder('user', {
        items: [{ menuItemId: 'half', quantity, note: '  mild  ' }],
      });
      expect(result.data.totalAmount).toBe(700 * quantity);
      expect(result.data.tickets).toHaveLength(1);
      const lines = createOrder.mock.calls[0][0].data.items.create;
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        itemNameSnapshot: 'Gmash Gaslight',
        specialInstruction: 'mild',
        quantity,
      });
      expect(Number(lines[0].unitPriceSnapshot)).toBe(700);
    },
  );
  it('should store takeaway portions separately from legacy weights', async () => {
    const { service, createSale } = setup();
    const result = await service.createTakeawaySale('user', {
      menuItemId: 'half',
      quantity: 2,
      paymentMethod: 'CASH',
    });
    expect(result.data.totalAmount).toBe(1400);
    const sale = createSale.mock.calls[0][0].data;
    expect(sale).toMatchObject({ quantity: 2, status: 'PENDING_APPROVAL' });
    expect(sale.weightKg).toBeUndefined();
    expect(Number(sale.unitPrice)).toBe(700);
  });
  it.each([0, -1, 0.5])(
    'should reject invalid quantity %s for both flows',
    async (quantity) => {
      const { service, createOrder, createSale } = setup();
      const line = { menuItemId: 'half', quantity };
      await expect(
        service.createKitchenOrder('user', { items: [line] }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.createTakeawaySale('user', { ...line, paymentMethod: 'CASH' }),
      ).rejects.toThrow(BadRequestException);
      expect(createOrder).not.toHaveBeenCalled();
      expect(createSale).not.toHaveBeenCalled();
    },
  );
});
