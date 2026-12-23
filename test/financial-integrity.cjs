// Run from the backend root on the local restaurant fixture (one branch with
// a waiter outside order, manager, free table and four available menu items).
// The services use a shared rollback-only transaction. External notifications,
// identity, bank calls, queues and stock are stubbed. No live transfers occur.
// node -r dotenv/config -r ts-node/register/transpile-only test/financial-integrity.cjs
const { PrismaClient } = require('@prisma/client');
const assert = require('node:assert/strict');
const url = new URL(process.env.DATABASE_URL);
assert.ok(
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.searchParams.has('host') &&
    process.env.NODE_ENV !== 'production',
  'Use a local development database',
);
const db = new PrismaClient();
const testFlow = async () => {
  const { randomUUID: key } = require('crypto');
  const rollback = new Error('rollback');
  const counts = () =>
    Promise.all(
      [
        'order',
        'orderItem',
        'bill',
        'payment',
        'tableSession',
        'outsideOrder',
        'cancellationRequest',
      ].map((m) => db[m].count()),
    );
  const orig = await counts();
  try {
    await db.$transaction(
      async (tx) => {
        const prisma = new Proxy(tx, {
          get(t, p) {
            return p === '$transaction'
              ? (fn) => (typeof fn === 'function' ? fn(tx) : Promise.all(fn))
              : t[p];
          },
        });
        const o = await tx.outsideOrder.findFirst({
            where: { source: 'WAITER' },
          }),
          { tenantId, branchId, businessDate } = o;
        const membership = await tx.tenantStaffMembership.findUnique({
          where: { id: o.createdByMembershipId },
        });
        const manager = await tx.tenantStaffMembership.findFirst({
          where: {
            tenantId,
            roleAssignments: {
              some: { role: { code: { in: ['MANAGER', 'OWNER_ADMIN'] } } },
            },
          },
        });
        const ctx = {
          tenantId,
          branchId,
          staffMembershipId: membership.id,
          roleCode: 'WAITER',
          userId: membership.userId,
          shiftSessionId: o.waiterShiftSessionId,
        };
        const mgr = {
          ...ctx,
          roleCode: 'MANAGER',
          staffMembershipId: manager.id,
          userId: manager.userId,
        };
        const waiter = async () => ctx,
          noop = async () => {},
          mock = new Proxy({}, { get: () => noop });
        function service(path, cls) {
          return Object.assign(
            Object.create(
              require('../src/' + path + '.service')[cls].prototype,
            ),
            {
              prisma,
              requireBranch: async () => mgr,
              requireCollectorOnShift: waiter,
              requireWaiterShift: waiter,
              requireWaiterOnShift: waiter,
              casl: mock,
              opsNotify: mock,
              realtime: mock,
              inventory: mock,
              orderSlaQueue: mock,
              dailyClose: mock,
            },
          );
        }
        const orders = service('orders/orders', 'OrdersService'),
          outside = service(
            'outside-orders/outside-orders',
            'OutsideOrdersService',
          ),
          billing = service('billing/billing', 'BillingService'),
          mut = service(
            'orders/order-item-mutations',
            'OrderItemMutationsService',
          ),
          close = service('daily-close/daily-close', 'DailyCloseService');
        const menu = await tx.menuItem.findMany({
          where: {
            menu: { branchId, status: 'ACTIVE' },
            status: 'ACTIVE',
            soldOut: false,
            station: { status: 'ACTIVE' },
          },
        });
        const table = await tx.diningTable.findFirstOrThrow({
          where: {
            branchId,
            sessions: { none: { closedAt: null, status: { not: 'CLOSED' } } },
          },
        });
        const id = ctx.userId;
        const snapshot = async (d) => {
          let x = (await close.buildSnapshot(branchId, d)).raw;
          return [
            x.netBilledSales,
            x.cashSales,
            x.cancelledValue,
            x.kitchenTicketValue,
          ].map(Number);
        };
        const today = new Date(
          new Date(Date.now() + 10800000).toISOString().slice(0, 10),
        );
        const before = await snapshot(businessDate),
          before2 = await snapshot(today);
        const diff = async (d, start) =>
          (await snapshot(d)).map((x, i) => x - start[i]);
        async function open(out, n) {
          let session = out
            ? (
                await outside.createOutsideOrder(id, {
                  destinationName: 'Rollback audit',
                  destinationType: 'CAFE',
                  requiresMaterialReturn: false,
                })
              ).data
            : await tx.tableSession.create({
                data: {
                  tenantId,
                  branchId,
                  businessDate,
                  tableId: table.id,
                  primaryWaiterMembershipId: ctx.staffMembershipId,
                  primaryWaiterShiftSessionId: ctx.shiftSessionId,
                  status: 'OPEN',
                  openedAt: new Date(),
                },
              });
          let where = out
            ? { outsideOrderId: session.id }
            : { tableSessionId: session.id };
          let version = async () => {
            let s = await tx[out ? 'outsideOrder' : 'tableSession'].findUnique({
              where: { id: session.id },
            });
            return out
              ? { expectedOutsideOrderVersion: s.version }
              : { expectedTableSessionVersion: s.version };
          };
          await orders.confirmOrder(
            id,
            {
              ...where,
              ...(await version()),
              items: menu
                .slice(0, n)
                .map((x) => ({ menuItemId: x.id, quantity: 1 })),
            },
            key(),
          );
          let items = await tx.orderItem.findMany({
            where,
            orderBy: { id: 'asc' },
          });
          return {
            items,
            generate: async () => {
              await billing[out ? 'requestBillForOutsideOrder' : 'requestBill'](
                id,
                session.id,
                await version(),
                key(),
              );
              let req = await tx.billRequest.findFirst({ where });
              await billing.generateBill(
                mgr.userId,
                req.id,
                await version(),
                key(),
              );
              return tx.bill.findFirst({ where });
            },
          };
        }
        const cancel = async (i) =>
          mut.directCancel(id, i.id, {
            expectedVersion: i.version,
            reason: 'Rollback test',
          });
        async function decide(i, approve) {
          let row = await tx.orderItem.update({
            where: { id: i.id },
            data: { state: 'IN_PREPARATION' },
          });
          await mut.requestCancellation(id, i.id, {
            expectedVersion: row.version,
            reason: 'Rollback test',
          });
          const req = await tx.cancellationRequest.findFirst({
            where: { orderItemId: i.id },
            include: { orderItem: true },
          });
          await mut[approve ? 'approveCancellation' : 'rejectCancellation'](
            mgr.userId,
            req.id,
            {
              expectedOrderItemVersion: req.orderItem.version,
              decisionReason: 'Rollback audit',
            },
          );
        }
        const pay = async (b) => {
          let args = [
            id,
            b.id,
            {
              amount: Number(b.totalAmount),
              cashTendered: Number(b.totalAmount),
              expectedBillVersion: b.version,
            },
            key(),
          ];
          await billing.payCash(...args);
          await billing.payCash(...args);
          assert.equal(await tx.payment.count({ where: { billId: b.id } }), 1);
        };
        const a = await open(false, 4);
        const [first, second, third, fourth] = a.items;
        const stations = service('stations/stations','StationsService');
        stations.requireStation = async () => mgr;
        const preparing = await stations.startPreparation(mgr.userId, fourth.id, {
          expectedVersion: fourth.version,
        });
        assert.equal(preparing.state, 'IN_PREPARATION');
        const ready = await stations.markReady(mgr.userId, fourth.id, {
          expectedVersion: preparing.version,
        });
        assert.equal(ready.state, 'READY');
        console.log('PASS confirmed order through station preparation and readiness');
        const price = (i) => Number(i.unitPriceSnapshot) * i.quantity;
        await cancel(first);
        await decide(second, true);
        await decide(third, false);
        const b = await a.generate();
        assert.equal(Number(b.totalAmount), price(third) + price(fourth));
        const [net, cash, cancelled, kitchen] = await diff(
          businessDate,
          before,
        );
        assert.deepEqual(
          [net, cash, cancelled, kitchen],
          [
            Number(b.totalAmount),
            0,
            price(first) + price(second),
            Number(b.totalAmount),
          ],
        );
        const attempt = (bill, amount) =>
          billing.payCash(
            id,
            bill.id,
            { amount, cashTendered: amount, expectedBillVersion: bill.version },
            key(),
          );
        const approvedItem = await tx.orderItem.findUnique({
          where: { id: third.id },
        });
        await mut.requestCancellation(id, third.id, {
          expectedVersion: approvedItem.version,
          reason: 'Rollback cancellation',
        });
        const request = await tx.cancellationRequest.findFirst({
          where: { orderItemId: third.id, status: 'PENDING' },
          include: { orderItem: true },
        });
        await assert.rejects(
          () => attempt(b, 1),
          (err) => err.response.code === 'PENDING_ORDER_APPROVAL',
        );
        const decision = () =>
          mut.approveCancellation(mgr.userId, request.id, {
            expectedOrderItemVersion: request.orderItem.version,
            decisionReason: 'Test',
          });
        await decision();
        await assert.rejects(decision);
        await assert.rejects(() => attempt(b, 1));
        let updated = await tx.bill.findUnique({ where: { id: b.id } });
        assert.equal(Number(updated.totalAmount), price(fourth));
        assert.equal(Number(updated.cancelledAmount), price(third));
        await pay(updated);
        await assert.rejects(() => cancel(fourth));
        if (+today !== +businessDate)
          assert.deepEqual(await diff(today, before2), [0, 0, 0, 0]);
        console.log(
          'PASS cancellation, rejection, pending, stale version, retry, paid protection, date separation',
        );
        const ext = await open(true, 3);
        const partial = await ext.generate();
        await attempt(partial, 1);
        await cancel(ext.items[0]);
        let p = await tx.bill.findUnique({ where: { id: partial.id } });
        assert.equal(
          Number(p.totalAmount),
          price(ext.items[1]) + price(ext.items[2]),
        );
        assert.equal(Number(p.amountPaid), 1);
        await attempt(p, Number(p.totalAmount) - 2);
        await assert.rejects(
          () => cancel(ext.items[1]),
          (e) => e.response.code === 'AUTHORIZED_REFUND_REQUIRED',
        );
        p = await tx.bill.findUnique({ where: { id: p.id } });
        await attempt(p, 1);
        console.log('PASS outside cancellation, partial payment, refund guard');
        const mixed = await open(true, 1);
        const mixedBill = await mixed.generate();
        billing.verifyEt = { isEnabled: () => false };
        billing.paymentBanks = mock;
        const proof = await tx.file.create({ data: { path: 'rollback-test' } });
        const other = await tx.file.create({
          data: { path: 'rollback-test-2' },
        });
        const transfer = (fileId, ref, version) =>
          billing.payTransfer(
            id,
            mixedBill.id,
            {
              fileId,
              amount: 5,
              reference: ref,
              bankProvider: 'other',
              transferChannel: 'BANK',
              expectedBillVersion: version,
            },
            key(),
          );
        const ref = key();
        await transfer(proof.id, ref, mixedBill.version);
        const latest = await tx.bill.findUniqueOrThrow({
          where: { id: mixedBill.id },
        });
        await assert.rejects(
          () => transfer(proof.id, key(), latest.version),
          (e) => e.response.code === 'TRANSFER_ALREADY_USED',
        );
        await assert.rejects(
          () => transfer(other.id, ref, latest.version),
          (e) => e.response.code === 'TRANSFER_ALREADY_USED',
        );
        await attempt(latest, Number(latest.totalAmount) - 5);
        console.log(
          'PASS mixed transfer and cash, reused proof, reused reference',
        );
        const { reconcile } = require('../src/billing/reconciliation');
        let report = await reconcile(
          tx,
          [branchId],
          businessDate,
          businessDate,
        );
        assert.equal(report.issueCount, 0);
        const day = businessDate.toISOString().slice(0, 10);
        close.requirePrepare = async () => mgr;
        const created = await close.create(
          mgr.userId,
          { businessDate: day },
          key(),
        );
        const saved = await close.toDtoFromId(tx, created.data.dailyCloseId);
        assert.equal(
          created.data.summary.kitchenTicketValue,
          saved.summary.kitchenTicketValue,
        );
        assert.notEqual(
          saved.summary.kitchenTicketValue,
          saved.summary.grossOrderValue,
        );
        const review = await close.financialAudit(mgr.userId, day, day);
        assert.equal(review.data.issueCount, 0);
        close.requirePrepare = waiter;
        await assert.rejects(() => close.financialAudit(id, day, day));
        console.log(
          'PASS saved kitchen and gross totals, manager access and waiter denial',
        );
        await tx.bill.update({
          where: { id: b.id },
          data: { amountPaid: { increment: 1 } },
        });
        const blocked = await close.buildSnapshot(branchId, businessDate);
        assert.ok(
          blocked.blockers.some((r) => r.code === 'FINANCIAL_PAYMENT_BALANCE'),
        );
        close.requireLock = async () => mgr;
        await assert.rejects(
          () =>
            close.lock(
              mgr.userId,
              created.data.dailyCloseId,
              { expectedVersion: created.data.version },
              key(),
            ),
          (e) =>
            e.response?.code === 'DAILY_CLOSE_BLOCKED' &&
            e.response.errors.blockers.some(
              (r) => r.code === 'FINANCIAL_PAYMENT_BALANCE',
            ),
        );
        const {
          SuperAdminService,
        } = require('../src/super-admin/super-admin.service');
        const admin = Object.assign(
          Object.create(SuperAdminService.prototype),
          { prisma },
        );
        await assert.rejects(() =>
          admin.financialAudit(id, tenantId, day, day),
        );
        const superUser = await tx.appUser.findFirst({
          where: {
            platformRoles: {
              some: { status: 'ACTIVE', roleCode: 'PLATFORM_SUPER_ADMIN' },
            },
          },
        });
        if (superUser) {
          const review = await admin.financialAudit(
            superUser.id,
            tenantId,
            day,
            day,
          );
          assert.ok(
            review.data.issues.some((r) => r.code === 'PAYMENT_BALANCE'),
          );
          console.log('PASS super-admin tenant audit');
        }
        console.log(
          'PASS daily close lock blocked, super-admin endpoint denies waiter',
        );
        // An isolated, balanced day can still close. Locking it must then
        // prevent any further order or payment writes to its business date.
        close.requirePrepare = async () => mgr;
        const emptyDay = '2000-01-01';
        const clean = await close.create(
          mgr.userId,
          { businessDate: emptyDay },
          key(),
        );
        await close.lock(
          mgr.userId,
          clean.data.dailyCloseId,
          { expectedVersion: clean.data.version },
          key(),
        );
        const { lockSeat } = require('../src/billing/financial-guard');
        await assert.rejects(
          () =>
            lockSeat(tx, {
              outsideOrderId: key(),
              businessDate: new Date(emptyDay),
              branchId,
            }),
          (e) => e.response?.code === 'DAILY_CLOSE_LOCKED',
        );
        console.log('PASS clean close and locked day protection');
        throw rollback;
      },
      { timeout: 90000 },
    );
  } catch (e) {
    if (e !== rollback) throw e;
  }
  assert.deepEqual(await counts(), orig);
  console.log('rollback verified');
};
const testLocks = async () => {
  const { lockBranch, lockSeat } = require('../src/billing/financial-guard');
  const { randomUUID } = require('crypto');
  const row = await db.outsideOrder.findFirst();
  const seat = {
    branchId: row.branchId,
    businessDate: new Date('2040-01-10'),
    outsideOrderId: randomUUID(),
  };
  let signal, release;
  const locked = new Promise((r) => (signal = r)),
    finish = new Promise((r) => (release = r));
  const held = db.$transaction(
    async (tx) => {
      await lockSeat(tx, seat);
      signal();
      await finish;
    },
    { timeout: 15000 },
  );
  await locked;
  try {
    await db.$transaction((tx) =>
      lockSeat(tx, { ...seat, outsideOrderId: randomUUID() }),
    );
    for (let check of [
      (tx) => lockSeat(tx, seat),
      (tx) => lockBranch(tx, seat.branchId, true),
    ]) {
      await assert.rejects(
        db.$transaction(async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL lock_timeout='300ms'");
          await check(tx);
        }),
        (e) => e.meta?.code === '55P03',
      );
    }
  } finally {
    release();
    await held;
  }
  await db.$transaction((tx) => lockBranch(tx, seat.branchId, true));
  console.log(
    'PASS concurrent seat exclusion, unrelated seat, daily close lock and release',
  );
};
testLocks()
  .then(testFlow)
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
