
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { startHost } from './src/host-agent.js';
import { startJoin } from './src/join-agent.js';
import { connectP2P } from './src/p2p-agent.js';

const apiUrl = 'https://api.lcereborn.xyz';
const suffix = randomBytes(5).toString('hex');
const users = [];
const sockets = new Set();
const matchmaking = { enabled: true, mini_game_id: 1, filters: [{ id: 0, value: 1 }] };
const request = async (path, { method = 'GET', token, body } = {}) => {
  const headers = { ...(token ? { authorization: 'Bearer ' + token } : {}),
    ...(body ? { 'content-type': 'application/json' } : {}) };
  const response = await fetch(new URL('/v1' + path, apiUrl), { method, headers,
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(6000) });
  return { status: response.status, data: await response.json() };
};

async function account(role) {
  const username = 'Net' + role + suffix;
  const body = { username, password: randomBytes(24).toString('hex') };
  const created = await request('/accounts', { method: 'POST', body });
  assert.equal(created.status, 201);
  assert.ok(Number.isInteger(created.data.id ?? created.data.user?.id));
  const user = { username, id: created.data.id ?? created.data.user.id };
  users.push(user);
  const session = await request('/sessions', { method: 'POST', body });
  assert.equal(session.status, 201);
  assert.ok(/^[a-f0-9]{64}$/.test(session.data.token));
  assert.equal(session.data.user.id, user.id);
  user.token = session.data.token;
  const self = await request('/me', { token: user.token });
  assert.equal(self.status, 200);
  assert.equal(self.data.id, user.id);
  return user;
}

async function echo(stream, size) {
  const payload = randomBytes(size);
  payload[0] = 0xfe;
  const parts = [];
  let remaining = size;
  const result = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error('Echo timeout')), 10000);
    const finish = error => {
      clearTimeout(timeout);
      stream.removeListener('data', receive);
      stream.removeListener('error', finish);
      stream.removeListener('close', closed);
      if (error) reject(error); else resolve(Buffer.concat(parts));
    };
    const closed = () => finish(new Error('Echo closed before all bytes arrived'));
    const receive = chunk => {
      parts.push(chunk);
      remaining -= chunk.length;
      if (remaining <= 0) finish();
    };
    stream.on('data', receive);
    stream.once('error', finish);
    stream.once('close', closed);
  });
  stream.write(payload);
  assert.ok(payload.equals(await result));
}

async function observedRoute(user, route, size) {
  for (let i = 0; i < 15; i++) {
    const status = await request('/servers/mine/connections', { token: user.token });
    if (status.data.connections?.some(row => row.route === route && row.bytes_up >= size && row.bytes_down >= size))
      return;
    await delay(350);
  }
  throw new Error('The production monitor did not observe ' + route + ' traffic');
}

let host, game, peer, bridge, client;
let phase = 'authorization';
try {
  const owner = await account('Host');
  const guest = await account('Guest');
  assert.equal((await request('/me')).status, 401);
  phase = 'host publication';
  game = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    socket.pipe(socket);
  });
  game.listen(0, '127.0.0.1');
  await once(game, 'listening');
  const picker = net.createServer();
  picker.listen(0, '127.0.0.1');
  await once(picker, 'listening');
  const proxyPort = picker.address().port;
  await new Promise(resolve => picker.close(resolve));
  host = await startHost({ apiUrl, token: owner.token, name: 'Live network verification',
    visibility: 'public', matchmaking, proxyPort, gamePort: game.address().port,
    reportIntervalMs: 200, openPort: async () => { throw new Error('No router mapping in verification'); } });
  assert.ok(host.room && host.p2p);
  phase = 'matchmaking';
  let listing;
  for (let i = 0; i < 15; ++i) {
    const servers = await request('/servers', { token: guest.token });
    assert.equal(servers.status, 200);
    listing = servers.data.servers.find(row => row.owner_id === owner.id);
    if (listing?.relay && listing.p2p?.route_commit === 1) break;
    // The directory exposes a relay only after its control socket connects.
    await delay(300);
  }
  assert.ok(listing);
  assert.deepEqual(listing.matchmaking, matchmaking);
  phase = 'relay publication';
  assert.equal(Boolean(listing.relay?.tls), true);
  phase = 'P2P capability';
  assert.equal(listing.p2p?.route_commit, 1);
  phase = 'P2P';
  const bytes = 64 * 1024;
  peer = await connectP2P({ apiUrl, token: guest.token, ownerId: owner.id,
    capability: listing.p2p, defer: true, timeoutMs: 16000 });
  await peer.activate(AbortSignal.timeout(2500));
  await echo(peer.stream, bytes);
  await observedRoute(owner, 'direct_p2p', bytes);
  peer.close();
  peer = null;
  phase = 'relay fallback';
  let attemptedIce = false;
  bridge = await startJoin({ apiUrl, token: guest.token, owner: owner.username, localPort: 0, forceIce: false,
    p2pConnect: async () => { attemptedIce = true; throw new Error('Simulated direct route failure'); } });
  client = net.connect(bridge.address().port, '127.0.0.1');
  client.on('error', () => {});
  await once(client, 'connect');
  await echo(client, bytes);
  assert.ok(attemptedIce);
  await observedRoute(owner, 'relay', bytes);
  console.log(JSON.stringify({ real_https_authentication: 200, matchmaking: true, p2p_bytes_in_each_direction: bytes,
    tls_relay_bytes_in_each_direction: bytes, monitoring: true }));
} catch (error) {
  console.error('Production verification failed at ' + phase + ' (' + (error.code || error.name) + ')');
  process.exitCode = 1;
} finally {
  client?.destroy();
  bridge?.stop();
  peer?.close();
  if (host) await host.stop().catch(() => { process.exitCode = 1; });
  for (const socket of sockets) socket.destroy();
  if (game) await new Promise(resolve => game.close(resolve));
  for (const user of users) if (user.token) await request('/sessions/current', { method: 'DELETE', token: user.token }).catch(() => {});
  if (users.length) {
    const db = new DatabaseSync(process.env.LIVE_DB, { timeout: 5000 });
    try {
      db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
      const cleanup = db.prepare('DELETE FROM users WHERE id = ? AND username = ?');
      for (const { id, username } of users) assert.equal(cleanup.run(id, username).changes, 1);
      db.exec('COMMIT');
      console.log('Temporary verification accounts removed.');
    } finally { db.close(); }
  }
}
