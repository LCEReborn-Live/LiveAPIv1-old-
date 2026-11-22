import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { runAgent } from '../src/relay-agent.js';
import { DatabaseSync } from 'node:sqlite';
import { startHost } from '../src/host-agent.js';
import { startJoin } from '../src/join-agent.js';

test('relay passes unmodified TCP bytes between a joining player and a local game', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcereborn-relay-'));
  const game = net.createServer(socket => socket.on('data', chunk => socket.write(chunk)));
  await new Promise(resolve => game.listen(0, '127.0.0.1', resolve));
  const api = createApp(join(directory, 'test.db'), {
    relay: { bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0 }
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${api.address().port}`;
  let agent;
  let player;
  let joinBridge;
  let joinPlayer;
  try {
    await fetch(base + '/v1/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'Host', password: 'safe password' }) });
    const login = await fetch(base + '/v1/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'Host', password: 'safe password' }) });
    const token = (await login.json()).token;
    const created = await fetch(base + '/v1/relay/rooms', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Hosted World' }) });
    assert.equal(created.status, 201);
    const room = await created.json();
    agent = await runAgent({ room: room.id, secret: room.secret, relayHost: room.address, controlPort: room.control_port, localPort: game.address().port });
    const catalog = await fetch(base + '/v1/servers', { headers: { authorization: `Bearer ${token}` } });
    const listing = (await catalog.json()).servers[0];
    assert.equal(listing.direct, null);
    assert.deepEqual(listing.relay, { address: room.address, port: room.port });
    const database = new DatabaseSync(join(directory, 'test.db'));
    database.exec('UPDATE listings SET updated_at = 0');
    database.close();
    const stale = await fetch(base + '/v1/servers', { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await stale.json()).servers.length, 1);
    player = net.connect({ host: room.address, port: room.port });
    await once(player, 'connect');
    const joinResponse = await fetch(base + `/v1/servers/${listing.owner_id}/join-ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    assert.equal(joinResponse.status, 201);
    player.write(JSON.stringify({ ticket: (await joinResponse.json()).ticket }) + '\n');
    player.write(Buffer.from([0, 1, 2, 255, 10]));
    const [reply] = await once(player, 'data');
    assert.deepEqual(reply, Buffer.from([0, 1, 2, 255, 10]));
    const direct = await fetch(base + '/v1/servers/mine', { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Hosted World', address: '127.0.0.1', port: 9 }) });
    assert.equal(direct.status, 200);
    const withFallback = await fetch(base + '/v1/servers', { headers: { authorization: `Bearer ${token}` } });
    const candidates = (await withFallback.json()).servers[0];
    assert.deepEqual(candidates.direct, { address: '127.0.0.1', port: 9 });
    assert.deepEqual(candidates.relay, { address: room.address, port: room.port });
    joinBridge = await startJoin({ apiUrl: base, token, owner: 'Host', localPort: 0 });
    joinPlayer = net.connect({ host: '127.0.0.1', port: joinBridge.address().port });
    await once(joinPlayer, 'connect');
    joinPlayer.write(Buffer.from([42, 0, 255]));
    const [fallbackReply] = await once(joinPlayer, 'data');
    assert.deepEqual(fallbackReply, Buffer.from([42, 0, 255]));
    const removed = await fetch(base + `/v1/wiiu/relay/rooms/${room.id}/remove`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    assert.equal(removed.status, 200);
    const afterRemoval = await fetch(base + '/v1/servers', { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await afterRemoval.json()).servers[0].relay, null);
  } finally {
    if (player) player.destroy();
    if (joinPlayer) joinPlayer.destroy();
    if (joinBridge) await new Promise(resolve => joinBridge.close(resolve));
    if (agent) agent.destroy();
    await new Promise(resolve => api.close(resolve));
    await new Promise(resolve => game.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('host agent publishes direct access and keeps relay as fallback', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcereborn-host-'));
  const portPicker = net.createServer();
  await new Promise(done => portPicker.listen(0, '127.0.0.1', done));
  const proxyPort = portPicker.address().port;
  await new Promise(done => portPicker.close(done));
  const api = createApp(join(directory, 'test.db'), {
    relay: { bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0 }
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${api.address().port}`;
  let host;
  try {
    await fetch(base + '/v1/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'AutoHost', password: 'safe password' }) });
    const login = await fetch(base + '/v1/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'AutoHost', password: 'safe password' }) });
    const token = (await login.json()).token;
    let removed = false;
    host = await startHost({ apiUrl: base, token, name: 'Auto World', gamePort: 25570, proxyPort,
      openPort: async () => ({ address: '8.8.8.8', port: 25572, leaseSeconds: 0, renew: async () => {}, remove: async () => { removed = true; } }) });
    let listing;
    for (let attempt = 0; attempt < 30; attempt++) {
      const response = await fetch(base + '/v1/servers', { headers: { authorization: `Bearer ${token}` } });
      listing = (await response.json()).servers[0];
      if (listing?.relay) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(listing.direct, { address: '8.8.8.8', port: 25572 });
    assert.equal(listing.direct_ticketed, 1);
    assert.ok(listing.relay);
    await host.stop();
    host = null;
    assert.equal(removed, true);
    const response = await fetch(base + '/v1/servers', { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await response.json()).servers.length, 0);
  } finally {
    if (host) await host.stop();
    await new Promise(resolve => api.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('direct host proxy admits a ticketed join and forwards game bytes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcereborn-direct-'));
  const game = net.createServer(socket => socket.on('data', data => socket.write(data)));
  await new Promise(done => game.listen(0, '127.0.0.1', done));
  const portPicker = net.createServer();
  await new Promise(done => portPicker.listen(0, '127.0.0.1', done));
  const proxyPort = portPicker.address().port;
  await new Promise(done => portPicker.close(done));
  const api = createApp(join(directory, 'test.db'), {
    relay: { bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0 }
  });
  await new Promise(done => api.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${api.address().port}`;
  let host;
  let bridge;
  let player;
  try {
    await fetch(base + '/v1/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'DirectHost', password: 'safe password' }) });
    const login = await fetch(base + '/v1/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'DirectHost', password: 'safe password' }) });
    const token = (await login.json()).token;
    host = await startHost({ apiUrl: base, token, name: 'Direct World', gamePort: game.address().port, proxyPort,
      openPort: async () => ({ address: '127.0.0.1', port: proxyPort, leaseSeconds: 0, renew: async () => {}, remove: async () => {} }) });
    bridge = await startJoin({ apiUrl: base, token, owner: 'DirectHost', localPort: 0 });
    player = net.connect({ host: '127.0.0.1', port: bridge.address().port });
    await once(player, 'connect');
    player.write(Buffer.from([17, 0, 23]));
    const [received] = await once(player, 'data');
    assert.deepEqual(received, Buffer.from([17, 0, 23]));
  } finally {
    if (player) player.destroy();
    if (bridge) await new Promise(done => bridge.close(done));
    if (host) await host.stop();
    await new Promise(done => api.close(done));
    await new Promise(done => game.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('relay encrypts both tunnels and rejects untrusted certificates', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcereborn-tls-'));
  const cert = readFileSync(new URL('./fixtures/relay-test-cert.pem', import.meta.url));
  const key = readFileSync(new URL('./fixtures/relay-test-key.pem', import.meta.url));
  const game = net.createServer(socket => socket.on('data', data => socket.write(data)));
  await new Promise(done => game.listen(0, '127.0.0.1', done));
  const api = createApp(join(directory, 'test.db'), {
    relay: { bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0, tlsOptions: { cert, key } }
  });
  await new Promise(done => api.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${api.address().port}`;
  let agent;
  let bridge;
  let player;
  try {
    await fetch(base + '/v1/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'SecureHost', password: 'safe password' }) });
    const login = await fetch(base + '/v1/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'SecureHost', password: 'safe password' }) });
    const token = (await login.json()).token;
    const created = await fetch(base + '/v1/relay/rooms', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Secure World' }) });
    const room = await created.json();
    assert.equal(room.tls, true);
    const options = { room: room.id, secret: room.secret, relayHost: room.address, controlPort: room.control_port, secure: true, localPort: game.address().port };
    await assert.rejects(runAgent(options));
    agent = await runAgent({ ...options, ca: cert });
    bridge = await startJoin({ apiUrl: base, token, owner: 'SecureHost', localPort: 0, ca: cert });
    player = net.connect({ host: '127.0.0.1', port: bridge.address().port });
    await once(player, 'connect');
    player.write(Buffer.from([3, 1, 4, 1, 5]));
    const [reply] = await once(player, 'data');
    assert.deepEqual(reply, Buffer.from([3, 1, 4, 1, 5]));
  } finally {
    if (player) player.destroy();
    if (bridge) await new Promise(done => bridge.close(done));
    if (agent) agent.destroy();
    await new Promise(done => api.close(done));
    await new Promise(done => game.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});
