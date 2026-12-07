import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import net from 'node:net';
import { openTcpPort } from './nat.js';
import { runAgent } from './relay-agent.js';
import { startP2PHost } from './p2p-agent.js';
import { createConnectionReporter } from './connection-report.js';

export async function startHost({ apiUrl, token, name, visibility = 'friends', matchmaking = {}, gamePort = 25570, proxyPort = 25572, openPort = openTcpPort, p2pFactory = startP2PHost, reportIntervalMs = 15000, p2pRetryMs = 20000 }) {
  if (!/^https?:\/\//.test(apiUrl)) throw new Error('LIVE_API_URL must be an HTTP(S) URL');
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('LIVE_TOKEN must be a session token');
  if (typeof name !== 'string' || !name.trim() || name.length > 64) throw new Error('Invalid server name');
  if (!['public', 'friends', 'friends_of_friends', 'invite_only'].includes(visibility)) throw new Error('Invalid visibility');
  if (!Number.isInteger(gamePort) || gamePort < 1 || gamePort > 65535) throw new Error('Invalid game port');
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535 || proxyPort === gamePort) throw new Error('Invalid proxy port');
  const endpoint = new URL(apiUrl);
  const request = async (method, path, body) => {
    const response = await fetch(new URL(`/v1${path}`, endpoint), {
      method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${data.error || response.status}`);
    return data;
  };
  const proxySockets = new Set();
  const reporter = createConnectionReporter({ apiUrl, token, intervalMs: reportIntervalMs });
  const proxy = net.createServer(client => {
    // A reset can arrive before authentication or the paired game socket exists.
    client.on('error', () => {});
    if (proxySockets.size >= 32) return client.destroy();
    proxySockets.add(client);
    client.once('close', () => proxySockets.delete(client));
    let header = Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), 8000);
    function onData(chunk) {
      header = Buffer.concat([header, chunk]);
      const newline = header.indexOf(10);
      if ((newline < 0 && header.length > 1024) || newline > 1024) return client.destroy();
      if (newline < 0) return;
      clearTimeout(timer);
      client.removeListener('data', onData);
      client.pause();
      let hello;
      try { hello = JSON.parse(header.subarray(0, newline).toString('utf8')); }
      catch { return client.destroy(); }
      if (header.length > newline + 1) client.unshift(header.subarray(newline + 1));
      void (async () => {
        try {
          const identity = await request('POST', '/join-tickets/consume', { ticket: hello.ticket });
          if (client.destroyed) return;
          if (hello.ready === 1 && hello.route_commit === 1) {
            client.write('{"ready":true,"route_commit":1}\n');
            await new Promise((resolve, reject) => {
              const finish = (error) => {
                clearTimeout(wait);
                client.removeListener('readable', read);
                client.removeListener('close', closed);
                if (error) reject(error); else resolve();
              };
              const read = () => {
                const marker = client.read(1);
                if (marker) finish(marker[0] === 1 ? null : new Error('Invalid direct route commit'));
              };
              const closed = () => finish(new Error('Direct peer closed'));
              const wait = setTimeout(closed, 8000);
              client.once('close', closed);
              client.on('readable', read);
              read();
            });
          }
          if (client.destroyed) return;
          const game = net.connect({ host: '127.0.0.1', port: gamePort });
          const cancel = () => game.destroy(new Error('Direct peer closed'));
          client.once('close', cancel);
          game.pause();
          const timeout = setTimeout(() => game.destroy(new Error('Local game connection timed out')), 2000);
          await new Promise((done, reject) => {
            game.once('connect', done);
            game.once('error', reject);
          }).finally(() => {
            clearTimeout(timeout);
            client.removeListener('close', cancel);
          });
          if (client.destroyed) { game.destroy(); return; }
          proxySockets.add(game);
          game.once('close', () => proxySockets.delete(game));
          reporter.track({ guestId: identity.guest_id ?? null, route: 'direct_tcp', guest: client, game, purpose: hello.purpose });
          if (hello.ready === 1) client.write('{"ready":true}\n');
          client.pipe(game);
          game.pipe(client);
          game.resume();
          client.resume();
          client.on('error', () => game.destroy());
          game.on('error', () => client.destroy());
          client.once('close', () => game.destroy());
          game.once('close', () => client.destroy());
        } catch { client.destroy(); }
      })();
    }
    client.on('data', onData);
    client.once('close', () => clearTimeout(timer));
  });
  await new Promise((done, reject) => {
    proxy.once('error', reject);
    proxy.listen(proxyPort, '0.0.0.0', () => { proxy.removeListener('error', reject); done(); });
  });
  let room = null;
  try { room = await request('POST', '/relay/rooms', { name, visibility, matchmaking }); }
  catch (error) { console.log(`Relay room currently unavailable: ${error.message}`); }
  let stopped = false;
  let control = null;
  let mapping = null;
  let mappingBusy = false;
  const timers = [];
  let p2p = null;
  let p2pDisabled = false;
  let p2pTask = null;
  let p2pDiagnostic = '';
  function tryP2P() {
    if (stopped || p2p || p2pDisabled) return Promise.resolve();
    if (p2pTask) return p2pTask;
    p2pTask = (async () => {
      try {
        const candidate = await p2pFactory({ apiUrl, token, name, visibility, matchmaking, gamePort, reporter });
        if (stopped) { await candidate?.stop(); return; }
        if (candidate) {
          p2p = candidate;
          if (p2pDiagnostic) console.warn('Live P2P is now advertised');
        } else p2pDisabled = true; // Explicit opt-out or old API.
      } catch (error) {
        if ([400, 401, 403, 409, 422].includes(error.status)) p2pDisabled = true;
        const detail = error.code === 'p2p_addon_unavailable' ? error.message
          : error.status ? `HTTP ${error.status}` : 'signaling request failed';
        const diagnostic = `Direct P2P unavailable: ${detail}${p2pDisabled ? '' : '; will retry'}`;
        if (!stopped && p2pDiagnostic !== diagnostic) {
          p2pDiagnostic = diagnostic;
          console.warn(diagnostic);
        }
      }
    })().finally(() => { p2pTask = null; });
    return p2pTask;
  }
  await tryP2P();
  timers.push(setInterval(() => void tryP2P(), p2pRetryMs));

  async function connectLoop() {
    while (!stopped) {
      try {
        if (!room) {
          room = await request('POST', '/relay/rooms', { name, visibility, matchmaking });
          await publishDirect();
        }
        control = await runAgent({ room: room.id, secret: room.secret, relayHost: room.address,
          controlPort: room.control_port, secure: Boolean(room.tls), localPort: gamePort, reporter });
        if (stopped) { control.destroy(); break; }
        if (!control.destroyed) await new Promise(resolve => control.once('close', resolve));
      } catch (error) { if (!stopped) console.error('Relay connection:', error.message); }
      control = null;
      if (!stopped) await new Promise(resolve => {
        const timer = setTimeout(resolve, room ? 2000 : 15000);
        timer.unref?.();
      });
    }
  }

  async function publishDirect() {
    if (mapping) await request('PUT', '/servers/mine', { name, address: mapping.address, port: mapping.port, visibility, ticketed: true, matchmaking });
  }

  async function tryMapping() {
    if (mapping || mappingBusy || stopped) return;
    mappingBusy = true;
    try {
      mapping = await openPort(proxyPort);
      if (stopped) { await mapping.remove().catch(() => {}); mapping = null; return; }
      await publishDirect();
      console.log(`Direct TCP available at ${mapping.address}:${mapping.port}`);
    } catch (error) {
      if (mapping) await mapping.remove().catch(() => {});
      mapping = null;
      console.log(`Direct TCP unavailable: ${error.message}; relay remains available`);
    } finally { mappingBusy = false; }
  }

  void connectLoop();
  await tryMapping();
  timers.push(setInterval(() => void tryMapping(), 5 * 60 * 1000));
  timers.push(setInterval(() => void publishDirect().catch(error => console.error('Directory update:', error.message)), 60 * 1000));
  timers.push(setInterval(() => {
    if (mapping && mapping.leaseSeconds) void mapping.renew().catch(async error => {
      console.error('Port mapping renewal:', error.message);
      mapping = null;
      if (room) await request('PUT', `/relay/rooms/${room.id}/listing`, { name, visibility, matchmaking }).catch(() => {});
    });
  }, 30 * 60 * 1000));

  return {
    get room() { return room; },
    get p2p() { return Boolean(p2p); },
    get direct() { return mapping ? { address: mapping.address, port: mapping.port } : null; },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const timer of timers) clearInterval(timer);
      if (p2pTask) await p2pTask;
      if (p2p) await p2p.stop();
      if (control) control.destroy();
      for (const socket of proxySockets) socket.destroy();
      await new Promise(done => proxy.close(done));
      if (mapping) await mapping.remove().catch(() => {});
      if (room) await request('DELETE', `/relay/rooms/${room.id}`).catch(() => {});
      await request('DELETE', '/servers/mine').catch(() => {});
      await reporter.stop();
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const token = process.env.LIVE_TOKEN || '';
  const apiUrl = process.env.LIVE_API_URL || 'http://127.0.0.1:8080';
  const name = process.env.LIVE_SERVER_NAME || 'LCEReborn World';
  const visibility = process.env.LIVE_VISIBILITY || 'friends';
  const gamePort = Number(process.env.LIVE_GAME_PORT || 25570);
  const proxyPort = Number(process.env.LIVE_HOST_PROXY_PORT || 25572);
  startHost({ apiUrl, token, name, visibility, gamePort, proxyPort }).then(host => {
    const stop = () => void host.stop().finally(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.log('Host agent running. Press Ctrl+C to stop.');
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
