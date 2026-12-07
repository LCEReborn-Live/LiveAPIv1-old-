import { randomBytes } from 'node:crypto';

const DEFAULT_ICE_SERVERS = ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'];
const ID = /^[a-f0-9]{32}$/;
const DEFAULTS = {
  hostLeaseMs: 60000, attemptTtlMs: 45000, maxPollMs: 15000,
  maxHosts: 1024, maxAttempts: 128, maxPerHost: 8, maxPerGuest: 4,
  maxMessages: 65, maxCandidates: 64, maxSessionBytes: 128 * 1024,
  maxTotalBytes: 4 * 1024 * 1024, maxSdpBytes: 12 * 1024,
  maxCandidateBytes: 2048, maxPolls: 256, maxPollsPerAccount: 16
};

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function fields(value, allowed, required = allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !allowed.includes(key))
      || required.some(key => !Object.hasOwn(value, key))) fail(400, 'Invalid P2P message');
}

export function p2pFields(value, allowed, required = allowed) {
  fields(value, allowed, required);
}

export function p2pCursor(value, fallback = 0) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) fail(400, 'Invalid P2P cursor');
  const cursor = Number(value);
  if (!Number.isSafeInteger(cursor)) fail(400, 'Invalid P2P cursor');
  return cursor;
}

export function p2pWait(value) {
  const wait = p2pCursor(value, 15000);
  if (wait > 15000) fail(400, 'P2P wait must be at most 15000 milliseconds');
  return wait;
}

function iceServers(configured) {
  const servers = configured === undefined
    ? (process.env.LIVE_P2P_STUN_SERVERS === undefined ? DEFAULT_ICE_SERVERS
      : process.env.LIVE_P2P_STUN_SERVERS.split(',').map(value => value.trim()).filter(Boolean))
    : configured;
  if (!Array.isArray(servers) || servers.length > 8) throw new Error('Invalid P2P STUN configuration');
  for (const value of servers) {
    const match = typeof value === 'string' && /^stun:(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::(\d{1,5}))?$/.exec(value);
    if (!match || value.length > 255 || (match[1] && (Number(match[1]) < 1 || Number(match[1]) > 65535)))
      throw new Error('P2P ICE servers must be STUN URLs without credentials');
  }
  return [...new Set(servers)];
}

// Negotiation state is deliberately ephemeral. No SDP, addresses, or ICE credentials
// are written to SQLite, logged, or exposed to accounts outside this attempt.
export class P2PSignaling {
  constructor(options = {}, allowed = () => false) {
    this.options = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
      if (options[key] === undefined) continue;
      if (!Number.isSafeInteger(options[key]) || options[key] < 1) throw new Error(`Invalid P2P option: ${key}`);
      this.options[key] = options[key];
    }
    this.iceServers = iceServers(options.iceServers);
    if (process.env.LIVE_P2P_DEBUG === '1') console.info('[live-network] ' + JSON.stringify({ event: 'signaling_config', stun_count: this.iceServers.length, attempt_ttl_ms: this.options.attemptTtlMs, host_lease_ms: this.options.hostLeaseMs }));
    this.allowed = allowed;
    this.hosts = new Map();
    this.attempts = new Map();
    this.waiters = new Map();
    this.accountPolls = new Map();
    this.totalBytes = 0;
    this.closed = false;
    this.timer = setInterval(() => this.sweep(), Math.min(1000, this.options.hostLeaseMs, this.options.attemptTtlMs));
    this.timer.unref?.();
  }

  ensureOpen() {
    if (this.closed) fail(503, 'P2P signaling is shutting down');
  }

  sweep() {
    if (this.closed) return;
    const now = Date.now();
    for (const [owner, host] of this.hosts) if (host.expiresAt <= now) this.removeHost(owner, host.hostId);
    for (const [id, attempt] of this.attempts) if (attempt.expiresAt <= now) this.removeAttempt(id);
  }

  host(owner) {
    this.ensureOpen();
    this.sweep();
    return this.hosts.get(Number(owner)) || null;
  }

  listHosts() {
    this.ensureOpen();
    this.sweep();
    return [...this.hosts.values()];
  }

  register(owner, metadata, hostId) {
    this.ensureOpen();
    this.sweep();
    owner = Number(owner);
    let host = this.hosts.get(owner);
    if (hostId !== undefined) {
      if (typeof hostId !== 'string' || !ID.test(hostId)) fail(400, 'Invalid P2P host ID');
      if (!host) fail(404, 'P2P host is not registered');
      if (host.hostId !== hostId) fail(409, 'P2P host generation changed');
    } else {
      if (!host && this.hosts.size >= this.options.maxHosts) fail(503, 'P2P host capacity reached');
      if (host) this.removeHost(owner, host.hostId);
      host = { ownerId: owner, hostId: randomBytes(16).toString('hex'), offers: [], cursor: 0 };
      this.hosts.set(owner, host);
    }
    Object.assign(host, metadata, { updatedAt: Date.now(), expiresAt: Date.now() + this.options.hostLeaseMs });
    this.revalidate();
    return { version: 1, host_id: host.hostId, lease_ms: this.options.hostLeaseMs,
      ice_servers: [...this.iceServers], cursor: 0 };
  }

  removeHost(owner, hostId) {
    owner = Number(owner);
    const host = this.hosts.get(owner);
    if (!host || (hostId !== undefined && host.hostId !== hostId)) return false;
    this.hosts.delete(owner);
    for (const [id, attempt] of this.attempts) if (attempt.ownerId === owner) this.removeAttempt(id);
    this.wake(`host:${owner}`);
    return true;
  }

  unregister(owner, hostId) {
    this.ensureOpen();
    this.sweep();
    if (typeof hostId !== 'string' || !ID.test(hostId)) fail(400, 'Invalid P2P host ID');
    const host = this.hosts.get(Number(owner));
    if (host && host.hostId !== hostId) fail(409, 'P2P host generation changed');
    this.removeHost(owner, hostId);
  }

  create(owner, guest, hostId, routeCommit) {
    this.ensureOpen();
    this.sweep();
    owner = Number(owner);
    guest = Number(guest);
    const host = this.hosts.get(owner);
    if (!host || !this.allowed(owner, guest, host)) fail(404, 'P2P game not available');
    if (typeof hostId !== 'string' || !ID.test(hostId)) fail(400, 'Invalid P2P host ID');
    if (host.hostId !== hostId) fail(409, 'P2P host generation changed');
    if (this.attempts.size >= this.options.maxAttempts) fail(503, 'P2P negotiation capacity reached');
    const attempts = [...this.attempts.values()];
    if (attempts.filter(item => item.ownerId === owner).length >= this.options.maxPerHost)
      fail(429, 'Too many negotiations for this P2P host');
    if (attempts.filter(item => item.guestId === guest).length >= this.options.maxPerGuest)
      fail(429, 'Too many P2P negotiations for this account');
    const id = randomBytes(16).toString('hex');
    const attempt = { id, ownerId: owner, guestId: guest, hostId, bytes: 0,
      expiresAt: Math.min(Date.now() + this.options.attemptTtlMs, host.expiresAt),
      host: [], guest: [] };
    this.attempts.set(id, attempt);
    const feature = routeCommit && host.routeCommit ? { route_commit: 1 } : {};
    host.offers.push({ seq: ++host.cursor, id, guest_id: guest, expires_at: new Date(attempt.expiresAt).toISOString(), ...feature });
    this.wake(`host:${owner}`);
    return { id, expires_at: new Date(attempt.expiresAt).toISOString(), ice_servers: [...this.iceServers], ...feature };
  }

  requireHost(owner, hostId) {
    this.ensureOpen();
    this.sweep();
    if (typeof hostId !== 'string' || !ID.test(hostId)) fail(400, 'Invalid P2P host ID');
    const host = this.hosts.get(Number(owner));
    if (!host) fail(404, 'P2P host is not registered');
    if (host.hostId !== hostId) fail(409, 'P2P host generation changed');
    return host;
  }

  requireAttempt(id, user, role) {
    this.ensureOpen();
    this.sweep();
    if (role !== 'host' && role !== 'guest') fail(400, 'Invalid P2P role');
    const attempt = this.attempts.get(id);
    if (!attempt || Number(user) !== (role === 'host' ? attempt.ownerId : attempt.guestId))
      fail(404, 'P2P negotiation not found');
    const host = this.hosts.get(attempt.ownerId);
    if (!host || host.hostId !== attempt.hostId || !this.allowed(attempt.ownerId, attempt.guestId, host)) {
      this.removeAttempt(id);
      fail(404, 'P2P negotiation not available');
    }
    return attempt;
  }

  normalize(message, role) {
    if (!message || !Number.isSafeInteger(message.seq) || message.seq < 1) fail(400, 'Invalid P2P message sequence');
    if (message.type === 'description') {
      fields(message, ['seq', 'type', 'description_type', 'sdp']);
      if (message.description_type !== (role === 'guest' ? 'offer' : 'answer')
          || typeof message.sdp !== 'string' || !message.sdp.length || message.sdp.includes('\0')
          || Buffer.byteLength(message.sdp) > this.options.maxSdpBytes) fail(400, 'Invalid P2P session description');
      return { seq: message.seq, type: 'description', description_type: message.description_type, sdp: message.sdp };
    }
    if (message.type === 'candidate') {
      fields(message, ['seq', 'type', 'candidate', 'mid']);
      if (typeof message.candidate !== 'string' || /[\r\n\0]/.test(message.candidate)
          || Buffer.byteLength(message.candidate) > this.options.maxCandidateBytes
          || typeof message.mid !== 'string' || message.mid.length > 64 || /[\r\n\0]/.test(message.mid))
        fail(400, 'Invalid P2P ICE candidate');
      return { seq: message.seq, type: 'candidate', candidate: message.candidate, mid: message.mid };
    }
    fail(400, 'Unknown P2P message type');
  }

  send(id, user, role, messages) {
    const attempt = this.requireAttempt(id, user, role);
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > 16) fail(400, 'Invalid P2P message batch');
    const current = attempt[role];
    const added = [];
    let bytes = 0;
    let descriptions = current.filter(item => item.type === 'description').length;
    let candidates = current.length - descriptions;
    for (const value of messages) {
      const message = this.normalize(value, role);
      const count = current.length + added.length;
      if (message.seq <= count) {
        const existing = current[message.seq - 1] || added[message.seq - current.length - 1];
        if (JSON.stringify(existing) !== JSON.stringify(message)) fail(409, 'Conflicting P2P message replay');
        continue;
      }
      if (message.seq !== count + 1) fail(409, 'P2P message sequence has a gap');
      if (message.type === 'description') {
        if (++descriptions > 1) fail(409, 'P2P session description is already set');
      } else {
        if (!descriptions) fail(409, 'Send a P2P description before ICE candidates');
        if (++candidates > this.options.maxCandidates) fail(413, 'Too many P2P ICE candidates');
      }
      if (count + 1 > this.options.maxMessages) fail(413, 'Too many P2P signaling messages');
      bytes += Buffer.byteLength(JSON.stringify(message));
      added.push(message);
    }
    if (attempt.bytes + bytes > this.options.maxSessionBytes) fail(413, 'P2P negotiation is too large');
    if (this.totalBytes + bytes > this.options.maxTotalBytes) fail(503, 'P2P signaling memory capacity reached');
    current.push(...added);
    attempt.bytes += bytes;
    this.totalBytes += bytes;
    if (added.length) this.wake(`signal:${id}:${role === 'host' ? 'guest' : 'host'}`);
    return { ok: true, cursor: current.length };
  }

  offers(owner, hostId, after, wait, signal, authorize = () => {}) {
    const snapshot = () => {
      authorize();
      const host = this.requireHost(owner, hostId);
      if (after > host.cursor) fail(400, 'P2P cursor is ahead of the host');
      const offers = host.offers.filter(offer => {
        const attempt = this.attempts.get(offer.id);
        if (!attempt) return false;
        if (!this.allowed(attempt.ownerId, attempt.guestId, host)) {
          this.removeAttempt(attempt.id);
          return false;
        }
        return offer.seq > after;
      });
      return { offers, cursor: host.cursor };
    };
    return this.poll(`host:${Number(owner)}`, Number(owner), after, wait, signal, snapshot);
  }

  signals(id, user, role, after, wait, signal, authorize = () => {}) {
    const snapshot = () => {
      authorize();
      const attempt = this.requireAttempt(id, user, role);
      const messages = attempt[role === 'host' ? 'guest' : 'host'];
      if (after > messages.length) fail(400, 'P2P cursor is ahead of the sender');
      return { messages: messages.slice(after), cursor: messages.length };
    };
    return this.poll(`signal:${id}:${role}`, Number(user), after, wait, signal, snapshot);
  }

  poll(key, user, after, wait, signal, snapshot) {
    this.ensureOpen();
    const immediate = snapshot();
    if (immediate.cursor > after || !wait) return Promise.resolve(immediate);
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('P2P poll was aborted'), { status: 499 }));
    if (this.waiters.has(key)) fail(409, 'A P2P poll is already pending');
    if (this.waiters.size >= this.options.maxPolls || (this.accountPolls.get(user) || 0) >= this.options.maxPollsPerAccount)
      fail(429, 'Too many pending P2P polls');
    return new Promise((resolve, reject) => {
      let finished = false;
      let timer;
      const finish = error => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        this.waiters.delete(key);
        const count = (this.accountPolls.get(user) || 1) - 1;
        if (count) this.accountPolls.set(user, count); else this.accountPolls.delete(user);
        if (error) return reject(error);
        try { resolve(snapshot()); } catch (failure) { reject(failure); }
      };
      const aborted = () => finish(Object.assign(new Error('P2P poll was aborted'), { status: 499 }));
      this.waiters.set(key, { finish });
      this.accountPolls.set(user, (this.accountPolls.get(user) || 0) + 1);
      signal?.addEventListener('abort', aborted, { once: true });
      timer = setTimeout(() => finish(), Math.min(wait, this.options.maxPollMs));
      timer.unref?.();
      if (signal?.aborted) aborted();
    });
  }

  wake(key) {
    this.waiters.get(key)?.finish();
  }

  cancel(id, user) {
    this.ensureOpen();
    this.sweep();
    const attempt = this.attempts.get(id);
    if (!attempt || (attempt.ownerId !== Number(user) && attempt.guestId !== Number(user)))
      fail(404, 'P2P negotiation not found');
    this.removeAttempt(id);
  }

  removeAttempt(id) {
    const attempt = this.attempts.get(id);
    if (!attempt) return;
    this.attempts.delete(id);
    this.totalBytes -= attempt.bytes;
    const host = this.hosts.get(attempt.ownerId);
    if (host) host.offers = host.offers.filter(offer => offer.id !== id);
    this.wake(`signal:${id}:host`);
    this.wake(`signal:${id}:guest`);
    this.wake(`host:${attempt.ownerId}`);
  }

  revalidate() {
    this.sweep();
    for (const [id, attempt] of this.attempts) {
      const host = this.hosts.get(attempt.ownerId);
      if (!host || host.hostId !== attempt.hostId || !this.allowed(attempt.ownerId, attempt.guestId, host))
        this.removeAttempt(id);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const waiter of [...this.waiters.values()])
      waiter.finish(Object.assign(new Error('P2P signaling is shutting down'), { status: 503 }));
    this.hosts.clear();
    this.attempts.clear();
    this.totalBytes = 0;
  }
}
