import net from 'node:net';
import { createRtcPeer } from './rtc-stream.js';

 // Diagnostic events contain only locally generated categories, status codes and
 // timings. Never pass SDP, candidate addresses, tokens or raw error messages.
export function networkDebug(event, fields = {}) {
  if (process.env.LIVE_P2P_DEBUG !== '1') return;
  const safe = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'number' && Number.isFinite(value)) safe[key] = value;
    else if (typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value)) safe[key] = value;
  }
  console.info('[live-network] ' + JSON.stringify({ time: new Date().toISOString(), event, ...safe }));
}
export function networkFailureCode(error, fallback = 'p2p_failed') {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599)
    return 'p2p_http_' + error.status;
  if (typeof error?.code === 'string' && /^p2p_[a-z0-9_]{1,59}$/.test(error.code)) return error.code;
  if (error?.name === 'TimeoutError') return 'p2p_timeout';
  return fallback;
}


const delay = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

export function apiRequest(apiUrl, token, fetchImpl = fetch) {
  return async (method, path, body, signal, timeoutMs = 5000) => {
    const response = await fetchImpl(new URL(`/v1${path}`, apiUrl), {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || `Live HTTP ${response.status}`), { status: response.status });
    return data;
  };
}

async function checkP2PAddon(peerFactory) {
  if (peerFactory !== createRtcPeer) return;
  try {
    const addon = await import('node-datachannel');
    if (typeof (addon.default ?? addon).PeerConnection !== 'function')
      throw Object.assign(new Error(), { code: 'invalid_exports' });
  } catch (error) {
    const details = ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED', 'invalid_exports'];
    const reason = details.includes(error.code) ? error.code : 'native_load_failed';
    throw Object.assign(new Error(`node-datachannel could not load (${reason})`),
      { code: 'p2p_addon_unavailable' });
  }
}

export async function p2pAvailable(peerFactory = createRtcPeer) {
  if (process.env.LIVE_P2P === '0') return false;
  try { await checkP2PAddon(peerFactory); return true; }
  catch { return false; }
}

// A socket's orderly close only means its own buffers drained. The other
// transport can still be delivering bytes or completing its FIN exchange.
export function bridgeDuplex(left, right, { onClose = () => {}, drainTimeoutMs = 30000 } = {}) {
  let finished = false;
  let draining = false;
  let timer;
  const complete = (error, cancel = false) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    left.removeListener('data', progress);
    right.removeListener('data', progress);
    if (cancel) { left.destroy(error); right.destroy(error); }
    onClose(error);
  };
  const cancel = (error = new Error('Game bridge cancelled')) => complete(error, true);
  const progress = () => {
    if (!draining || finished) return;
    clearTimeout(timer);
    timer = setTimeout(() => cancel(new Error('Game bridge drain timed out')), drainTimeoutMs);
    timer.unref?.();
  };
  const ending = () => { draining = true; progress(); };
  const closed = stream => {
    if (finished) return;
    if (stream.errored || !stream.readableEnded || !stream.writableFinished)
      return cancel(stream.errored || new Error('Game transport closed before its stream finished'));
    if (left.destroyed && right.destroyed) complete();
    else ending();
  };
  // Keep error handlers attached through asynchronous destroy callbacks.
  left.on('error', cancel);
  right.on('error', cancel);
  left.once('end', ending);
  right.once('end', ending);
  left.once('close', () => closed(left));
  right.once('close', () => closed(right));
  left.pipe(right);
  right.pipe(left);
  left.on('data', progress);
  right.on('data', progress);
  if (left.destroyed || right.destroyed) cancel(new Error('Game transport is already closed'));
  return { close: cancel };
}

// HTTP is used only during connection establishment, never for game bytes.
// Cursors and sender sequences make retries safe without replaying game input.
class Negotiation {
  constructor({ id, role, request, iceServers, peerFactory, onControl, signal, timeoutMs = 12000 }) {
    this.id = id;
    this.role = role;
    this.started = Date.now();
    networkDebug('negotiation_started', { role, stun_count: iceServers.length, timeout_ms: timeoutMs });
    this.request = request;
    this.queue = [];
    this.earlyCandidates = [];
    this.rtcPhase = 'p2p_signaling_timeout';
    this.sequence = 0;
    this.sending = false;
    this.descriptionSent = false;
    this.finished = false;
    this.closed = false;
    this.controller = new AbortController();
    this.failure = new Promise((_, reject) => { this.reject = reject; });
    this.failure.catch(() => {});
    this.abort = () => this.close(signal.reason?.name === 'TimeoutError'
      ? this.timeoutError() : signal.reason || new Error('P2P attempt cancelled'));
    this.externalSignal = signal;
    signal?.addEventListener('abort', this.abort, { once: true });
    this.timer = setTimeout(() => this.close(this.timeoutError()), timeoutMs);
    // Cancellation must also cover asynchronous addon/factory initialization.
    // initialize() closes any peer that finishes creating after cancellation.
    this.ready = Promise.race([this.initialize(iceServers, peerFactory, onControl), this.failure]);
    this.ready.catch(() => {});
    if (signal?.aborted) this.abort();
  }

  timeoutError() {
    return Object.assign(new Error('P2P connection timed out'), { code: this.rtcPhase });
  }

  async initialize(iceServers, peerFactory, onControl) {
    try {
      this.peer = await peerFactory({ initiator: this.role === 'guest', iceServers,
        onSignal: message => this.enqueue(message), onControl,
        onDiagnostic: (event, fields) => {
          if (event === 'remote_description') this.rtcPhase = 'p2p_ice_timeout';
          if (event === 'ice_state' && ['connected', 'completed'].includes(fields.state)) this.rtcPhase = 'p2p_dtls_timeout';
          if (event === 'rtc_state' && fields.state === 'connected') this.rtcPhase = 'p2p_datachannel_timeout';
          if (event === 'datachannel_open') this.rtcPhase = 'p2p_host_ready_timeout';
          networkDebug(event, { ...fields, role: this.role, elapsed_ms: Date.now() - this.started });
        },
        onError: error => this.close(error instanceof Error ? error : new Error(String(error))) });
      this.peer.stream.on('error', () => {});
      if (this.closed) { this.peer.close(); throw new Error('P2P attempt cancelled'); }
      void this.poll();
      await Promise.race([this.peer.ready, this.failure]);
      networkDebug('rtc_ready', { role: this.role, elapsed_ms: Date.now() - this.started });
      return this.peer.stream;
    } catch (error) { this.close(error); throw error; }
  }

  enqueue(message) {
    if (this.finished || this.closed) return;
    if (message.type === 'candidate' && !this.descriptionSent) { this.earlyCandidates.push(message); return; }
    this.queue.push({ ...message, seq: ++this.sequence });
    if (message.type === 'description') {
      this.descriptionSent = true;
      for (const candidate of this.earlyCandidates) this.queue.push({ ...candidate, seq: ++this.sequence });
      this.earlyCandidates.length = 0;
    }
    if (this.queue.length > 65) return this.close(new Error('Too many ICE messages'));
    void this.flush();
  }

  async flush() {
    if (this.sending || this.finished || this.closed) return;
    this.sending = true;
    try {
      while (this.queue.length && !this.finished && !this.closed) {
        const batch = [];
        for (const message of this.queue.slice(0, 16)) {
          if (Buffer.byteLength(JSON.stringify({ role: this.role, messages: [...batch, message] })) > 15 * 1024) break;
          batch.push(message);
        }
        if (!batch.length) throw new Error('ICE message exceeds signaling limit');
        let lastError;
        for (let attempt = 0; attempt < 2; ++attempt) {
          try {
            await this.request('POST', `/p2p/${this.id}/signals`, { role: this.role, messages: batch }, this.controller.signal, 3000);
            networkDebug('signal_sent', { role: this.role, count: batch.length, elapsed_ms: Date.now() - this.started });
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            if (error.status && error.status < 500) break;
          }
        }
        if (lastError) throw lastError;
        this.queue.splice(0, batch.length);
      }
    } catch (error) { if (!this.finished) this.close(error); }
    finally { this.sending = false; }
  }

  async poll() {
    let cursor = 0;
    try {
      while (!this.finished && !this.closed) {
        const result = await this.request('GET', `/p2p/${this.id}/signals?role=${this.role}&after=${cursor}&wait=15000`,
          undefined, this.controller.signal, 18000);
        for (const message of result.messages || []) {
          if (this.finished || this.closed) return;
          if (message.seq <= cursor) continue;
          if (message.seq !== cursor + 1) throw new Error('Missing ICE signaling message');
          await this.peer.acceptSignal(message);
          cursor = message.seq;
        }
      }
    } catch (error) { if (!this.finished) this.close(error); }
  }

  connected() {
    if (this.closed) throw new Error('P2P attempt already closed');
    this.finished = true;
    networkDebug('negotiation_ready', { role: this.role, elapsed_ms: Date.now() - this.started });
    clearTimeout(this.timer);
    this.controller.abort();
    this.externalSignal?.removeEventListener('abort', this.abort);
    this.queue.length = this.earlyCandidates.length = 0;
  }

  close(error = new Error('P2P connection closed')) {
    if (this.closed) return;
    this.closed = true;
    if (!this.finished) networkDebug('negotiation_failed', { role: this.role, reason: networkFailureCode(error), elapsed_ms: Date.now() - this.started });
    clearTimeout(this.timer);
    this.controller.abort();
    this.externalSignal?.removeEventListener('abort', this.abort);
    this.peer?.close(error);
    this.reject(error);
    if (!this.finished || this.role === 'guest') this.release();
  }

  release() {
    if (this.released) return;
    this.released = true;
    void this.request('DELETE', `/p2p/${this.id}`, undefined, undefined, 3000).catch(() => {});
  }
}

export async function connectP2P({ apiUrl, token, ownerId, capability, signal, timeoutMs = 12000, defer = false,
  peerFactory = createRtcPeer, fetchImpl = fetch }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('Invalid P2P timeout');
  const deadline = Date.now() + timeoutMs;
  const timedSignal = AbortSignal.timeout(timeoutMs);
  signal = signal ? AbortSignal.any([signal, timedSignal]) : timedSignal;
  if (capability?.version !== 1 || !await p2pAvailable(peerFactory))
    throw Object.assign(new Error('P2P is unavailable'), { code: 'p2p_unavailable' });
  signal.throwIfAborted();
  const request = apiRequest(apiUrl, token, fetchImpl);
  const attempt = await request('POST', `/servers/${ownerId}/p2p`, { version: 1, host_id: capability.host_id,
    ...(defer && capability.route_commit === 1 ? { route_commit: 1 } : {}) }, signal,
    Math.max(1, Math.min(3000, deadline - Date.now())));
  let resolvePrepared, resolveReady, rejectReady;
  const prepared = new Promise(resolve => { resolvePrepared = resolve; });
  const gameReady = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  gameReady.catch(() => {});
  const session = new Negotiation({ id: attempt.id, role: 'guest', request, iceServers: attempt.ice_servers || [], peerFactory,
    timeoutMs: Math.max(1, deadline - Date.now()), signal, onControl: message => {
      if (message?.type === 'prepared' && attempt.route_commit === 1) resolvePrepared();
      else if (message?.type === 'ready') resolveReady();
      else if (message?.type === 'error') rejectReady(Object.assign(new Error('Host game is unavailable'), { code: 'p2p_host_unavailable' }));
    } });
  try {
    const stream = await session.ready;
    await Promise.race([attempt.route_commit === 1 ? prepared : gameReady, gameReady, session.failure]);
    session.connected();
    const activate = attempt.route_commit === 1 ? async signal => {
      const abort = () => session.close(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        session.peer.sendControl({ type: 'commit' });
        await Promise.race([gameReady, session.failure]);
        session.release();
      } finally { signal.removeEventListener('abort', abort); }
    } : undefined;
    if (!activate) session.release();
    return { stream, id: attempt.id, activate, close: () => session.close(), selectedPair: () => session.peer.selectedPair() };
  } catch (error) { session.close(error); throw error; }
}

export async function startP2PHost({ apiUrl, token, name, visibility, matchmaking, gamePort,
  peerFactory = createRtcPeer, fetchImpl = fetch, reporter, timeoutMs = 22000, drainTimeoutMs = 30000 }) {
  if (process.env.LIVE_P2P === '0') {
    console.warn('Live P2P disabled by LIVE_P2P=0');
    return null;
  }
  await checkP2PAddon(peerFactory);
  const request = apiRequest(apiUrl, token, fetchImpl);
  let metadata = { version: 1, name, visibility, matchmaking, route_commit: 1 };
  const register = async signal => {
    try { return await request('PUT', '/p2p/host', metadata, signal); }
    catch (error) {
      if (error.status !== 400 || !metadata.route_commit) throw error;
      metadata = { version: 1, name, visibility, matchmaking };
      return request('PUT', '/p2p/host', metadata, signal);
    }
  };
  let registration;
  try { registration = await register(); }
  catch (error) {
    if ([404, 405, 501].includes(error.status)) {
      console.warn(`Live P2P registration is unavailable on this API (HTTP ${error.status})`);
      return null;
    }
    throw error;
  }
  const controller = new AbortController();
  const sessions = new Map();
  const seen = new Set();
  let cursor = 0;
  let refreshing = false;

  const handle = async (offer, generation) => {
    let session, game;
    try {
      let commit;
      const committed = new Promise(resolve => { commit = resolve; });
      session = new Negotiation({ id: offer.id, role: 'host', request, iceServers: generation.ice_servers || [],
        peerFactory, onControl: message => { if (message?.type === 'commit') commit(); },
        signal: controller.signal, timeoutMs });
      sessions.set(offer.id, session);
      const stream = await session.ready;
      if (offer.route_commit === 1) {
        stream.once('close', () => session.close());
        session.peer.sendControl({ type: 'prepared' });
        await Promise.race([committed, session.failure]);
      }
      if (session.closed || stream.destroyed) throw new Error('P2P peer closed');
      game = net.connect({ host: '127.0.0.1', port: gamePort, allowHalfOpen: true });
      game.pause();
      const gameTimer = setTimeout(() => game.destroy(new Error('Local game timed out')), 2000);
      const peerClosed = () => game.destroy(new Error('P2P peer closed'));
      stream.once('close', peerClosed);
      await new Promise((resolve, reject) => {
        game.once('connect', resolve);
        game.once('error', reject);
      }).finally(() => {
        clearTimeout(gameTimer);
        stream.removeListener('close', peerClosed);
      });
      if (controller.signal.aborted || stream.destroyed) throw new Error('Host stopped');
      stream.pause();
      reporter?.track({ id: offer.id, guestId: offer.guest_id, route: 'direct_p2p', guest: stream, game });
      bridgeDuplex(stream, game, { drainTimeoutMs, onClose: error => {
        sessions.delete(offer.id);
        session.close(error);
      } });
      session.peer.sendControl({ type: 'ready' });
      // Keep the signaling attempt until the guest receives READY and deletes
      // it. Cancelling the guest's poll before that would race the data channel.
      session.finished = true;
      clearTimeout(session.timer);
      session.controller.abort();
      session.externalSignal?.removeEventListener('abort', session.abort);
      game.resume();
      stream.resume();
      networkDebug('host_game_ready', { elapsed_ms: Date.now() - session.started });
      console.log('Live transport: direct_p2p connected');
    } catch (error) {
      try { session?.peer?.sendControl({ type: 'error' }); } catch {}
      game?.destroy();
      session?.close(error);
      sessions.delete(offer.id);
    }
  };

  const poll = async () => {
    while (!controller.signal.aborted) {
      const generation = registration;
      try {
        const result = await request('GET', `/p2p/host/offers?host_id=${generation.host_id}&after=${cursor}&wait=15000`,
          undefined, controller.signal, 18000);
        if (controller.signal.aborted || registration !== generation) continue;
        for (const offer of result.offers || []) {
          cursor = Math.max(cursor, offer.seq);
          if (seen.has(offer.id)) continue;
          seen.add(offer.id);
          if (seen.size > 256) seen.delete(seen.values().next().value);
          if (sessions.size < 16) void handle(offer, generation);
          else void request('DELETE', `/p2p/${offer.id}`).catch(() => {});
        }
        cursor = Math.max(cursor, result.cursor || 0);
      } catch (error) {
        if (!controller.signal.aborted && registration === generation) await delay(1000, controller.signal);
      }
    }
  };
  void poll();
  const timer = setInterval(async () => {
    if (refreshing || controller.signal.aborted) return;
    refreshing = true;
    const generation = registration;
    try { await request('PUT', '/p2p/host', { ...metadata, host_id: generation.host_id }, controller.signal); }
    catch (error) {
      if (error.status === 404 && !controller.signal.aborted && registration === generation) {
        try {
          const recovered = await register(controller.signal);
          if (controller.signal.aborted) return;
          registration = recovered;
          cursor = 0;
          seen.clear();
        } catch {}
      }
    } finally { refreshing = false; }
  }, Math.max(1000, Math.min(20000, Math.floor((registration.lease_ms || 60000) / 3))));
  timer.unref?.();
  return { get hostId() { return registration.host_id; }, async stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    clearInterval(timer);
    for (const session of sessions.values()) session.close();
    sessions.clear();
    await request('DELETE', `/p2p/host?host_id=${registration.host_id}`, undefined, undefined, 3000).catch(() => {});
  } };
}
