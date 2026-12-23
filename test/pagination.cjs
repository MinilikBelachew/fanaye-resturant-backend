// Run with node -r ts-node/register/transpile-only test/pagination.cjs against a disposable Prisma schema without foreign keys.
const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { PrismaClient, Prisma } = require('@prisma/client');
const { BillingService } = require('../src/billing/billing.service');
const { InventoryService } = require('../src/inventory/inventory.service');
const { FinanceService } = require('../src/finance/finance.service');
const {
  OrderItemMutationsService,
} = require('../src/orders/order-item-mutations.service');
const url = new URL(process.env.PAGINATION_TEST_URL);
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.username, 'qa');
const db = new PrismaClient({ datasourceUrl: url.href });
const day = '2026-01-01',
  now = new Date(day + 'T12:00Z'),
  from = new Date(day),
  to = new Date(day + 'T23:59:59Z');
const tenantId = id(),
  branchId = id(),
  locationId = id(),
  staff = id(),
  userId = id();
const ctx = {
  tenantId,
  branchId,
  branchIds: [branchId],
  includeTenantWidePayroll: false,
};
const rollback = new Error('rollback');
async function check(tx) {
  const service = (Cls) =>
    Object.assign(Object.create(Cls.prototype), {
      prisma: new Proxy(tx, {
        get: (t, k) =>
          k === '$transaction'
            ? (fn) => (typeof fn === 'function' ? fn(tx) : Promise.all(fn))
            : t[k],
      }),
      requireInventoryAccess: () => ctx,
      requireMaterialAccess: () => ctx,
      resolveScopedLocationId: () => locationId,
      resolveListItemScopeIds: () => null,
      requireRead: () => ctx,
      resolveScope: () => ctx,
      resolveRange: () => ({ from, to }),
      requireBranch: () => ctx,
      requireApprover: () => ctx,
      approvalRangeFor: () => ({ from, to }),
      casl: { assertCan() {} },
    });
  async function seed(name, rows) {
    const model = Prisma.dmmf.datamodel.models.find((m) => m.name === name);
    const data = rows.map((row) => {
      const item = {};
      for (const field of model.fields) {
        if (field.kind === 'object' || field.isList) continue;
        const k = field.name;
        if (k === 'tenantId' || k === 'branchId') item[k] = ctx[k];
        else if (field.isRequired && !field.hasDefaultValue)
          item[k] = k.endsWith('Id')
            ? id()
            : {
                String: 'x',
                Int: 1,
                Decimal: 1,
                Boolean: false,
                DateTime: now,
                Json: {},
              }[field.type];
      }
      return { ...item, ...row };
    });
    await tx[name[0].toLowerCase() + name.slice(1)].createMany({ data });
  }
  const batch = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
  await seed('Branch', [{ id: branchId, name: 'Main' }]);
  await seed('AppUser', [{ id: userId, displayName: 'Sam' }]);
  await seed('TenantStaffMembership', [
    { id: staff, userId, employeeDisplayName: 'Sam' },
  ]);
  const ingredients = batch(2005, (i) => ({
    id: id(),
    name: 'SKU' + String(i).padStart(4, '0'),
    unitCost: 3,
    parLevel: 1,
  }));
  await seed('InventoryIngredient', [
    ...ingredients,
    { name: 'Foreign', tenantId: id() },
  ]);
  await seed(
    'InventoryStockBalance',
    ingredients.map((i, n) => ({
      ingredientId: i.id,
      locationId,
      onHandQty: n === 2004 ? 1 : 2,
    })),
  );
  const inv = service(InventoryService);
  const last = await inv.listBalances('', { page: 81, limit: 25 });
  assert.equal(last.meta.total, 2005);
  assert.equal(last.data.length, 5);
  assert.equal(last.summary.totalStockValue, 12027);
  assert.equal(
    (await inv.listBalances('', { lowStock: 'true' })).data[0].name,
    'SKU2004',
  );
  assert.equal((await inv.listBalances('', { q: 'sku2004' })).meta.total, 1);
  console.log(
    'PASS inventory totals, last page, tenant scope, search, low stock',
  );
  await seed('InventoryLocation', [
    { id: locationId, name: 'Warehouse', type: 'BRANCH_STORE' },
  ]);
  await seed(
    'InventoryLedgerEntry',
    batch(51, () => ({
      ingredientId: ingredients[0].id,
      locationId,
      createdAt: now,
      entryType: 'RECEIVE',
      quantityDelta: 1,
    })),
  );
  const first = await inv.listLedger('', { page: 1, limit: 25 });
  const second = await inv.listLedger('', {
    page: 2,
    limit: 25,
    after: first.data[24].id,
  });
  assert.equal(
    new Set([...first.data, ...second.data].map((r) => r.id)).size,
    50,
  );
  console.log('PASS ledger cursor on tied timestamps');
  const finance = service(FinanceService);
  await seed(
    'ManualFinanceEntry',
    batch(2005, (i) => ({
      direction: 'INCOME',
      businessDate: from,
      label: 'Sale ' + i,
      amount: 2,
      createdByMembershipId: staff,
    })),
  );
  const result = await finance.listEntries('', { page: 81, pageSize: 25 });
  assert.equal(result.total, 2005);
  assert.equal(result.data.length, 5);
  assert.equal(+result.totals.income, 4010);
  assert.equal((await finance.listEntries('', { q: 'sale 2004' })).total, 1);
  console.log('PASS finance totals and late search');
  const tableId = id(),
    session = id(),
    billId = id(),
    orderId = id(),
    orderItemId = id(),
    otherBranch = id();
  await seed('TableLocation', [{ id: locationId, name: 'Hall' }]);
  await seed('DiningTable', [
    { id: tableId, locationId, displayName: 'Table 88' },
  ]);
  await seed('TableSession', [
    ...batch(155, () => ({ tableId, primaryWaiterMembershipId: staff })),
    { id: session, tableId, primaryWaiterMembershipId: staff, openedAt: now },
    { branchId: otherBranch, tableId, primaryWaiterMembershipId: staff },
  ]);
  await seed('Order', [{ id: orderId, tableSessionId: session }]);
  await seed('OrderItem', [
    {
      id: orderItemId,
      orderId,
      tableSessionId: session,
      itemNameSnapshot: 'Rice',
      quantity: 2,
      unitPriceSnapshot: 5,
    },
    { orderId, state: 'CANCELLED', quantity: 2, unitPriceSnapshot: 50 },
  ]);
  await seed('OrderItemModifier', [{ orderItemId, priceDeltaSnapshot: 1 }]);
  await seed('Bill', [
    {
      id: billId,
      tableSessionId: session,
      billNumber: 'LastBill',
      businessDate: from,
      totalAmount: 12,
    },
  ]);
  const billing = service(BillingService);
  const live = await billing.listCashierLiveTables(
    '',
    1,
    25,
    'lastbill',
    'MATCHED',
  );
  assert.equal(live.summary.openTablesCount, 156);
  assert.equal(live.summary.totalOrdersValue, 12);
  assert.equal(live.meta.total, 1);
  assert.equal(live.data[0].orderTotal, 12);
  assert.equal(
    (await billing.listCashierLiveTables('', 7, 25, '', 'NO_BILL')).data.length,
    5,
  );
  console.log(
    'PASS open tables, filters, modifiers, cancellations, branch scope',
  );
  const requests = batch(24, () => ({
    orderItemId,
    requestedByMembershipId: staff,
    requestedAt: now,
    status: 'APPROVED',
  }));
  await seed('CancellationRequest', requests);
  await seed('OrderChangeRequest', requests);
  const approvals = service(OrderItemMutationsService);
  const history = await approvals.listApprovalHistory('', {
    page: 3,
    q: 'rice',
  });
  assert.equal(history.pagination.total, 48);
  assert.equal(history.data.length, 8);
  assert.equal(
    (await approvals.listApprovalHistory('', { type: 'CHANGE' })).pagination
      .total,
    24,
  );
  console.log('PASS approval union, paging and filters');
  const paymentId = id();
  await seed(
    'Payment',
    batch(240, (i) => ({
      id: i === 0 ? paymentId : id(),
      billId,
      collectorMembershipId: staff,
      businessDate: from,
      settledAt: now,
      amount: i + 1,
      method: i % 2 ? 'CASH' : 'TRANSFER',
      status: 'SETTLED',
    })),
  );
  await seed('AuditEvent', [
    {
      entityType: 'PAYMENT',
      entityId: paymentId,
      action: 'TRANSFER_PAYMENT_VERIFIED',
      metadataJson: { tipAmount: '3.50' },
    },
  ]);
  const payments = await billing.listPayments('', {
    from: day,
    to: day,
    sort: 'amount',
    dir: 'desc',
    q: '88',
    page: 2,
    limit: 25,
  });
  assert.equal(payments.pagination.total, 240);
  assert.equal(+payments.data[0].amount, 215);
  assert.equal(+payments.totalExtraGap, 3.5);
  for (const sort of [
    'table',
    'bill',
    'waiter',
    'method',
    'extraGap',
    'date',
  ]) {
    const filtered = await billing.listPayments('', {
      method: 'DIGITAL',
      sort,
      dir: 'desc',
    });
    assert.equal(filtered.pagination.total, 120);
  }
  const start = await billing.listPayments('', { page: 1, limit: 25 });
  const next = await billing.listPayments('', {
    page: 2,
    limit: 25,
    after: start.data.at(-1).paymentId,
  });
  assert.equal(
    new Set([...start.data, ...next.data].map((p) => p.paymentId)).size,
    50,
  );
  const buckets = await billing.paymentStats('', day, day);
  assert.equal(
    buckets.reduce((n, p) => n + p.count, 0),
    240,
  );
  assert.equal(
    buckets.reduce((n, p) => n + Number(p.amount), 0),
    28920,
  );
  console.log(
    'PASS payment search, global sorts, gaps, channel filters, complete dashboard',
  );
  const runId = id();
  await seed('PayrollRun', [
    { id: runId, status: 'PAID', periodEnd: from, label: 'January' },
  ]);
  await seed('PayrollLine', [{ runId, gross: 30, staffName: 'Worker' }]);
  await seed('ManualFinanceEntry', [
    {
      direction: 'EXPENSE',
      amount: 11,
      label: 'Delivery',
      createdByMembershipId: staff,
      businessDate: from,
    },
    {
      direction: 'INCOME',
      amount: 9000,
      branchId: otherBranch,
      businessDate: from,
    },
  ]);
  await seed(
    'InventoryLedgerEntry',
    ['WASTE', 'REVERSAL'].map((entryType, i) => ({
      ingredientId: ingredients[0].id,
      locationId,
      createdAt: now,
      entryType,
      quantityDelta: i ? 1 : -3,
      unitCostSnapshot: 4,
    })),
  );
  const expenses = await finance.listEntries('', { direction: 'EXPENSE' });
  assert.equal(expenses.total, 4);
  assert.equal(+expenses.totals.expense, 49);
  assert.equal(
    (await finance.listEntries('', { source: 'PAYROLL', q: 'Worker' })).data[0]
      .counterparty,
    'Worker',
  );
  assert.equal(
    (await finance.listEntries('', { source: 'SALE' })).data[0].reference,
    'LastBill',
  );
  assert.equal(+(await finance.listEntries('', {})).totals.income, 4022);
  assert.equal(
    (await billing.listPayments('', { after: id(), page: 2 })).data.length,
    25,
  );
  console.log(
    'PASS mixed finance sources, reversals, branch scope and stale payment cursor',
  );
  const materials = batch(105, (i) => ({
    id: id(),
    code: 'M' + i,
    name: 'Plate ' + i,
  }));
  await seed('InventoryMaterial', materials);
  await seed(
    'InventoryMaterialBalance',
    materials.map((m) => ({ materialId: m.id, onHandQty: 3, issuedQty: 1 })),
  );
  const items = await inv.listMaterials('', { page: 5, limit: 25 });
  assert.equal(items.data.length, 5);
  assert.equal(items.summary.totalOnHand, 315);
  const categoryId = id(),
    unitId = id(),
    marketplaceId = id(),
    itemId = id();
  await seed('MarketCategory', [{ id: categoryId }]);
  await seed('MarketUnit', [{ id: unitId }]);
  await seed('Marketplace', [{ id: marketplaceId }]);
  await seed('MarketItem', [{ id: itemId, unitId, categoryId }]);
  await seed(
    'MarketPriceHistory',
    batch(205, (i) => ({
      itemId,
      marketplaceId,
      price: i + 1,
      recordedAt: now,
    })),
  );
  const market = service(
    require('../src/market-prices/market-prices.service').MarketPricesService,
  );
  const historyPage = await market.listPriceHistory({
    page: 9,
    limit: 25,
    itemId,
  });
  assert.equal(historyPage.entries.length, 5);
  assert.equal(historyPage.summary.avgPrice, 103);
  console.log('PASS materials and market totals beyond first page');
  await seed('Tenant', [{ id: tenantId }]);
  await seed(
    'DiningTable',
    batch(18, (i) => ({
      locationId,
      displayName: 'D' + i,
      status: 'AVAILABLE',
    })),
  );
  const admin = service(
    require('../src/super-admin/super-admin.service').SuperAdminService,
  );
  admin.verifySuperAdminAccess = () => true;
  const floor = await admin.getTenantActivity('', {
    tenantId,
    branchId,
    startDate: '2024-01-01',
    endDate: '2024-01-02',
    tablePage: 2,
    tableLimit: 16,
    tableFilter: 'available',
  });
  assert.equal(floor.activeTables.length, 2);
  assert.equal(floor.summary.totalTablesCount, 19);
  assert.equal(floor.summary.activeTablesCount, 1);
  console.log('PASS tenant activity filters and whole-floor totals');
  // Exercise real stock and ledger writes inside the disposable transaction.
  const stationId = id(),
    shelf = id(),
    ingredientId = ingredients[2].id;
  await tx.inventoryLocation.update({
    where: { id: locationId },
    data: { isDefault: true },
  });
  await seed('InventoryLocation', [
    {
      id: shelf,
      name: 'Kitchen',
      code: 'KITCHEN',
      type: 'STATION_STORE',
      stationId,
    },
  ]);
  const events = [];
  const stock = service(InventoryService);
  const operator = {
    ...ctx,
    roleCode: 'STATION_OPERATOR',
    stationId,
    staffMembershipId: staff,
  };
  Object.assign(stock, {
    identity: { getByUserId: () => operator },
    requireInventoryAccess: () => ({ ...ctx, staffMembershipId: staff }),
    hasCentralInventoryScope: () => false,
    isCrossBranchPurchaser: () => false,
    isStationInventoryEnabled: () => true,
    opsNotify: {
      broadcast: (e) => events.push(e.type),
      notifyStorekeepers: () => {},
    },
  });
  const quantity = async (locationId) =>
    Number(
      (
        await tx.inventoryStockBalance.findFirst({
          where: { ingredientId, locationId },
        })
      )?.onHandQty ?? 0,
    );
  const purchase = await stock.createPurchaseHandover(userId, {
    locationId,
    items: [{ ingredientId, quantity: 5, unitCost: 3 }],
  });
  assert.equal(await quantity(locationId), 2);
  await stock.acceptPurchaseHandover(userId, purchase.data.id);
  assert.equal(await quantity(locationId), 7);
  const delivery = await stock.sendToStationStore(userId, {
    toLocationId: shelf,
    lines: [{ ingredientId, quantity: 3 }],
  });
  assert.equal(await quantity(locationId), 4);
  assert.equal(await quantity(shelf), 0);
  operator.branchId = id();
  await assert.rejects(
    stock.acceptStationTransfer(userId, delivery.data.id),
    /another branch/,
  );
  operator.branchId = branchId;
  await stock.acceptStationTransfer(userId, delivery.data.id);
  await assert.rejects(
    stock.acceptStationTransfer(userId, delivery.data.id),
    /already/,
  );
  assert.equal(await quantity(shelf), 3);
  assert.deepEqual(events, [
    'inventory.purchase_handover.created',
    'inventory.purchase_handover.accepted',
    'inventory.transfer.sent',
    'inventory.transfer.received',
  ]);
  console.log(
    'PASS purchase handover, branch stock, station delivery, branch guard, retry and event sequence',
  );
  throw rollback;
}
db.$transaction(check, { timeout: 60000 })
  .catch((e) => {
    if (e !== rollback) {
      console.error(e);
      process.exitCode = 1;
    }
  })
  .finally(() => db.$disconnect());
