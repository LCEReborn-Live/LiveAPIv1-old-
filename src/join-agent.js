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
    const established = endpoint.tls ? 'secureConnect' : 'connect';
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket.removeListener(established, connected);
      socket.removeListener('error', failed);
      socket.removeListener('close', closed);
    };
    const connected = () => { cleanup(); resolveSocket(socket); };
    const failed = error => { cleanup(); reject(error); };
    const closed = () => failed(new Error('Socket closed during connection'));
    socket.on('error', () => {});
    socket.once(established, connected);
    socket.once('error', failed);
    socket.once('close', closed);
    if (signal?.aborted) abort();
  });
}

function waitForReady(socket, signal, timeoutMs = 4000) {
  return new Promise((resolveReady, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => finish(new Error('Direct host did not confirm readiness')), timeoutMs);
    const aborted = () => finish(new Error('Connection cancelled'));
    const closed = () => finish(new Error('Direct host rejected connection'));
    const finish = (error, reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', data);
      socket.removeListener('error', finish);
      socket.removeListener('close', closed);
      signal?.removeEventListener('abort', aborted);
      socket.pause();
      if (error) reject(error); else resolveReady(reply);
    };
    const data = chunk => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end > 1024 || (end < 0 && buffer.length > 1024)) return finish(new Error('Invalid direct handshake'));
      if (end < 0) return;
      try {
        const reply = JSON.parse(buffer.subarray(0, end).toString('utf8'));
        if (reply.ready !== true) throw new Error('Direct host is not ready');
        socket.pause();
        if (buffer.length > end + 1) socket.unshift(buffer.subarray(end + 1));
        finish(null, reply);
      } catch (error) { finish(error); }
    };
    socket.on('data', data);
    socket.once('error', finish);
    socket.once('close', closed);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted(); else if (socket.destroyed) closed(); else socket.resume();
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
      client.removeListener('end', ended);
      signal.removeEventListener('abort', aborted);
      resolvePurpose(value);
    };
    const aborted = () => finish('unknown');
    const ended = () => finish('empty');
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
    client.once('end', ended);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted(); else if (client.readableEnded) ended(); else readable();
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
  p2pTimeoutMs = 16000, attemptTimeoutMs = 25000, relayReserveMs = 5000, drainTimeoutMs = 30000,
  forceIce = process.env.LIVE_P2P_FORCE_ICE === '1' }) {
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
      const classified = connectionPurpose(client, signal).then(purpose => {
        if (purpose === 'empty') cancel();
        return purpose;
      });
      const [{ ownerId, endpoints, p2p }, purpose] = await Promise.all([candidates(signal), classified]);
      if (signal.aborted || client.destroyed) return;
      let lastError;
      let fallbackReason = p2p?.version === 1 ? 'direct_unavailable' : 'p2p_not_advertised';
      // Native server-list probes are tiny and frequent. Avoid negotiating a
      // fresh ICE session every five seconds when a legacy query path exists.
      // The developer-only test applies to real joins, never to recurring status probes.
      // No TCP or relay fallback may disguise a failed forced ICE attempt.
      const iceOnly = forceIce && purpose !== 'probe';
      const useP2P = p2p?.version === 1 && (iceOnly || purpose !== 'probe' || endpoints.length === 0);
      if (iceOnly && !useP2P) {
        networkDebug('ice_test_failed', { reason: 'p2p_not_advertised' });
        throw Object.assign(new Error('Forced ICE test: host does not advertise P2P'), { code: 'p2p_not_advertised' });
      }
      if (purpose === 'probe') fallbackReason = 'status_probe';
      const direct = iceOnly ? undefined : endpoints.find(item => item.route === 'direct');
      const relay = iceOnly ? undefined : endpoints.find(item => item.route === 'relay');
      // Older peers open a game socket at READY. Keep those attempts sequential.
      const parallel = Boolean(direct?.ticketed && useP2P && p2p.route_commit === 1);
      let iceStarted = false;
      const started = Date.now();
      const racers = new AbortController();
      const readyRoutes = new Set();
      const dispose = result => { result.connection.destroy(); result.peer?.close(); };
      networkDebug('route_selection', { purpose, direct: direct ? 1 : 0, ice: useP2P ? 1 : 0, relay: relay ? 1 : 0, forced_ice: iceOnly ? 1 : 0 });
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
        let connection, routePeer, activate;
        try {
          if (staggerMs) await sleep(staggerMs, undefined, { signal: routeSignal });
          routeSignal.throwIfAborted();
          networkDebug('route_started', { route, timeout_ms: left(budget) });
          if (route === 'direct_p2p') {
            iceStarted = true;
            routePeer = await withinSignal(p2pConnect({ apiUrl, token, ownerId, capability: p2p,
              signal: routeSignal, timeoutMs: left(budget), defer: parallel }), routeSignal, value => value?.close());
            connection = routePeer.stream;
            activate = routePeer.activate;
          } else {
            const ticketBudget = route === 'relay' ? Math.min(2000, Math.max(1, Math.floor(budget * 0.4))) : 3000;
            const joinTicket = candidate.ticketed ? await ticket(ownerId, routeSignal, left(ticketBudget)) : null;
            connection = await connect(candidate.endpoint, left(3000), ca, routeSignal);
            connection.pause();
            const ready = route === 'direct' && joinTicket && p2p?.version === 1;
            if (joinTicket) connection.write(JSON.stringify({ ticket: joinTicket, purpose,
              ...(ready ? { ready: 1, ...(parallel ? { route_commit: 1 } : {}) } : {}), ...(route === 'relay' ? { fallback_reason: fallbackReason } : {}) }) + '\n');
            if (ready) {
              const reply = await waitForReady(connection, routeSignal, left(4000));
              if (reply.route_commit === 1) activate = async signal => {
                const ready = waitForReady(connection, signal, 2500);
                connection.write(Buffer.from([1]));
                await ready;
              };
            }
          }
          if (routeSignal.aborted || client.destroyed) throw routeSignal.reason || new Error('Connection cancelled');
          if (connection.destroyed) throw connection.errored || new Error('Connection closed before attachment');
          const result = { connection, peer: routePeer, activate, route };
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
      const attempts = new Map();
      const queueRoute = (candidate, stagger) => {
        const { route } = candidate;
        attempts.set(route, attempt(candidate, racers.signal, stagger)
          .then(value => ({ route, value }), error => ({ route, error })));
      };
      if (direct) queueRoute(direct);
      const startIce = stagger => queueRoute({ route: 'direct_p2p' }, stagger);
      if (useP2P && (!direct || parallel)) startIce(direct ? 350 : 0);
      try {
        while (attempts.size && !signal.aborted && !client.destroyed) {
          // Keep the other attempt available if the selected host cannot open
          // its local game. Only one prepared route is activated at a time.
          const { route, value, error } = await Promise.race(attempts.values());
          attempts.delete(route);
          try {
            if (error) throw error;
            signal.throwIfAborted();
            if (value.connection.destroyed) throw new Error('Prepared route closed');
            if (value.activate) {
              const remaining = deadline - Date.now() - (relay ? relayReserveMs : 0);
              const activation = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(2500, remaining)))]);
              await value.activate(activation);
              if (value.connection.destroyed) throw new Error('Activated route closed');
            }
            winner = value;
            break;
          } catch (failure) {
            lastError = failure;
            if (value) {
              dispose(value);
              readyRoutes.delete(value);
              fallbackReason = 'direct_activation_failed';
              networkDebug('route_activation_failed', { route });
            }
            if (route === 'direct' && useP2P && !parallel && !signal.aborted) startIce(0);
          }
        }
      } finally {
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
        if (winner.route === 'direct' && useP2P) networkDebug('ice_test_skipped', { reason: iceStarted ? 'tcp_won_race' : 'tcp_ready_before_ice' });
        if (iceOnly && winner.route === 'direct_p2p') networkDebug('ice_test_ready', { elapsed_ms: Date.now() - started });
        console.log(`Connected to ${owner} via ${winner.route} route`);
      }
      if (!upstream) {
        if (iceOnly) networkDebug('ice_test_failed', { reason: networkFailureCode(lastError), elapsed_ms: Date.now() - started });
        throw lastError || new Error('No connection candidates');
      }
      clearTimeout(timer);
      bridge = bridgeDuplex(client, upstream, { drainTimeoutMs, onClose: () => {
        connections.delete(cancel);
        peer?.close();
      } });
    } catch (error) {
      console.error('Join failed:', networkFailureCode(error, 'join_failed'));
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
