import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { startHost } from '../src/host-agent.js';
import { startJoin } from '../src/join-agent.js';
import { startP2PHost, connectP2P } from '../src/p2p-agent.js';
import { createRtcPeer } from '../src/rtc-stream.js';

// The server itself has no native dependency. Install the optional client
// addon to run these end-to-end tests: npm install --no-save node-datachannel@0.33.7
let native;
try { const imported = await import('node-datachannel'); native = imported.default ?? imported; } catch {}
const loopbackRtc = { PeerConnection: class {
  constructor(name, config) { return new native.PeerConnection(name, { ...config, bindAddress: '127.0.0.1' }); }
} };
const nativeFactory = options => createRtcPeer({ ...options, rtc: loopbackRtc });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));

async function listenHttp(server) {
  // On Windows port zero can select a port blocked by fetch.
  for (let attempt = 0; attempt < 10; ++attempt) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(randomInt(49152, 65536), '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      return;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('No loopback HTTP port available for the fixture');
}

async function eventually(check, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await check(); if (result) return result; await delay(25); }
  throw new Error('Condition did not become true');
}

async function fixture({ relay = true, direct = false, peerFactory = nativeFactory, legacy = false,
  onGame = socket => socket.pipe(socket), gameOptions = {}, joinOptions = {} } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'live-p2p-e2e-'));
  const sockets = new Set();
  const game = net.createServer(gameOptions, socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {}); onGame(socket);
  });
  await listen(game);
  const api = createApp(join(directory, 'api.db'), {
    networkAdminToken: 'monitoring-test-token-'.repeat(3), p2p: { iceServers: [] },
    ...(relay ? { relay: { bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0 } } : {})
  });
  await listenHttp(api);
  const apiUrl = `http://127.0.0.1:${api.address().port}`;
  async function account(username) {
    const body = JSON.stringify({ username, password: 'a safe test password' });
    await fetch(apiUrl + '/v1/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const response = await fetch(apiUrl + '/v1/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return (await response.json()).token;
  }
  const token = await account('P2PHost');
  const guestToken = await account('P2PGuest');
  const picker = net.createServer(); await listen(picker);
  const proxyPort = picker.address().port; await close(picker);
  const host = await startHost({ apiUrl, token, name: 'P2P test world', visibility: 'public', gamePort: game.address().port,
    proxyPort, reportIntervalMs: 100,
    openPort: direct ? async () => ({ address: '127.0.0.1', port: proxyPort, leaseSeconds: 0, remove: async () => {} })
      : async () => { throw new Error('No port mapping in test'); },
    p2pFactory: legacy ? async () => null : options => startP2PHost({ ...options, peerFactory, timeoutMs: 4000 }) });
  const get = async path => {
    const response = await fetch(apiUrl + '/v1' + path, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200); return response.json();
  };
  await eventually(async () => {
    const listing = (await get('/servers')).servers[0];
    return listing && (!relay || listing.relay) && (legacy || listing.p2p);
  });
  const bridge = await startJoin({ apiUrl, token: guestToken, owner: 'P2PHost', localPort: 0,
    p2pConnect: options => connectP2P({ ...options, peerFactory, timeoutMs: 3000 }), ...joinOptions });
  const player = net.connect({ host: '127.0.0.1', port: bridge.address().port });
  player.on('error', () => {}); await once(player, 'connect');
  return { api, apiUrl, guestToken, get, player, bridge, proxyPort, async cleanup() {
    player.destroy();
    await close(bridge);
    await host.stop();
    for (const socket of sockets) socket.destroy();
    await close(game);
    await close(api);
    rmSync(directory, { recursive: true, force: true });
  } };
}

function readToEnd(socket, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const timer = setTimeout(() => finish(new Error('Stream did not end after its final payload')), timeout);
    const data = chunk => chunks.push(chunk);
    const ended = () => finish();
    const closed = () => { if (!socket.readableEnded) finish(new Error('Stream closed before orderly EOF')); };
    const finish = error => {
      clearTimeout(timer);
      socket.removeListener('data', data);
      socket.removeListener('end', ended);
      socket.removeListener('error', finish);
      socket.removeListener('close', closed);
      if (error) reject(error); else resolve(Buffer.concat(chunks));
    };
    socket.on('data', data);
    socket.once('end', ended);
    socket.once('error', finish);
    socket.once('close', closed);
  });
}

async function echo(player, bytes = 512 * 1024, firstByte = 0xfe) {
  const payload = randomBytes(bytes); payload[0] = firstByte;
  const received = [];
  let count = 0;
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Game echo timed out')); }, 10000);
    const data = chunk => {
      received.push(chunk); count += chunk.length;
      if (count >= payload.length) { cleanup(); resolve(Buffer.concat(received)); }
    };
    const closed = () => { cleanup(); reject(new Error('Player connection closed before echo')); };
    const cleanup = () => { clearTimeout(timer); player.removeListener('data', data); player.removeListener('close', closed); };
    player.on('data', data); player.once('close', closed);
  });
  player.write(payload);
  assert.deepEqual(await result, payload);
}

test('real ICE/DTLS/SCTP transfers game bytes without using relay data and reports direct_p2p', { skip: !native, timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    await echo(f.player);
    const status = await eventually(async () => {
      const view = await f.get('/servers/mine/connections');
      return view.connections.find(item => item.route === 'direct_p2p' && item.bytes_up >= 512 * 1024 && item.bytes_down >= 512 * 1024);
    });
    assert.equal(status.source, 'host_report');
    assert.equal(status.purpose, 'game');
    assert.equal([...f.api.relay.rooms.values()].reduce((sum, room) => sum + room.bytesUp + room.bytesDown, 0), 0);
  } finally { await f.cleanup(); }
});

test('P2P succeeds with no relay configured and no UPnP mapping', { skip: !native, timeout: 20000 }, async () => {
  const f = await fixture({ relay: false });
  try { await echo(f.player, 128 * 1024); }
  finally { await f.cleanup(); }
});

test('failed P2P negotiation falls back to the existing TCP relay and reports the reason', { timeout: 20000 }, async () => {
  const f = await fixture({ peerFactory: async () => { throw new Error('Deliberately blocked ICE'); } });
  try {
    await echo(f.player, 128 * 1024);
    const status = await eventually(async () => (await f.get('/servers/mine/connections')).connections
      .find(item => item.route === 'relay' && item.bytes_up >= 128 * 1024));
    assert.equal(status.fallback_reason, 'p2p_failed');
    assert.equal(status.source, 'relay_observed');
  } finally { await f.cleanup(); }
});

test('reachable direct TCP is preferred over P2P and relay', { timeout: 20000 }, async () => {
  let attempts = 0;
  const f = await fixture({ direct: true, peerFactory: async () => { ++attempts; throw new Error('Must not negotiate ICE'); } });
  try {
    await echo(f.player, 64 * 1024);
    await eventually(async () => (await f.get('/servers/mine/connections')).connections.some(item => item.route === 'direct_tcp' && item.bytes_up > 0));
    assert.equal(attempts, 0);
  } finally { await f.cleanup(); }
});

test('server-list probes use a lightweight legacy path and are identified as probes', { timeout: 20000 }, async () => {
  let attempts = 0;
  const f = await fixture({ peerFactory: async () => { ++attempts; throw new Error('Probe must not negotiate ICE'); } });
  try {
    await echo(f.player, 8, 0xfa);
    const status = await eventually(async () => (await f.get('/servers/mine/connections')).connections.find(item => item.route === 'relay'));
    assert.equal(status.purpose, 'probe');
    assert.equal(attempts, 0);
  } finally { await f.cleanup(); }
});

test('legacy host without a P2P capability still works through relay', { timeout: 20000 }, async () => {
  const f = await fixture({ legacy: true });
  try { await echo(f.player, 32 * 1024); }
  finally { await f.cleanup(); }
});

test('P2P drains a 16 MiB final game response before EOF with a slow player', { skip: !native, timeout: 25000 }, async () => {
  const payload = randomBytes(16 * 1024 * 1024);
  const f = await fixture({ relay: false, onGame: socket => socket.once('data', () => socket.end(payload)) });
  let resume;
  try {
    const received = readToEnd(f.player);
    f.player.pause();
    resume = setTimeout(() => f.player.resume(), 1000);
    f.player.write(Buffer.from([0xfe]));
    assert.deepEqual(await received, payload);
    const status = await eventually(async () => (await f.get('/servers/mine/connections')).connections
      .find(item => item.route === 'direct_p2p' && item.state === 'closed'));
    assert.equal(status.bytes_down, payload.length);
  } finally { clearTimeout(resume); await f.cleanup(); }
});

test('P2P drains a 16 MiB final player upload before EOF with a slow game', { skip: !native, timeout: 25000 }, async () => {
  const payload = randomBytes(16 * 1024 * 1024); payload[0] = 0xfe;
  const acknowledgement = Buffer.from('all game bytes received');
  let resolveUpload, rejectUpload, resume;
  const upload = new Promise((resolve, reject) => { resolveUpload = resolve; rejectUpload = reject; });
  upload.catch(() => {});
  const f = await fixture({ relay: false, gameOptions: { allowHalfOpen: true }, onGame: socket => {
    const received = readToEnd(socket);
    socket.pause();
    resume = setTimeout(() => socket.resume(), 1000);
    received.then(bytes => { resolveUpload(bytes); socket.end(acknowledgement); }, rejectUpload);
  } });
  try {
    const response = readToEnd(f.player);
    f.player.end(payload);
    const [bytes, reply] = await Promise.all([upload, response]);
    assert.deepEqual(bytes, payload);
    assert.deepEqual(reply, acknowledgement);
    const status = await eventually(async () => (await f.get('/servers/mine/connections')).connections
      .find(item => item.route === 'direct_p2p' && item.state === 'closed'));
    assert.equal(status.bytes_up, payload.length);
  } finally { clearTimeout(resume); await f.cleanup(); }
});

test('a late P2P timeout preserves enough connection time for relay fallback', { timeout: 15000 }, async () => {
  let attempted = false, aborted = false, elapsed = 0;
  const f = await fixture({ peerFactory: async () => { throw new Error('Guest timeout test should not create a peer'); },
    joinOptions: { attemptTimeoutMs: 1500, relayReserveMs: 600, p2pTimeoutMs: 2000,
      p2pConnect: ({ signal }) => new Promise((resolve, reject) => {
        attempted = true;
        const started = Date.now();
        const cancel = () => {
          aborted = true; elapsed = Date.now() - started;
          reject(Object.assign(new Error('Deliberately blocked ICE until its deadline'), { code: 'p2p_timeout' }));
        };
        if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
      }) } });
  try {
    await echo(f.player, 32 * 1024);
    assert.equal(attempted, true);
    assert.equal(aborted, true);
    assert.ok(elapsed >= 300, `P2P should consume its route budget, waited only ${elapsed} ms`);
    const status = await eventually(async () => (await f.get('/servers/mine/connections')).connections
      .find(item => item.route === 'relay' && item.bytes_up >= 32 * 1024));
    assert.equal(status.fallback_reason, 'p2p_timeout');
  } finally { await f.cleanup(); }
});

test('retiring a P2P directory listener preserves the game while explicit stop closes it', { skip: !native, timeout: 15000 }, async () => {
  const f = await fixture({ relay: false });
  try {
    await echo(f.player, 32 * 1024);
    f.bridge.close();
    assert.equal(f.bridge.listening, false);
    await echo(f.player, 64 * 1024);
    const disconnected = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Explicit bridge stop did not close the player')), 2000);
      f.player.once('close', () => { clearTimeout(timer); resolve(); });
    });
    f.bridge.stop(() => {});
    await disconnected;
    assert.equal(f.player.destroyed, true);
  } finally { await f.cleanup(); }
});


test('prepared TCP and ICE routes open exactly one game socket when only ICE is committed',
  { skip: !native, timeout: 12000 }, async () => {
    let gameSockets = 0;
    const f = await fixture({ direct: true, onGame: socket => { ++gameSockets; socket.pipe(socket); } });
    let direct, peer;
    try {
      // Leave the fixture's game bridge idle and prepare both routes explicitly.
      f.player.destroy();
      const listing = (await f.get('/servers')).servers[0];
      assert.equal(listing.p2p.route_commit, 1);
      const response = await fetch(`${f.apiUrl}/v1/servers/${listing.owner_id}/join-ticket`,
        { method: 'POST', headers: { authorization: 'Bearer ' + f.guestToken } });
      assert.equal(response.status, 201);
      const { ticket } = await response.json();
      direct = net.connect(f.proxyPort, '127.0.0.1');
      await once(direct, 'connect');
      const ready = once(direct, 'data');
      direct.write(JSON.stringify({ ticket, ready: 1, route_commit: 1 }) + '\n');
      assert.equal(JSON.parse((await ready)[0]).route_commit, 1);
      peer = await connectP2P({ apiUrl: f.apiUrl, token: f.guestToken, ownerId: listing.owner_id,
        capability: listing.p2p, peerFactory: nativeFactory, timeoutMs: 4000, defer: true });
      assert.equal(gameSockets, 0);
      direct.destroy();
      await peer.activate(AbortSignal.timeout(2500));
      await echo(peer.stream, 8192);
      assert.equal(gameSockets, 1);
    } finally {
      direct?.destroy();
      peer?.close();
      await f.cleanup();
    }
  });
