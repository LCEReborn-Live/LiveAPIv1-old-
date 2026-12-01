import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/server.js';
import { NetworkStatus } from '../src/network-status.js';
import { Relay } from '../src/relay.js';
import { RemoteRelay } from '../src/remote-relay.js';

const ADMIN = 'network-status-test-admin-secret-at-least-32';
const report = (guestId, changes = {}) => ({ guest_id: guestId, route: 'direct_p2p', state: 'connected',
  started_at: Date.now(), bytes_up: 10, bytes_down: 20, purpose: 'game', ...changes });

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'live-network-status-'));
  const server = createApp(join(directory, 'test.db'), { networkAdminToken: '', p2p: { iceServers: [] }, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const call = async (method, path, body, token) => {
    const response = await fetch(base + path, { method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const users = {};
  for (const name of ['Alice', 'Bob']) {
    assert.equal((await call('POST', '/accounts', { username: name, password: 'safe password' })).status, 201);
    const session = (await call('POST', '/sessions', { username: name, password: 'safe password' })).data;
    users[name] = { ...session.user, token: session.token };
  }
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  return { server, call, users };
}

test('connection reports are owner-scoped and operator access uses a separate secret', async t => {
  const { call, users } = await fixture(t, { networkAdminToken: ADMIN });
  const { Alice, Bob } = users;
  const path = `/network/connections/${'a'.repeat(24)}`;
  assert.equal((await call('PUT', path, report(Bob.id))).status, 401);
  assert.equal((await call('PUT', path, report(Bob.id), Alice.token)).status, 403);
  assert.equal((await call('PUT', '/p2p/host', { version: 1, name: 'World', visibility: 'public' }, Alice.token)).status, 200);
  const body = report(Bob.id);
  assert.equal((await call('PUT', path, { ...body, owner_id: Bob.id }, Alice.token)).status, 400);
  assert.equal((await call('PUT', path, { ...body, guest_id: 999999 }, Alice.token)).status, 400);
  assert.equal((await call('PUT', path, { ...body, fallback_reason: 'raw private address!' }, Alice.token)).status, 400);
  assert.equal((await call('PUT', path, body, Alice.token)).status, 200);
  const own = (await call('GET', '/servers/mine/connections', undefined, Alice.token)).data;
  assert.equal(own.connections.length, 1);
  assert.equal(own.connections[0].source, 'host_report');
  assert.equal(own.connections[0].freshness, 'fresh');
  assert.equal(own.connections[0].owner_id, Alice.id);
  assert.equal(own.connections[0].guest_id, Bob.id);
  assert.equal(own.connections[0].owner_username, 'Alice');
  assert.equal(own.connections[0].guest_username, 'Bob');
  assert.equal(own.summary.by_route.direct_p2p, 1);
  assert.equal(own.summary.game, 1);
  assert.deepEqual((await call('GET', '/servers/mine/connections', undefined, Bob.token)).data.connections, []);
  assert.equal((await call('GET', '/admin/network')).status, 403);
  assert.equal((await call('GET', '/admin/network', undefined, Alice.token)).status, 403);
  const admin = await call('GET', '/admin/network', undefined, ADMIN);
  assert.equal(admin.status, 200);
  assert.equal(admin.data.connections[0].owner_id, Alice.id);
  assert.equal(admin.data.connections[0].owner_username, 'Alice');
  assert.equal(admin.data.connections[0].guest_username, 'Bob');
  assert.equal(JSON.stringify(admin.data).includes(ADMIN), false);
  const unknownId = 'b'.repeat(24);
  assert.equal((await call('PUT', `/network/connections/${unknownId}`, report(null, { route: 'direct_tcp', purpose: 'unknown' }), Alice.token)).status, 200);
  const unknown = (await call('GET', '/servers/mine/connections', undefined, Alice.token)).data.connections
    .find(connection => connection.connection_id === unknownId);
  assert.equal(unknown.owner_username, 'Alice');
  assert.equal(unknown.guest_id, null);
  assert.equal(unknown.guest_username, null);
  assert.equal((await call('PUT', path, { ...body, bytes_up: 9 }, Alice.token)).status, 409);
  assert.equal((await call('PUT', path, { ...body, state: 'closed', bytes_up: 30 }, Alice.token)).status, 200);
  assert.equal((await call('PUT', path, { ...body, bytes_up: 30 }, Alice.token)).status, 409);
});

test('operator status is disabled by default and ticket consumption returns the verified guest', async t => {
  const { call, users } = await fixture(t);
  assert.equal((await call('GET', '/admin/network', undefined, ADMIN)).status, 404);
  assert.equal((await call('PUT', '/servers/mine', { name: 'World', address: '127.0.0.1', port: 25570, ticketed: true }, users.Alice.token)).status, 200);
  const ticket = (await call('POST', `/servers/${users.Alice.id}/join-ticket`, {}, users.Bob.token)).data.ticket;
  const consumed = await call('POST', '/join-tickets/consume', { ticket }, users.Alice.token);
  assert.deepEqual(consumed, { status: 200, data: { ok: true, guest_id: users.Bob.id } });
  assert.equal((await call('POST', '/join-tickets/consume', { ticket }, users.Alice.token)).status, 403);
});

test('reports expire, capacity stays bounded, and probes are not counted as game connections', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const status = new NetworkStatus({ maxEntries: 2, staleMs: 50, retentionMs: 30 });
  const auth = { isHost: () => true, knownGuest: () => true };
  const first = report(2);
  status.report(1, 'a'.repeat(24), first, auth);
  status.report(1, 'b'.repeat(24), report(null, { route: 'relay', purpose: 'probe' }), auth);
  assert.throws(() => status.report(1, 'c'.repeat(24), report(3), auth), { status: 503 });
  const initial = status.view();
  assert.equal(initial.summary.active, 1);
  assert.equal(initial.summary.probes, 1);
  assert.equal(initial.summary.by_route.relay, 0);
  assert.throws(() => status.report(1, 'a'.repeat(24), { ...first, bytes_down: -1 }, auth), { status: 400 });
  now += 60;
  assert.equal(status.view().summary.stale, 2);
  status.report(1, 'c'.repeat(24), report(3, { state: 'closed' }), auth);
  assert.equal(status.reports.size, 2);
  now += 40;
  assert.deepEqual(status.view().connections, []);
});

function line(socket) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const done = chunk => {
      buffer += chunk.toString('utf8');
      if (!buffer.includes('\n')) return;
      socket.removeListener('data', done);
      socket.removeListener('error', reject);
      try { resolve(JSON.parse(buffer.slice(0, buffer.indexOf('\n')))); } catch (error) { reject(error); }
    };
    socket.on('data', done);
    socket.once('error', reject);
  });
}

async function connect(port) {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  return socket;
}

test('relay snapshots observe actual bytes and merge host reports by relay connection ID', async () => {
  let authorizations = 0;
  const relay = new Relay({ controlPort: 0, firstPort: 0, lastPort: 0,
    authorizeJoin: () => { ++authorizations; return 2; } });
  const sockets = [];
  try {
    const room = await relay.createRoom(1);
    const host = await connect(room.control_port); sockets.push(host);
    const ready = line(host);
    host.write(JSON.stringify({ role: 'host', room: room.id, secret: room.secret }) + '\n');
    assert.equal((await ready).type, 'ready');
    const joining = line(host);
    const guest = await connect(room.port); sockets.push(guest);
    guest.write(JSON.stringify({ ticket: 'a'.repeat(64), fallback_reason: 'p2p_timeout', purpose: 'probe' }) + '\nUP');
    const request = await joining;
    assert.equal(request.guest_id, 2);
    assert.equal(request.fallback_reason, 'p2p_timeout');
    assert.equal(request.purpose, 'probe');
    const data = await connect(room.control_port); sockets.push(data);
    const up = once(data, 'data');
    const down = once(guest, 'data');
    data.write(JSON.stringify({ role: 'data', room: room.id, secret: room.secret, join: request.id }) + '\nDOWN');
    assert.equal((await up)[0].toString(), 'UP');
    assert.equal((await down)[0].toString(), 'DOWN');
    const snapshot = relay.snapshot();
    assert.equal(snapshot.connections[0].bytes_up, 2);
    assert.equal(snapshot.connections[0].bytes_down, 4);
    assert.equal(snapshot.connections[0].source, 'relay_observed');
    assert.equal(snapshot.connections[0].purpose, 'probe');
    assert.equal(JSON.stringify(snapshot).includes(room.secret), false);
    assert.equal(JSON.stringify(snapshot).includes('127.0.0.1'), false);
    const status = new NetworkStatus();
    status.report(1, request.id, report(2, { route: 'relay', purpose: 'probe' }), { isHost: () => true, knownGuest: () => true });
    const view = status.view([{ node: 'primary', available: true, ...snapshot }], 1);
    assert.equal(view.connections.length, 1);
    assert.equal(view.connections[0].source, 'relay_observed');
    assert.equal(view.connections[0].bytes_up, 2);
    assert.equal(view.summary.probes, 1);
    assert.equal(view.summary.active, 0);
    assert.equal(status.view([{ node: 'primary', available: true, ...snapshot }], 3).connections.length, 0);
    const invalid = await connect(room.port); sockets.push(invalid);
    const rejected = once(invalid, 'close');
    invalid.write(JSON.stringify({ ticket: 'b'.repeat(64), purpose: 'not-a-purpose' }) + '\n');
    await rejected;
    assert.equal(authorizations, 1);
    guest.destroy();
    for (let i = 0; i < 100 && relay.rooms.get(room.id).players.size; ++i) await delay(5);
    assert.equal(relay.snapshot().connections[0].state, 'closed');
  } finally {
    for (const socket of sockets) socket.destroy();
    await relay.shutdown();
  }
});

test('remote snapshots use the management secret and unavailable nodes remain explicit', async t => {
  let requested = false;
  const management = createServer((request, response) => {
    requested = true;
    assert.equal(request.headers.authorization, 'Bearer remote-test-secret');
    assert.equal(request.url, '/stats');
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end('{"error":"unavailable"}');
  });
  await new Promise(resolve => management.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => management.close(resolve)));
  const settings = { name: 'secondary', url: `http://127.0.0.1:${management.address().port}`, secret: 'remote-test-secret' };
  await assert.rejects(new RemoteRelay(settings).stats(), { status: 503 });
  const { call, users } = await fixture(t, { remoteRelay: settings });
  const result = await call('GET', '/servers/mine/connections', undefined, users.Alice.token);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.relay_nodes, [{ node: 'secondary', available: false }]);
  assert.equal(requested, true);
});

test('relay observations receive current account names within the authenticated owner scope', async t => {
  let snapshot;
  const management = createServer((request, response) => {
    assert.equal(request.headers.authorization, 'Bearer identity-test-secret');
    assert.equal(request.url, '/stats');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(snapshot));
  });
  await new Promise(resolve => management.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => management.close(resolve)));
  const { call, users } = await fixture(t, { networkAdminToken: ADMIN,
    remoteRelay: { name: 'secondary', url: `http://127.0.0.1:${management.address().port}`, secret: 'identity-test-secret' } });
  const now = Date.now();
  snapshot = { observed_at: now,
    rooms: [{ room_id: 'a'.repeat(24), owner_id: users.Alice.id, started_at: now, host_connected: true,
      players: 1, bytes_up: 12, bytes_down: 34, owner_username: 'untrusted name' }],
    connections: [{ connection_id: 'b'.repeat(24), room_id: 'a'.repeat(24), owner_id: users.Alice.id,
      guest_id: users.Bob.id, state: 'connected', started_at: now, reported_at: now, bytes_up: 12, bytes_down: 34,
      purpose: 'game', owner_username: 'untrusted name', guest_username: 'untrusted name', sdp: 'private SDP', ip: '192.0.2.1' }] };
  const own = (await call('GET', '/servers/mine/connections', undefined, users.Alice.token)).data;
  assert.equal(own.connections.length, 1);
  assert.equal(own.connections[0].source, 'relay_observed');
  assert.equal(own.connections[0].owner_id, users.Alice.id);
  assert.equal(own.connections[0].guest_id, users.Bob.id);
  assert.equal(own.connections[0].owner_username, 'Alice');
  assert.equal(own.connections[0].guest_username, 'Bob');
  assert.equal(own.relay_nodes[0].rooms[0].owner_username, 'Alice');
  assert.equal(JSON.stringify(own).includes('private SDP'), false);
  assert.equal(JSON.stringify(own).includes('192.0.2.1'), false);
  const other = (await call('GET', '/servers/mine/connections', undefined, users.Bob.token)).data;
  assert.deepEqual(other.connections, []);
  assert.deepEqual(other.relay_nodes[0].rooms, []);
  const admin = (await call('GET', '/admin/network', undefined, ADMIN)).data;
  assert.equal(admin.connections[0].owner_username, 'Alice');
  assert.equal(admin.connections[0].guest_username, 'Bob');
});
