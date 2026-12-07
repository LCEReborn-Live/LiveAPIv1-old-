import net from 'node:net';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { connectP2P, apiRequest, bridgeDuplex, networkDebug, networkFailureCode } from './p2p-agent.js';
import { setTimeout as sleep } from 'node:timers/promises';

function connect(endpoint, timeoutMs = 3000, ca, signal) {
  return new Promise((resolveSocket, reject) => {
    const socket = endpoint.tls ? tls.connect({ host: endpoint.address, port: endpoint.port, allowHalfOpen: true, ...(ca ? { ca } : {}),
      ...(net.isIP(endpoint.address) ? {} : { servername: endpoint.address }) }) : net.connect({ host: endpoint.address, port: endpoint.port, allowHalfOpen: true });
    const timer = setTimeout(() => socket.destroy(new Error('Connection timed out')), timeoutMs);
    const abort = () => socket.destroy(new Error('Connection cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    socket.on('error', () => {});
    if (signal?.aborted) abort();
    socket.once(endpoint.tls ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket.removeListener('error', reject);
      resolveSocket(socket);
    });
    socket.once('error', error => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(error); });
  });
}

function waitForReady(socket, signal, timeoutMs = 4000) {
  return new Promise((resolveReady, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => finish(new Error('Direct host did not confirm readiness')), timeoutMs);
    const aborted = () => finish(new Error('Connection cancelled'));
    const closed = () => finish(new Error('Direct host rejected connection'));
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', data);
      socket.removeListener('error', finish);
      socket.removeListener('close', closed);
      signal?.removeEventListener('abort', aborted);
      socket.pause();
      if (error) reject(error); else resolveReady();
    };
    const data = chunk => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end > 1024 || (end < 0 && buffer.length > 1024)) return finish(new Error('Invalid direct handshake'));
      if (end < 0) return;
      try {
        if (JSON.parse(buffer.subarray(0, end).toString('utf8')).ready !== true) throw new Error('Direct host is not ready');
        socket.pause();
        finish();
        if (buffer.length > end + 1) socket.unshift(buffer.subarray(end + 1));
      } catch (error) { finish(error); }
    };
    socket.on('data', data);
    socket.once('error', finish);
    socket.once('close', closed);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted(); else socket.resume();
  });
}

function connectionPurpose(client, signal) {
  return new Promise(resolvePurpose => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.removeListener('readable', readable);
      signal.removeEventListener('abort', aborted);
      resolvePurpose(value);
    };
    const aborted = () => finish('unknown');
    const readable = () => {
      if (settled) return;
      // Peek the available chunk as a whole so a one-byte classification does
      // not manufacture a tiny extra TCP write ahead of every game frame.
      const first = client.read();
      if (!first) return;
      finish(first[0] === 0xfa ? 'probe' : first[0] === 0xfe ? 'game' : 'unknown');
      client.unshift(first);
    };
    const timer = setTimeout(() => finish('unknown'), 500);
    client.on('readable', readable);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted(); else readable();
  });
}

// An injected/native connector may finish after its route has timed out. Do not
// let a late result reopen a retired route or keep an unused peer alive.
function withinSignal(promise, signal, discard = () => {}) {
  return new Promise((resolveValue, reject) => {
    let settled = false;
    const aborted = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason || new Error('Connection cancelled'));
    };
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve(promise).then(value => {
      signal.removeEventListener('abort', aborted);
      if (settled) { try { discard(value); } catch {} return; }
      settled = true;
      resolveValue(value);
    }, error => {
      signal.removeEventListener('abort', aborted);
      if (settled) return;
      settled = true;
      reject(error);
    });
    if (signal.aborted) aborted();
  });
}

export async function startJoin({ apiUrl, token, owner, localPort = 25571, ca, p2pConnect = connectP2P,
  p2pTimeoutMs = 16000, attemptTimeoutMs = 25000, relayReserveMs = 5000, drainTimeoutMs = 30000 }) {
  if (!/^https?:\/\//.test(apiUrl)) throw new Error('LIVE_API_URL must be an HTTP(S) URL');
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('LIVE_TOKEN must be a session token');
  if (typeof owner !== 'string' || !owner) throw new Error('LIVE_JOIN_OWNER is required');
  if (!Number.isInteger(localPort) || localPort < 0 || localPort > 65535) throw new Error('Invalid local port');
  if (![p2pTimeoutMs, attemptTimeoutMs, relayReserveMs, drainTimeoutMs].every(value => Number.isSafeInteger(value) && value > 0)
      || attemptTimeoutMs > 29000 || relayReserveMs >= attemptTimeoutMs) throw new Error('Invalid join time budget');
  const request = apiRequest(apiUrl, token);
  async function candidates(signal) {
    const listing = (await request('GET', '/servers', undefined, signal)).servers.find(server => server.owner.toLowerCase() === owner.toLowerCase());
    if (!listing) throw new Error(`Server owned by ${owner} not found`);
    return { ownerId: listing.owner_id, p2p: listing.p2p, endpoints: [
      ...(listing.direct ? [{ endpoint: listing.direct, ticketed: Boolean(listing.direct_ticketed), route: 'direct' }] : []),
      ...(listing.relay ? [{ endpoint: listing.relay, ticketed: true, route: 'relay' }] : [])
    ] };
  }
  async function ticket(ownerId, signal, timeoutMs = 3000) {
    return (await request('POST', `/servers/${ownerId}/join-ticket`, undefined, signal, timeoutMs)).ticket;
  }
  const connections = new Set();
  let stopping = false;
  const server = net.createServer({ allowHalfOpen: true }, async client => {
    if (stopping) return client.destroy();
    client.pause();
    let upstream;
    let peer;
    let bridge;
    const controller = new AbortController();
    const signal = controller.signal;
    const deadline = Date.now() + attemptTimeoutMs;
    const timer = setTimeout(() => controller.abort(new Error('Join attempt timed out')), attemptTimeoutMs);
    const cancel = (error = new Error('Join bridge stopped')) => {
      controller.abort(error);
      clearTimeout(timer);
      connections.delete(cancel);
      if (bridge) bridge.close(error);
      else { client.destroy(); upstream?.destroy(); peer?.close(); }
    };
    connections.add(cancel);
    client.on('error', () => {});
    client.once('close', () => { if (!bridge) cancel(); });
    try {
      const [{ ownerId, endpoints, p2p }, purpose] = await Promise.all([candidates(signal), connectionPurpose(client, signal)]);
      let lastError;
      let fallbackReason = p2p?.version === 1 ? 'direct_unavailable' : 'p2p_not_advertised';
      // Native server-list probes are tiny and frequent. Avoid negotiating a
      // fresh ICE session every five seconds when a legacy query path exists.
      const useP2P = p2p?.version === 1 && (purpose !== 'probe' || endpoints.length === 0);
      if (purpose === 'probe') fallbackReason = 'status_probe';
      const direct = endpoints.find(item => item.route === 'direct');
      const relay = endpoints.find(item => item.route === 'relay');
      const started = Date.now();
      const racers = new AbortController();
      const readyRoutes = new Set();
      const dispose = result => { result.connection.destroy(); result.peer?.close(); };
      networkDebug('route_selection', { purpose, direct: direct ? 1 : 0, ice: useP2P ? 1 : 0, relay: relay ? 1 : 0 });
      async function attempt(candidate, raceSignal, staggerMs = 0) {
        const route = candidate.route;
        const routeStarted = Date.now();
        const remaining = deadline - Date.now() - (route !== 'relay' && relay ? relayReserveMs : 0);
        const budget = Math.min(remaining, route === 'direct_p2p' ? p2pTimeoutMs : remaining);
        if (budget <= 0) throw Object.assign(new Error('No route budget remains'), { code: route === 'direct_p2p' ? 'p2p_timeout' : 'route_timeout' });
        const routeController = new AbortController();
        const routeSignal = AbortSignal.any([signal, routeController.signal, ...(raceSignal ? [raceSignal] : [])]);
        const routeDeadline = Date.now() + budget;
        const routeTimer = setTimeout(() => routeController.abort(Object.assign(new Error('Connection route timed out'), {
          code: route === 'direct_p2p' ? 'p2p_timeout' : route + '_timeout'
        })), budget);
        const left = max => Math.max(1, Math.min(max, routeDeadline - Date.now()));
        let connection, routePeer;
        try {
          if (staggerMs) await sleep(staggerMs, undefined, { signal: routeSignal });
          routeSignal.throwIfAborted();
          networkDebug('route_started', { route, timeout_ms: left(budget) });
          if (route === 'direct_p2p') {
            routePeer = await withinSignal(p2pConnect({ apiUrl, token, ownerId, capability: p2p,
              signal: routeSignal, timeoutMs: left(budget) }), routeSignal, value => value?.close());
            connection = routePeer.stream;
          } else {
            const ticketBudget = route === 'relay' ? Math.min(2000, Math.max(1, Math.floor(budget * 0.4))) : 3000;
            const joinTicket = candidate.ticketed ? await ticket(ownerId, routeSignal, left(ticketBudget)) : null;
            connection = await connect(candidate.endpoint, left(3000), ca, routeSignal);
            connection.pause();
            const ready = route === 'direct' && joinTicket && p2p?.version === 1;
            if (joinTicket) connection.write(JSON.stringify({ ticket: joinTicket, purpose,
              ...(ready ? { ready: 1 } : {}), ...(route === 'relay' ? { fallback_reason: fallbackReason } : {}) }) + '\n');
            if (ready) await waitForReady(connection, routeSignal, left(4000));
          }
          if (routeSignal.aborted || client.destroyed) throw routeSignal.reason || new Error('Connection cancelled');
          if (connection.destroyed) throw connection.errored || new Error('Connection closed before attachment');
          const result = { connection, peer: routePeer, route };
          readyRoutes.add(result);
          networkDebug('route_ready', { route, elapsed_ms: Date.now() - routeStarted });
          return result;
        } catch (error) {
          const failure = routeController.signal.aborted ? routeController.signal.reason : error;
          routeController.abort(failure);
          connection?.destroy();
          routePeer?.close();
          if (!raceSignal?.aborted && !signal.aborted) {
            lastError = failure;
            const reason = route === 'direct_p2p' ? networkFailureCode(failure) : route === 'direct' ? 'direct_tcp_failed' : 'relay_failed';
            if (route !== 'relay' && purpose !== 'probe' && (route === 'direct_p2p' || fallbackReason === 'direct_unavailable')) fallbackReason = reason;
            networkDebug('route_failed', { route, reason, elapsed_ms: Date.now() - routeStarted });
          }
          throw failure;
        } finally { clearTimeout(routeTimer); }
      }
      let winner;
      const attempts = [];
      if (direct) attempts.push(attempt(direct, racers.signal));
      // Give an already reachable TCP host a small head start. ICE then runs
      // concurrently, rather than consuming whatever time TCP leaves behind.
      if (useP2P) attempts.push(attempt({ route: 'direct_p2p' }, racers.signal, direct ? 350 : 0));
      try {
        if (attempts.length) winner = await Promise.any(attempts);
      } catch (error) { lastError ||= error; }
      finally {
        // Late native peers are closed by withinSignal; already-resolved losing
        // streams are also closed, before a single game byte is forwarded.
        racers.abort();
        for (const result of readyRoutes) if (result !== winner) dispose(result);
        readyRoutes.clear();
      }
      if (!winner && relay && !signal.aborted && !client.destroyed) {
        try { winner = await attempt(relay); } catch (error) { lastError = error; }
      }
      if (winner) {
        if (signal.aborted || client.destroyed || winner.connection.destroyed) {
          dispose(winner);
          throw signal.reason || new Error('Connection cancelled');
        }
        upstream = winner.connection;
        peer = winner.peer;
        networkDebug('route_selected', { route: winner.route, elapsed_ms: Date.now() - started });
        console.log(`Connected to ${owner} via ${winner.route} route`);
      }
      if (!upstream) throw lastError || new Error('No connection candidates');
      clearTimeout(timer);
      bridge = bridgeDuplex(client, upstream, { drainTimeoutMs, onClose: () => {
        connections.delete(cancel);
        peer?.close();
      } });
    } catch (error) {
      console.error('Join failed:', error.message);
      cancel(error);
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(localPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolveListen();
    });
  });
  // Directory refreshes close the listener without interrupting established
  // games. Explicit logout/disposal can stop both pending and live bridges.
  server.stop = function (...args) {
    stopping = true;
    for (const cancel of [...connections]) cancel();
    return this.close(...args);
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startJoin({ apiUrl: process.env.LIVE_API_URL || 'http://127.0.0.1:8080', token: process.env.LIVE_TOKEN || '',
    owner: process.env.LIVE_JOIN_OWNER || '', localPort: Number(process.env.LIVE_JOIN_PORT || 25571) })
    .then(server => console.log(`Join bridge listening on 127.0.0.1:${server.address().port}`))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
