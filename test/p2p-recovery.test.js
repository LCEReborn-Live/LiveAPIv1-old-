import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { startHost } from '../src/host-agent.js';
import { startP2PHost } from '../src/p2p-agent.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));

async function eventually(check, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (check()) return; await delay(10); }
  throw new Error('Host recovery did not complete');
}

async function hostFixture(t, p2pFactory, p2pRetryMs = 30, p2pOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'live-p2p-recovery-'));
  const api = createApp(join(directory, 'api.db'), { p2p: { iceServers: [], ...p2pOptions } });
  await listen(api);
  let host;
  t.after(async () => {
    try { await host?.stop(); }
    finally { await close(api); rmSync(directory, { recursive: true, force: true }); }
  });
  const apiUrl = `http://127.0.0.1:${api.address().port}`;
  const body = JSON.stringify({ username: 'RecoveryHost', password: 'host recovery test password' });
  const options = { method: 'POST', headers: { 'content-type': 'application/json' }, body };
  const created = await fetch(apiUrl + '/v1/accounts', options);
  assert.equal(created.status, 201);
  await created.arrayBuffer();
  const login = await fetch(apiUrl + '/v1/sessions', options);
  assert.equal(login.status, 201);
  const { token } = await login.json();
  const picker = net.createServer(); await listen(picker);
  const proxyPort = picker.address().port; await close(picker);
  host = await startHost({ apiUrl, token, name: 'Recovery world', visibility: 'public',
    proxyPort, gamePort: proxyPort === 25570 ? 25571 : 25570, p2pFactory, p2pRetryMs,
    openPort: async () => { throw new Error('No UPnP mapping in recovery test'); } });
  return { host, proxyPort, api };
}

test('host retries a transient startup P2P failure and becomes available without restarting', { timeout: 6000 }, async t => {
  let calls = 0, stopCalls = 0, finishRegistration;
  const registration = new Promise(resolve => { finishRegistration = resolve; });
  t.after(() => finishRegistration({ stop: async () => { ++stopCalls; } }));
  const { host } = await hostFixture(t, async () => {
    if (++calls === 1) throw Object.assign(new Error('Temporary signaling outage'), { status: 503 });
    return registration;
  });
  await eventually(() => calls === 2);
  assert.equal(host.p2p, false);
  finishRegistration({ stop: async () => { ++stopCalls; } });
  await eventually(() => host.p2p);
  assert.equal(calls, 2);
  await host.stop();
  assert.equal(stopCalls, 1);
});

test('stopping a host cancels a scheduled P2P retry', { timeout: 6000 }, async t => {
  let calls = 0;
  const { host } = await hostFixture(t, async () => {
    ++calls; throw new Error('Temporary signaling outage');
  }, 150);
  assert.equal(calls, 1);
  await host.stop();
  await delay(220);
  assert.equal(calls, 1);
  assert.equal(host.p2p, false);
});

test('stopping during a delayed P2P registration cleans the late registration', { timeout: 6000 }, async t => {
  let calls = 0, stopCalls = 0, finishRegistration;
  const registration = new Promise(resolve => { finishRegistration = resolve; });
  t.after(() => finishRegistration({ stop: async () => { ++stopCalls; } }));
  const { host } = await hostFixture(t, async () => {
    if (++calls === 1) throw new Error('Temporary signaling outage');
    return registration;
  });
  await eventually(() => calls === 2);
  const stopping = host.stop();
  finishRegistration({ stop: async () => { ++stopCalls; } });
  await stopping;
  assert.equal(stopCalls, 1);
  assert.equal(host.p2p, false);
  await delay(70);
  assert.equal(calls, 2);
});

test('a malformed unauthenticated TCP reset does not terminate the host', { timeout: 6000 }, async t => {
  const { proxyPort } = await hostFixture(t, async () => null);
  const client = net.connect({ host: '127.0.0.1', port: proxyPort });
  client.on('error', () => {});
  t.after(() => client.destroy());
  await once(client, 'connect');
  client.write('{');
  await delay(10);
  client.resetAndDestroy();
  await delay(30);

  const next = net.connect({ host: '127.0.0.1', port: proxyPort });
  next.on('error', () => {});
  t.after(() => next.destroy());
  await once(next, 'connect');
  const closed = new Promise(resolve => next.once('close', resolve));
  next.write('invalid json\n');
  await closed;
});

test('P2P host recovers an expired lease after a heartbeat outage and exposes the new generation', { timeout: 10000 }, async t => {
  let outage = false, controller;
  const { api } = await hostFixture(t, async options => {
    controller = await startP2PHost({ ...options,
      peerFactory: async () => { throw new Error('No guests should connect in this recovery test'); },
      fetchImpl: (url, init) => {
        if (outage && init.method === 'PUT' && new URL(url).pathname === '/v1/p2p/host')
          return Promise.reject(new TypeError('Temporary heartbeat network outage'));
        return fetch(url, init);
      } });
    return controller;
  }, 30, { hostLeaseMs: 2400 });
  const previous = controller.hostId;
  assert.equal(api.p2p.hosts.size, 1);
  outage = true;
  await eventually(() => api.p2p.hosts.size === 0, 4000);
  outage = false;
  await eventually(() => controller.hostId !== previous, 3000);
  assert.equal(api.p2p.hosts.size, 1);
  assert.equal([...api.p2p.hosts.values()][0].hostId, controller.hostId);
});

test('a delayed offer response from an old host generation cannot replace the new cursor', { timeout: 6000 }, async t => {
  const first = 'a'.repeat(32), second = 'b'.repeat(32);
  const polls = [];
  let registrations = 0, releaseOld;
  const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const controller = await startP2PHost({ apiUrl: 'http://signaling.invalid', token: 'a'.repeat(64),
    name: 'Generation test', visibility: 'public', matchmaking: {}, gamePort: 25570,
    peerFactory: async () => { throw new Error('There are no guest offers in this test'); },
    fetchImpl: async (url, init) => {
      const path = new URL(url);
      if (init.method === 'PUT') {
        const body = JSON.parse(init.body);
        if (!body.host_id) {
          ++registrations;
          return response({ host_id: registrations === 1 ? first : second, lease_ms: 3000, ice_servers: [] });
        }
        if (body.host_id === first) return response({ error: 'Host lease expired' }, 404);
        return response({ host_id: second, lease_ms: 3000, ice_servers: [] });
      }
      if (init.method === 'DELETE') return response({ ok: true });
      assert.equal(path.pathname, '/v1/p2p/host/offers');
      const query = { hostId: path.searchParams.get('host_id'), after: Number(path.searchParams.get('after')) };
      polls.push(query);
      if (query.hostId === first) {
        // Deliberately ignore cancellation: a response already in flight can
        // still arrive after the lease has been replaced.
        return new Promise(resolve => { releaseOld = () => resolve(response({ offers: [], cursor: 100 })); });
      }
      return new Promise((resolve, reject) => {
        const abort = () => reject(init.signal.reason || new Error('Poll cancelled'));
        if (init.signal.aborted) abort(); else init.signal.addEventListener('abort', abort, { once: true });
      });
    } });
  t.after(async () => { releaseOld?.(); await controller.stop(); });
  await eventually(() => registrations === 2 && controller.hostId === second, 3000);
  assert.equal(typeof releaseOld, 'function');
  releaseOld();
  await eventually(() => polls.some(poll => poll.hostId === second));
  assert.deepEqual(polls.filter(poll => poll.hostId === second).map(poll => poll.after), [0]);
});
