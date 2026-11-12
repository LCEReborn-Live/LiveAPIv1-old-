import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { createServer } from 'node:http';
import { createApp } from '../src/server.js';
import { Relay } from '../src/relay.js';

test('API returns 429 and Retry-After without disrupting other request types', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'live-limits-'));
  const server = createApp(join(directory, 'test.db'), { rateLimits: {
    registration: [2, 0], authorization: [10, 0], rooms: [2, 1],
    tickets: [2, 1], writes: [10, 10], reads: [10, 10]
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, method = 'GET', body, token) => fetch(base + path, {
    method, headers: { ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  try {
    assert.equal((await call('/v1/accounts', 'POST', { username: 'Alice', password: 'safe password' })).status, 201);
    assert.equal((await call('/v1/accounts', 'POST', { username: 'Bob', password: 'safe password' })).status, 201);
    const denied = await call('/v1/accounts', 'POST', { username: 'Carol', password: 'safe password' });
    assert.equal(denied.status, 429);
    assert.ok(Number(denied.headers.get('retry-after')) > 0);
    assert.equal((await denied.json()).error, 'Too many requests');
    const login = await call('/v1/sessions', 'POST', { username: 'Alice', password: 'safe password' });
    const token = (await login.json()).token;
    assert.equal((await call('/v1/servers/mine', 'PUT', { name: 'World', address: '127.0.0.1', port: 25570,
      matchmaking: { enabled: true, mini_game_id: 2, filters: [] } }, token)).status, 200);
    assert.equal((await call('/v1/servers/1/join-ticket', 'POST', undefined, token)).status, 201);
    assert.equal((await call('/v1/servers/1/join-ticket', 'POST', undefined, token)).status, 429);
    const listings = await call('/v1/servers', 'GET', undefined, token);
    assert.equal(listings.status, 200);
    assert.equal((await listings.json()).servers[0].matchmaking.mini_game_id, 2);
    assert.equal((await call('/v1/health')).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('concurrent room creation cannot exceed global capacity', async () => {
  const relay = new Relay({ controlPort: 0, firstPort: 0, lastPort: 0, maxRooms: 1 });
  try {
    const results = await Promise.allSettled([relay.createRoom(1), relay.createRoom(2)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected' && result.reason.status === 503).length, 1);
    assert.equal(relay.rooms.size, 1);
  } finally {
    await relay.shutdown();
  }
});

test('global connection and bandwidth caps close excess sockets without stopping relay', async () => {
  const relay = new Relay({ controlPort: 0, maxConnections: 1, maxBytesPerSecond: 64 });
  await relay.ready;
  const connect = () => new Promise((resolve, reject) => {
    const socket = net.connect(relay.controlPort, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
  let first;
  let second;
  try {
    first = await connect();
    second = await connect();
    await new Promise(resolve => second.once('close', resolve));
    assert.equal(first.destroyed, false);
    first.write('x'.repeat(200));
    await new Promise(resolve => first.once('close', resolve));
    assert.equal(relay.activeSockets.size, 0);
    const recovered = await connect();
    recovered.destroy();
  } finally {
    first?.destroy();
    second?.destroy();
    await relay.shutdown();
  }
});

test('global relay room capacity fails cleanly and recovers when a room closes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'live-relay-limits-'));
  const server = createApp(join(directory, 'test.db'), { relay: {
    bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0,
    maxRooms: 1, maxConnections: 2, maxPendingJoins: 1, maxBytesPerSecond: 1024
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token) => fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body) });
  try {
    for (const username of ['Alice', 'Bob'])
      assert.equal((await post('/v1/accounts', { username, password: 'safe password' })).status, 201);
    const alice = (await (await post('/v1/sessions', { username: 'Alice', password: 'safe password' })).json()).token;
    const bob = (await (await post('/v1/sessions', { username: 'Bob', password: 'safe password' })).json()).token;
    const room = await (await post('/v1/relay/rooms', { name: 'World' }, alice)).json();
    const full = await post('/v1/relay/rooms', { name: 'Other World' }, bob);
    assert.equal(full.status, 503);
    assert.match((await full.json()).error, /capacity/);
    assert.equal((await fetch(base + `/v1/relay/rooms/${room.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${alice}` } })).status, 200);
    assert.equal((await post('/v1/relay/rooms', { name: 'Other World' }, bob)).status, 201);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('only new rooms move to the standby relay when primary available memory is below the threshold', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'live-memory-failover-'));
  const standbyRooms = new Map();
  let nextRoom = 1;
  const standby = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer test-secret') return response.writeHead(403).end();
    if (request.method === 'POST' && request.url === '/rooms') {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const ownerId = JSON.parse(raw).owner_id;
      const id = String(nextRoom++).padStart(24, 'a');
      const room = { id, secret: 'b'.repeat(64), address: 'standby.test', port: 30000, control_port: 8081, tls: true, owner_id: ownerId };
      standbyRooms.set(id, room);
      response.writeHead(201, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(room));
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Not found' }));
  });
  await new Promise(resolve => standby.listen(0, '127.0.0.1', resolve));
  let available = 99 * 1024 * 1024;
  const options = {
    relay: { bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0 },
    remoteRelay: { name: 'standby', url: `http://127.0.0.1:${standby.address().port}`, secret: 'test-secret' },
    primaryMinimumAvailableBytes: 100 * 1024 * 1024,
    primaryRecoveryAvailableBytes: 200 * 1024 * 1024,
    primaryMemoryAvailable: () => available
  };
  let server = createApp(join(directory, 'test.db'), options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token) => fetch(base + path, { method: 'POST', headers: {
    'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  try {
    for (const username of ['Alice', 'Bob'])
      assert.equal((await post('/v1/accounts', { username, password: 'safe password' })).status, 201);
    const alice = (await (await post('/v1/sessions', { username: 'Alice', password: 'safe password' })).json()).token;
    const bob = (await (await post('/v1/sessions', { username: 'Bob', password: 'safe password' })).json()).token;
    const standbyRoom = await (await post('/v1/relay/rooms', { name: 'Standby world' }, alice)).json();
    assert.equal(standbyRoom.address, 'standby.test');
    assert.equal(server.relay.rooms.size, 0);
    await new Promise(resolve => server.close(resolve));
    server = createApp(join(directory, 'test.db'), options);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    available = 101 * 1024 * 1024;
    const stillStandby = await (await post('/v1/relay/rooms', { name: 'Still standby world' }, bob)).json();
    assert.equal(stillStandby.address, 'standby.test');
    available = 201 * 1024 * 1024;
    const primaryRoom = await (await post('/v1/relay/rooms', { name: 'Recovered primary world' }, bob)).json();
    assert.equal(primaryRoom.address, '127.0.0.1');
    assert.equal(server.relay.rooms.size, 1);
    assert.equal(standbyRooms.has(standbyRoom.id), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => standby.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});
