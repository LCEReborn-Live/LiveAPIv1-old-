import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/server.js';
import { P2PSignaling } from '../src/p2p-signaling.js';

const offer = { seq: 1, type: 'description', description_type: 'offer', sdp: 'v=0\r\na=ice-ufrag:guest\r\n' };
const answer = { seq: 1, type: 'description', description_type: 'answer', sdp: 'v=0\r\na=ice-ufrag:host\r\n' };
const candidate = { seq: 2, type: 'candidate', candidate: 'candidate:1 1 udp 1 192.0.2.1 12345 typ host', mid: '0' };

async function fixture(t, p2p = {}, extra = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'live-p2p-'));
  const server = createApp(join(directory, 'test.db'), { ...extra, p2p: { iceServers: [], ...p2p } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const call = async (method, path, body, token, signal) => {
    const response = await fetch(base + path, { method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal });
    return { status: response.status, data: await response.json() };
  };
  const users = {};
  for (const name of ['Alice', 'Bob', 'Carol']) {
    assert.equal((await call('POST', '/accounts', { username: name, password: 'safe password' })).status, 201);
    const session = await call('POST', '/sessions', { username: name, password: 'safe password' });
    users[name] = { ...session.data.user, token: session.data.token };
  }
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const register = (body = {}) => call('PUT', '/p2p/host', { version: 1, name: 'World', visibility: 'public', ...body }, users.Alice.token);
  const attempt = host => call('POST', `/servers/${users.Alice.id}/p2p`, { version: 1, host_id: host.host_id }, users.Bob.token);
  return { server, call, users, register, attempt };
}

async function until(check) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Condition timed out');
    await delay(5);
  }
}

async function friends(call, first, second) {
  assert.equal((await call('POST', '/friends/requests', { username: second.username }, first.token)).status, 201);
  assert.equal((await call('POST', `/friends/requests/${first.id}/accept`, {}, second.token)).status, 200);
}

test('P2P-only discovery and signaling authenticate both roles and preserve replay', async t => {
  const { call, users, register, attempt } = await fixture(t);
  const { Alice, Bob, Carol } = users;
  assert.equal((await call('PUT', '/p2p/host', { version: 1, name: 'World' })).status, 401);
  const host = (await register()).data;
  assert.deepEqual(host.ice_servers, []);
  assert.equal(host.lease_ms, 60000);
  const listing = (await call('GET', '/servers', undefined, Bob.token)).data.servers[0];
  assert.equal(listing.owner_id, Alice.id);
  assert.equal(listing.direct, null);
  assert.equal(listing.relay, null);
  assert.deepEqual(listing.p2p, { version: 1, host_id: host.host_id });
  const session = (await attempt(host)).data;
  const path = `/p2p/${session.id}/signals`;
  assert.equal((await call('POST', path, { role: 'guest', messages: [offer, candidate] }, Bob.token)).status, 200);
  assert.equal((await call('POST', path, { role: 'guest', messages: [offer, candidate] }, Bob.token)).data.cursor, 2);
  assert.equal((await call('POST', path, { role: 'guest', messages: [{ ...candidate, seq: 4 }] }, Bob.token)).status, 409);
  assert.equal((await call('POST', path, { role: 'guest', messages: [{ ...candidate, mid: 'changed' }] }, Bob.token)).status, 409);
  assert.equal((await call('POST', path, { role: 'guest', messages: [answer] }, Bob.token)).status, 400);
  assert.equal((await call('POST', path, { role: 'host', messages: [answer] }, Bob.token)).status, 404);
  assert.equal((await call('POST', path, { role: 'host', messages: [answer] }, Alice.token)).status, 200);
  const received = await call('GET', path + '?role=host&after=0&wait=0', undefined, Alice.token);
  assert.deepEqual(received.data, { messages: [offer, candidate], cursor: 2 });
  assert.deepEqual((await call('GET', path + '?role=host&after=0&wait=0', undefined, Alice.token)).data, received.data);
  assert.deepEqual((await call('GET', path + '?role=guest&after=0&wait=0', undefined, Bob.token)).data.messages, [answer]);
  assert.equal((await call('GET', path + '?role=host&wait=0', undefined, Carol.token)).status, 404);
  assert.equal((await call('POST', path, { role: 'guest', messages: [offer] }, Carol.token)).status, 404);
  assert.equal((await call('DELETE', `/p2p/${session.id}`, undefined, Carol.token)).status, 404);
  const offersPath = `/p2p/host/offers?host_id=${host.host_id}&after=0&wait=0`;
  assert.equal((await call('GET', offersPath, undefined, Bob.token)).status, 404);
  assert.deepEqual((await call('GET', offersPath, undefined, Alice.token)).data.offers.map(item => [item.seq, item.id, item.guest_id]), [[1, session.id, Bob.id]]);
  assert.equal((await call('DELETE', `/p2p/${session.id}`, undefined, Bob.token)).status, 200);
  assert.equal((await call('GET', path + '?role=host&wait=0', undefined, Alice.token)).status, 404);
});

test('a remote relay outage preserves P2P/direct discovery and probes each failed node once per directory', async t => {
  // Keep the independent listing sweep outside this directory-request count.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const rooms = new Map();
  let unavailable = false;
  let missingOwner = null;
  let endpointRequests = 0;
  const management = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer directory-test-secret');
    response.setHeader('content-type', 'application/json');
    if (request.method === 'POST' && request.url === '/rooms') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const ownerId = JSON.parse(Buffer.concat(chunks).toString()).owner_id;
      const room = { id: ownerId.toString(16).padStart(24, '0'), owner_id: ownerId,
        address: 'relay.example.test', port: 30000 + ownerId, control_port: 29999, tls: true };
      rooms.set(ownerId, room);
      response.writeHead(201);
      return response.end(JSON.stringify(room));
    }
    const owner = /^\/owners\/(\d+)$/.exec(request.url);
    if (request.method === 'GET' && owner) {
      ++endpointRequests;
      if (unavailable || Number(owner[1]) === missingOwner) {
        response.writeHead(unavailable ? 503 : 404);
        return response.end('{"error":"unavailable"}');
      }
      const room = rooms.get(Number(owner[1]));
      return response.end(JSON.stringify({ endpoint: room ? { address: room.address, port: room.port, tls: true } : null }));
    }
    response.writeHead(404);
    response.end('{"error":"not found"}');
  });
  await new Promise(resolve => management.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => management.close(resolve)));
  const { call, users, register } = await fixture(t, {}, {
    remoteRelay: { name: 'secondary', url: `http://127.0.0.1:${management.address().port}`, secret: 'directory-test-secret' }
  });
  for (const host of Object.values(users))
    assert.equal((await call('POST', '/relay/rooms', { name: `${host.username} world`, visibility: 'public' }, host.token)).status, 201);
  const p2pHost = (await register()).data;
  assert.equal((await call('PUT', '/servers/mine', { name: 'Direct world', address: 'direct.example.test', port: 25570,
    visibility: 'public', ticketed: true }, users.Bob.token)).status, 200);
  assert.equal((await call('GET', '/servers', undefined, users.Bob.token)).data.servers.length, 3);

  unavailable = true;
  endpointRequests = 0;
  const outage = await call('GET', '/servers', undefined, users.Bob.token);
  assert.equal(outage.status, 200);
  assert.equal(endpointRequests, 1);
  assert.equal(outage.data.servers.length, 2);
  const p2pWorld = outage.data.servers.find(world => world.owner_id === users.Alice.id);
  assert.deepEqual(p2pWorld.p2p, { version: 1, host_id: p2pHost.host_id });
  assert.equal(p2pWorld.direct, null);
  assert.equal(p2pWorld.relay, null);
  const directWorld = outage.data.servers.find(world => world.owner_id === users.Bob.id);
  assert.deepEqual(directWorld.direct, { address: 'direct.example.test', port: 25570 });
  assert.equal(directWorld.relay, null);
  const ticket = await call('POST', `/servers/${users.Bob.id}/join-ticket`, {}, users.Alice.token);
  assert.equal(ticket.status, 201);
  assert.equal((await call('POST', '/join-tickets/consume', { ticket: ticket.data.ticket }, users.Bob.token)).status, 200);

  unavailable = false;
  missingOwner = users.Bob.id;
  endpointRequests = 0;
  const recovered = await call('GET', '/servers', undefined, users.Bob.token);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.servers.length, 3);
  assert.equal(endpointRequests, 3);
  assert.equal(recovered.data.servers.find(world => world.owner_id === users.Alice.id).relay.address, 'relay.example.test');
  assert.equal(recovered.data.servers.find(world => world.owner_id === users.Carol.id).relay.address, 'relay.example.test');
});

test('a blackholed remote relay cannot exhaust the P2P directory client timeout', async t => {
  // Leave the actual fetch deadlines active, but isolate the directory request from the listing sweep.
  t.mock.timers.enable({ apis: ['setInterval'] });
  let sendHeaders = false;
  let endpointRequests = 0;
  let abortedRequests = 0;
  const management = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/rooms') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const ownerId = JSON.parse(Buffer.concat(chunks).toString()).owner_id;
      response.writeHead(201, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ id: ownerId.toString(16).padStart(24, '0'), owner_id: ownerId,
        address: 'relay.example.test', port: 30000 + ownerId, control_port: 29999 }));
    }
    if (request.method === 'GET' && /^\/owners\/\d+$/.test(request.url)) {
      ++endpointRequests;
      response.once('close', () => { ++abortedRequests; });
      if (sendHeaders) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.flushHeaders();
      }
      // Deliberately leave the response open; the API must abort the actual fetch.
      return;
    }
    response.writeHead(404);
    response.end('{}');
  });
  await new Promise(resolve => management.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { management.closeAllConnections(); management.close(resolve); }));
  const { call, users, register } = await fixture(t, {}, {
    remoteRelay: { name: 'secondary', url: `http://127.0.0.1:${management.address().port}`, secret: 'blackhole-test-secret' }
  });
  for (const host of [users.Alice, users.Carol])
    assert.equal((await call('POST', '/relay/rooms', { name: host.username, visibility: 'public' }, host.token)).status, 201);
  const host = (await register()).data;
  for (sendHeaders of [false, true]) {
    endpointRequests = 0;
    const previousAborts = abortedRequests;
    const startedAt = Date.now();
    const result = await call('GET', '/servers', undefined, users.Bob.token, AbortSignal.timeout(5000));
    assert.equal(result.status, 200);
    assert.ok(Date.now() - startedAt < 4000, 'directory response must leave room within the 5 second client timeout');
    assert.equal(endpointRequests, 1);
    assert.equal(result.data.servers.length, 1);
    assert.equal(result.data.servers[0].owner_id, users.Alice.id);
    assert.deepEqual(result.data.servers[0].p2p, { version: 1, host_id: host.host_id });
    assert.equal(result.data.servers[0].relay, null);
    await until(() => abortedRequests === previousAborts + 1);
  }
});

test('P2P host generations reject stale refreshes and cancel old negotiations', async t => {
  const { call, users, register, attempt } = await fixture(t);
  const first = (await register()).data;
  const pending = (await attempt(first)).data;
  const second = (await register()).data;
  assert.notEqual(first.host_id, second.host_id);
  assert.equal((await register({ host_id: first.host_id })).status, 409);
  assert.equal((await call('DELETE', `/p2p/host?host_id=${first.host_id}`, undefined, users.Alice.token)).status, 409);
  assert.equal((await attempt(first)).status, 409);
  assert.equal((await call('GET', `/p2p/${pending.id}/signals?role=guest&wait=0`, undefined, users.Bob.token)).status, 404);
  assert.equal((await register({ host_id: second.host_id })).data.host_id, second.host_id);
  assert.equal((await call('DELETE', '/servers/mine', undefined, users.Alice.token)).status, 200);
  assert.deepEqual((await call('GET', '/servers', undefined, users.Bob.token)).data.servers, []);
});

test('an expired host refresh returns 404 so its heartbeat can register again', async t => {
  const { register } = await fixture(t, { hostLeaseMs: 50 });
  const first = (await register()).data;
  await delay(75);
  assert.equal((await register({ host_id: first.host_id })).status, 404);
  const recovered = await register();
  assert.equal(recovered.status, 200);
  assert.notEqual(recovered.data.host_id, first.host_id);
});

test('a restarted signaling broker allows recovery without replacing an active generation', () => {
  const metadata = { name: 'World', visibility: 'public', matchmaking: {} };
  const previous = new P2PSignaling({ iceServers: [] });
  const oldHost = previous.register(1, metadata);
  previous.close();
  const restarted = new P2PSignaling({ iceServers: [] });
  try {
    assert.throws(() => restarted.register(1, metadata, oldHost.host_id), { status: 404 });
    const recovered = restarted.register(1, metadata);
    assert.notEqual(recovered.host_id, oldHost.host_id);
    assert.throws(() => restarted.register(1, metadata, oldHost.host_id), { status: 409 });
    assert.equal(restarted.register(1, metadata, recovered.host_id).host_id, recovered.host_id);
  } finally { restarted.close(); }
});

test('existing world privacy overrides P2P metadata and revocation wakes polls', async t => {
  const { server, call, users, register, attempt } = await fixture(t);
  const world = { name: 'Private', address: '127.0.0.1', port: 25570, visibility: 'friends', ticketed: true };
  assert.equal((await call('PUT', '/servers/mine', world, users.Alice.token)).status, 200);
  const host = (await register({ visibility: 'public' })).data;
  assert.deepEqual((await call('GET', '/servers', undefined, users.Bob.token)).data.servers, []);
  assert.equal((await attempt(host)).status, 404);
  assert.equal((await call('PUT', '/servers/mine', { ...world, visibility: 'public' }, users.Alice.token)).status, 200);
  const session = (await attempt(host)).data;
  const waiting = call('GET', `/p2p/${session.id}/signals?role=guest&wait=15000`, undefined, users.Bob.token);
  await until(() => server.p2p.waiters.size === 1);
  assert.equal((await call('PUT', '/servers/mine', world, users.Alice.token)).status, 200);
  assert.equal((await waiting).status, 404);
  assert.equal((await call('POST', `/p2p/${session.id}/signals`, { role: 'host', messages: [answer] }, users.Alice.token)).status, 404);
});

test('standalone P2P worlds support invitations and friends-of-friends membership', async t => {
  const { call, users, register, attempt } = await fixture(t);
  const { Alice, Bob, Carol } = users;
  await friends(call, Alice, Bob);
  await friends(call, Bob, Carol);
  const host = (await register({ name: 'Standalone World', visibility: 'invite_only' })).data;
  assert.equal((await attempt(host)).status, 404);
  assert.equal((await call('POST', '/servers/mine/invites', { username: 'Bob' }, Alice.token)).status, 201);
  const invitations = (await call('GET', '/game-invites', undefined, Bob.token)).data.invitations;
  assert.equal(invitations.length, 1);
  assert.equal(invitations[0].owner, 'Alice');
  assert.equal(invitations[0].name, 'Standalone World');
  assert.equal((await attempt(host)).status, 201);
  assert.equal((await call('PUT', '/servers/mine/members', { user_ids: [Bob.id] }, Alice.token)).status, 200);
  assert.equal((await register({ host_id: host.host_id, name: 'Standalone World', visibility: 'friends_of_friends' })).status, 200);
  assert.equal((await call('GET', '/servers', undefined, Carol.token)).data.servers.length, 1);
  assert.equal((await call('PUT', '/servers/mine/members', { user_ids: [] }, Alice.token)).status, 200);
  assert.equal((await call('GET', '/servers', undefined, Carol.token)).data.servers.length, 0);
  assert.equal((await register({ host_id: host.host_id, visibility: 'invite_only' })).status, 200);
  assert.equal((await call('DELETE', `/servers/mine/invites/${Bob.id}`, undefined, Alice.token)).status, 200);
  assert.equal((await attempt(host)).status, 404);
});

test('standalone generations and stops revoke old grants without stale-generation cleanup', async t => {
  const { call, users, register, attempt } = await fixture(t);
  const { Alice, Bob, Carol } = users;
  await friends(call, Alice, Bob);
  await friends(call, Bob, Carol);
  const first = (await register({ visibility: 'invite_only' })).data;
  assert.equal((await call('POST', '/servers/mine/invites', { username: 'Bob' }, Alice.token)).status, 201);
  assert.equal((await call('PUT', '/servers/mine/members', { user_ids: [Bob.id] }, Alice.token)).status, 200);
  assert.equal((await register({ host_id: first.host_id, visibility: 'invite_only' })).status, 200);
  assert.equal((await call('GET', '/game-invites', undefined, Bob.token)).data.invitations.length, 1);
  const second = (await register({ visibility: 'invite_only' })).data;
  assert.equal((await call('GET', '/game-invites', undefined, Bob.token)).data.invitations.length, 0);
  assert.equal((await attempt(second)).status, 404);
  assert.equal((await register({ host_id: second.host_id, visibility: 'friends_of_friends' })).status, 200);
  assert.equal((await call('GET', '/servers', undefined, Carol.token)).data.servers.length, 0);
  assert.equal((await call('PUT', '/servers/mine/members', { user_ids: [Bob.id] }, Alice.token)).status, 200);
  assert.equal((await call('POST', '/servers/mine/invites', { username: 'Bob' }, Alice.token)).status, 201);
  assert.equal((await call('DELETE', `/p2p/host?host_id=${first.host_id}`, undefined, Alice.token)).status, 409);
  assert.equal((await call('GET', '/servers', undefined, Carol.token)).data.servers.length, 1);
  assert.equal((await call('GET', '/game-invites', undefined, Bob.token)).data.invitations.length, 1);
  assert.equal((await call('DELETE', `/p2p/host?host_id=${second.host_id}`, undefined, Alice.token)).status, 200);
  assert.equal((await call('POST', '/servers/mine/invites', { username: 'Bob' }, Alice.token)).status, 404);
  assert.equal((await call('PUT', '/servers/mine/members', { user_ids: [Bob.id] }, Alice.token)).status, 404);
  const legacy = { name: 'Later TCP World', address: '127.0.0.1', port: 25570, ticketed: true };
  assert.equal((await call('PUT', '/servers/mine', { ...legacy, visibility: 'friends_of_friends' }, Alice.token)).status, 200);
  assert.equal((await call('GET', '/servers', undefined, Carol.token)).data.servers.length, 0);
  assert.equal((await call('PUT', '/servers/mine', { ...legacy, visibility: 'invite_only' }, Alice.token)).status, 200);
  assert.equal((await call('GET', '/servers', undefined, Bob.token)).data.servers.length, 0);
  assert.equal((await call('GET', '/game-invites', undefined, Bob.token)).data.invitations.length, 0);
});

test('expired standalone leases hide invitations and recovery cannot inherit their access', async t => {
  const { call, users, register, attempt } = await fixture(t, { hostLeaseMs: 200 });
  const { Alice, Bob, Carol } = users;
  await friends(call, Alice, Bob);
  const first = (await register({ visibility: 'invite_only' })).data;
  assert.equal((await call('POST', '/servers/mine/invites', { username: 'Bob' }, Alice.token)).status, 201);
  await delay(230);
  assert.equal((await call('GET', '/game-invites', undefined, Bob.token)).data.invitations.length, 0);
  assert.equal((await register({ host_id: first.host_id, visibility: 'invite_only' })).status, 404);
  const recovered = (await register({ visibility: 'invite_only' })).data;
  assert.equal((await attempt(recovered)).status, 404);
  assert.equal((await call('GET', '/game-invites', undefined, Bob.token)).data.invitations.length, 0);
  assert.equal((await call('PUT', '/servers/mine', { name: 'Private TCP World', address: '127.0.0.1', port: 25570,
    visibility: 'friends', ticketed: true }, Alice.token)).status, 200);
  await delay(230);
  assert.equal((await register({ visibility: 'public' })).status, 200);
  assert.equal((await call('GET', '/servers', undefined, Carol.token)).data.servers.length, 0);
});

test('relay-down worlds remain discoverable only when a fresh P2P host exists', async t => {
  const { call, users, register } = await fixture(t, {}, { relay: {
    bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0
  } });
  assert.equal((await call('POST', '/relay/rooms', { name: 'World', visibility: 'public' }, users.Alice.token)).status, 201);
  assert.deepEqual((await call('GET', '/servers', undefined, users.Bob.token)).data.servers, []);
  const host = (await register()).data;
  const listing = (await call('GET', '/servers', undefined, users.Bob.token)).data.servers[0];
  assert.deepEqual(listing.p2p, { version: 1, host_id: host.host_id });
  assert.equal(listing.relay, null);
  assert.equal(listing.direct, null);
});

test('negotiation capacity, message bounds and failed batches are bounded and atomic', async t => {
  const { server, call, users, register, attempt } = await fixture(t, { maxAttempts: 1, maxSdpBytes: 64, maxCandidates: 1 });
  const host = (await register()).data;
  const session = (await attempt(host)).data;
  assert.equal((await attempt(host)).status, 503);
  const path = `/p2p/${session.id}/signals`;
  assert.equal((await call('POST', path, { role: 'guest', messages: [{ ...offer, sdp: 'x'.repeat(65) }] }, users.Bob.token)).status, 400);
  assert.equal((await call('POST', path, { role: 'guest', messages: [offer, { ...candidate, seq: 3 }] }, users.Bob.token)).status, 409);
  assert.equal(server.p2p.totalBytes, 0);
  assert.equal((await call('POST', path, { role: 'guest', messages: [offer, candidate, { ...candidate, seq: 3 }] }, users.Bob.token)).status, 413);
  assert.equal(server.p2p.totalBytes, 0);
  assert.equal((await call('POST', path, { role: 'guest', messages: [offer], unexpected: true }, users.Bob.token)).status, 400);
  assert.equal((await call('POST', path, { role: 'guest', messages: [{ ...offer, sdp: 'x'.repeat(17000) }] }, users.Bob.token)).status, 413);
  assert.equal((await call('POST', path, { role: 'guest', messages: [offer, candidate] }, users.Bob.token)).status, 200);
  assert.ok(server.p2p.totalBytes > 0);
  assert.equal((await call('DELETE', `/p2p/${session.id}`, undefined, users.Alice.token)).status, 200);
  assert.equal(server.p2p.totalBytes, 0);
  assert.equal((await attempt(host)).status, 201);
});

test('host and guest concurrency caps are independent and self-joins keep roles separate', async t => {
  const { call, users, register, attempt } = await fixture(t, { maxPerHost: 2, maxPerGuest: 1 });
  const host = (await register()).data;
  assert.equal((await attempt(host)).status, 201);
  assert.equal((await attempt(host)).status, 429);
  const self = await call('POST', `/servers/${users.Alice.id}/p2p`, { version: 1, host_id: host.host_id }, users.Alice.token);
  assert.equal(self.status, 201);
  assert.equal((await call('POST', `/servers/${users.Alice.id}/p2p`, { version: 1, host_id: host.host_id }, users.Carol.token)).status, 429);
  const path = `/p2p/${self.data.id}/signals`;
  assert.equal((await call('POST', path, { role: 'guest', messages: [offer] }, users.Alice.token)).status, 200);
  assert.equal((await call('POST', path, { role: 'host', messages: [answer] }, users.Alice.token)).status, 200);
  assert.deepEqual((await call('GET', path + '?role=guest&wait=0', undefined, users.Alice.token)).data.messages, [answer]);
});

test('long polls wake, replay, abort and drain at shutdown without losing messages', async t => {
  const { server, call, users, register, attempt } = await fixture(t);
  const host = (await register()).data;
  const offerPath = `/p2p/host/offers?host_id=${host.host_id}&after=0&wait=15000`;
  const waiting = call('GET', offerPath, undefined, users.Alice.token);
  await until(() => server.p2p.waiters.size === 1);
  assert.equal((await call('GET', offerPath, undefined, users.Alice.token)).status, 409);
  const session = (await attempt(host)).data;
  const received = await waiting;
  assert.equal(received.data.offers[0].id, session.id);
  assert.deepEqual((await call('GET', offerPath, undefined, users.Alice.token)).data, received.data);
  const controller = new AbortController();
  const signalPath = `/p2p/${session.id}/signals?role=host&after=0&wait=15000`;
  const aborted = call('GET', signalPath, undefined, users.Alice.token, controller.signal);
  await until(() => server.p2p.waiters.size === 1);
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  await until(() => server.p2p.waiters.size === 0);
  const next = call('GET', signalPath, undefined, users.Alice.token);
  await until(() => server.p2p.waiters.size === 1);
  assert.equal((await call('POST', `/p2p/${session.id}/signals`, { role: 'guest', messages: [offer] }, users.Bob.token)).status, 200);
  assert.deepEqual((await next).data.messages, [offer]);
  const shutdown = call('GET', signalPath.replace('after=0', 'after=1'), undefined, users.Alice.token);
  await until(() => server.p2p.waiters.size === 1);
  const closed = new Promise(resolve => server.close(resolve));
  assert.equal((await shutdown).status, 503);
  await closed;
  assert.equal(server.p2p.waiters.size, 0);
});

test('attempt and host leases expire and revoked session tokens cannot receive delayed SDP', async t => {
  const { server, call, users, register, attempt } = await fixture(t);
  const host = (await register()).data;
  const session = (await attempt(host)).data;
  server.p2p.attempts.get(session.id).expiresAt = 0;
  assert.equal((await call('GET', `/p2p/${session.id}/signals?role=guest&wait=0`, undefined, users.Bob.token)).status, 404);
  const next = (await attempt(host)).data;
  const waiting = call('GET', `/p2p/${next.id}/signals?role=guest&wait=15000`, undefined, users.Bob.token);
  await until(() => server.p2p.waiters.size === 1);
  assert.equal((await call('DELETE', '/sessions', undefined, users.Bob.token)).status, 200);
  assert.equal((await waiting).status, 401);
  server.p2p.hosts.get(users.Alice.id).expiresAt = 0;
  assert.equal((await call('GET', '/servers', undefined, users.Alice.token)).data.servers.length, 0);
  assert.equal(server.p2p.attempts.size, 0);
});


test('route commit is advertised and enabled only for guests and hosts that opt in', async t => {
  const { call, users, register, attempt } = await fixture(t);
  const create = (host, token) => call('POST', `/servers/${users.Alice.id}/p2p`,
    { version: 1, host_id: host.host_id, route_commit: 1 }, token);
  const legacy = (await register()).data;
  assert.equal((await create(legacy, users.Bob.token)).data.route_commit, undefined);
  const host = (await register({ route_commit: 1 })).data;
  const listing = (await call('GET', '/servers', undefined, users.Bob.token)).data.servers[0];
  assert.equal(listing.p2p.route_commit, 1);
  assert.equal((await attempt(host)).data.route_commit, undefined);
  const modern = (await create(host, users.Bob.token)).data;
  assert.equal(modern.route_commit, 1);
  const offers = (await call('GET', `/p2p/host/offers?host_id=${host.host_id}&wait=0`, undefined, users.Alice.token)).data.offers;
  assert.equal(offers[0].route_commit, undefined);
  assert.equal(offers[1].id, modern.id);
  assert.equal(offers[1].route_commit, 1);
});
