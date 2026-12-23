// Run with node -r ts-node/register/transpile-only test/ops-socket.cjs.
// Requires socket.io-client locally or in the sibling frontend checkout.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Server } = require('socket.io');
const { io } = require(
  require.resolve('socket.io-client', {
    paths: [process.cwd(), '../fanaye-resturant'],
  }),
);
const { OpsGateway } = require('../src/realtime/ops.gateway');
const {
  tenantRoom,
  branchRoom,
  managerRoom,
  stationRoom,
  staffRoom,
  cashierRoom,
} = require('../src/realtime/ops-rooms');

async function run() {
  const server = new Server({ serveClient: false });
  const http = require('node:http').createServer();
  server.attach(http);
  const ops = server.of('/ops');
  const accounts = {
    waiter: ['one', 'a', 'WAITER'],
    kitchen: ['one', 'a', 'CHEF', 'grill'],
    manager: ['one', 'a', 'MANAGER'],
    cashier: ['one', 'a', 'CASHIER'],
    otherBranch: ['one', 'b', 'MANAGER'],
    otherTenant: ['two', 'c', 'MANAGER'],
  };
  const gateway = new OpsGateway(
    { verifyAsync: async (token) => ({ id: token }) },
    { getOrThrow: () => 'fixture' },
    {
      getByUserId: async (userId) => {
        const [tenantId, branchId, roleCode, stationId] = accounts[userId];
        return {
          tenantId,
          branchId,
          roleCode,
          userId,
          stationId,
          staffMembershipId: userId,
        };
      },
    },
  );
  gateway.server = ops;
  ops.on('connection', (client) => gateway.handleConnection(client));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const clients = {},
    received = {};
  const ready = (client) =>
    once(client, 'ops.connected', { signal: AbortSignal.timeout(4000) });
  const send = (type, rooms) =>
    gateway.dispatch({
      type,
      rooms,
      tenantId: 'one',
      branchId: 'a',
      severity: 'INFO',
      title: type,
      payload: { privateDetails: true },
    });
  const flush = async () => {
    const pending = Object.values(clients).map((c) =>
      once(c, 'test.flush', { signal: AbortSignal.timeout(4000) }),
    );
    ops.emit('test.flush');
    await Promise.all(pending);
  };
  try {
    for (const token of Object.keys(accounts)) {
      const c = (clients[token] = io(
        'http://127.0.0.1:' + http.address().port + '/ops',
        {
          auth: { token },
          transports: ['websocket'],
          forceNew: true,
          autoConnect: false,
        },
      ));
      received[token] = [];
      c.on('ops.notification', (e) => received[token].push(e.type));
      c.on('ops.inventory.changed', (...args) => received[token].push(args));
      const connected = ready(c);
      c.connect();
      await connected;
    }
    send('ticket.queued', [stationRoom('grill')]);
    send('item.ready', [staffRoom('waiter')]);
    send('bill.request.created', [cashierRoom('a'), managerRoom('a')]);
    send('payment.settled', [branchRoom('a'), cashierRoom('a')]);
    await flush();
    assert.deepEqual(received.kitchen, ['ticket.queued', 'payment.settled']);
    assert.deepEqual(received.waiter, ['item.ready', 'payment.settled']);
    for (const role of ['manager', 'cashier'])
      assert.deepEqual(received[role], [
        'bill.request.created',
        'payment.settled',
      ]);
    assert.deepEqual(received.otherBranch, []);
    console.log('PASS multi-room delivery and order, bill and payment routing');
    const reconnected = ready(clients.manager);
    clients.manager.io.engine.close();
    await reconnected;
    const types = [
      'inventory.purchase_handover.created',
      'inventory.supply_request.approved',
      'inventory.transfer.sent',
      'inventory.transfer.updated',
      'inventory.transfer.received',
    ];
    for (const type of types)
      send(type, [tenantRoom('one'), branchRoom('a'), managerRoom('a')]);
    await flush();
    assert.deepEqual(received.manager.slice(2), types);
    assert.deepEqual(
      received.otherBranch,
      types.map(() => []),
    );
    assert.deepEqual(received.otherTenant, []);
    console.log(
      'PASS reconnect, inventory refresh without branch details and tenant isolation',
    );
  } finally {
    for (const client of Object.values(clients)) client.close();
    await server.close();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
