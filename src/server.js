import { createServer } from 'node:http';
import { discordHead, profileHead } from './discord-head.js';
import { randomBytes, scrypt, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isIP } from 'node:net';
import { Relay } from './relay.js';
import { RemoteRelay } from './remote-relay.js';
import { RateLimiter, configuredLimit } from './rate-limit.js';
import { ACHIEVEMENT_IDS, ACHIEVEMENT_CATALOG } from './achievements.js';
import { P2PSignaling, p2pFields, p2pCursor, p2pWait } from './p2p-signaling.js';
import { NetworkStatus } from './network-status.js';

const SESSION_MS = 365 * 24 * 60 * 60 * 1000;
const SESSION_RENEW_INTERVAL_MS = 5 * 60 * 1000;
const PRESENCE_MS = 90 * 1000;
const LISTING_MS = 5 * 60 * 1000;
const MAX_BODY = 16 * 1024;
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.htm', ['index.html', 'text/html; charset=utf-8']],
  ['/account', ['account.html', 'text/html; charset=utf-8']],
  ['/authorize', ['authorize.html', 'text/html; charset=utf-8']],
  ...['/downloads', '/downloads/', '/unistore/index.htm'].map(url => [url, ['unistore/index.htm', 'text/html; charset=utf-8']]),
  ...['/guide', '/guide/', '/wiki/tutorials/installinganduploadingunistorecontent/index.htm']
    .map(url => [url, ['wiki/tutorials/installinganduploadingunistorecontent/index.htm', 'text/html; charset=utf-8']]),
  ['/authorize.js', ['authorize.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/live-banner.png', ['assets/live-banner.png', 'image/png']],
  ['/matchmaking.png', ['assets/matchmaking.png', 'image/png']],
  ['/leaderboards.png', ['assets/leaderboards.png', 'image/png']],
  ['/voice-chat.png', ['assets/voice-chat.png', 'image/png']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/skinview3d.js', ['skinview3d.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/neo.css', ['neo.css', 'text/css; charset=utf-8']],
  ...['style.css', 'live-mount.css', 'live-pages.css', 'wiki/style.css', 'plugins/flickity/flickity.css']
    .map(file => [`/${file}`, [file, 'text/css; charset=utf-8']]),
  ...['header.js', 'news.js', 'vines.js', 'live-menu.js', 'fixTextLayoutHeight.js', 'wiiu-download.js']
    .map(name => [`/scripts/main/${name}`, [`scripts/main/${name}`, 'text/javascript; charset=utf-8']]),
  ...['dropDown.html', 'news.html'].map(name => [`/plugins/template/${name}`, [`plugins/template/${name}`, 'text/html; charset=utf-8']]),
  ...['bg/dirt', 'bg/stone', 'bg/stone_bricks', 'bg/spruce_planks', 'bg/vine', 'bg/chiseled_quartz_block_top',
    'gui/exp', 'gui/arrow', 'gui/button', 'gui/home', 'gui/faqs', 'gui/oreui/worlds', 'gui/oreui/other', 'gui/oreui/resourcepacks']
    .map(name => [`/img/${name}.png`, [`img/${name}.png`, 'image/png']]),
  ['/plugins/font/1_MinecraftRegular1.woff', ['plugins/font/1_MinecraftRegular1.woff', 'font/woff']],
  ['/plugins/flickity/flickity.pkgd.js', ['plugins/flickity/flickity.pkgd.js', 'text/javascript; charset=utf-8']],
  ['/plugins/flickity/COPYING.txt', ['plugins/flickity/COPYING.txt', 'text/plain; charset=utf-8']],
  ['/showcase.js', ['showcase.js', 'text/javascript; charset=utf-8']],
  ['/THIRD-PARTY-NOTICES.md', ['THIRD-PARTY-NOTICES.md', 'text/plain; charset=utf-8']],
  ['/source-lcereborn-live.zip', ['source-lcereborn-live.zip', 'application/zip']],
  ['/licenses/neoLegacy-AGPL-3.0.txt', ['licenses/neoLegacy-AGPL-3.0.txt', 'text/plain; charset=utf-8']],
  ...['live-banner', 'matchmaking', 'leaderboards', 'voice-chat', 'friends-in-game', 'minigame-lobby', 'minigame-menu', 'battle', 'tumble', 'glide'].map(name => [`/assets/${name}.png`, [`assets/${name}.png`, 'image/png']]),
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']]
]);
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 10;
const VISIBILITIES = new Set(['public', 'friends', 'friends_of_friends', 'invite_only']);
const LEADERBOARD_COLUMNS = new Map([['traveling', 4], ['mining', 7], ['farming', 6], ['kills', 7]]);

function availableMemoryBytes() {
  try {
    const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    return match ? Number(match[1]) * 1024 : Number.POSITIVE_INFINITY;
  } catch {
    // A missing metric must not make an otherwise healthy primary relay unusable.
    return Number.POSITIVE_INFINITY;
  }
}

function passwordHash(password, salt) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (error, hash) => error ? reject(error) : resolve(hash));
  });
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function cleanName(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_]{3,20}$/.test(value)) fail(400, 'Username must be 3–20 letters, numbers or underscores');
  return value;
}

function cleanPassword(value) {
  if (typeof value !== 'string' || value.length < 10 || Buffer.byteLength(value) > 256) fail(400, 'Password must be 10–256 bytes');
  return value;
}

function routeId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) fail(400, 'Invalid user ID');
  return id;
}

function visibility(value, fallback) {
  const selected = value === undefined ? fallback : value;
  if (!VISIBILITIES.has(selected)) fail(400, 'Invalid visibility');
  return selected;
}

function validateMatchmaking(value) {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Invalid matchmaking data');
  if (value.enabled !== true) return {};
  if (!Number.isInteger(value.mini_game_id) || value.mini_game_id < 1 || value.mini_game_id > 4
      || !Array.isArray(value.filters) || value.filters.length > 2) fail(400, 'Invalid matchmaking data');
  const filters = [];
  const seen = new Set();
  for (const filter of value.filters) {
    if (!filter || !Number.isInteger(filter.id) || filter.id < 0 || filter.id > 1
        || !Number.isInteger(filter.value) || filter.value < 1 || filter.value > 32 || seen.has(filter.id))
      fail(400, 'Invalid matchmaking filter');
    seen.add(filter.id);
    filters.push({ id: filter.id, value: filter.value });
  }
  return { enabled: true, mini_game_id: value.mini_game_id, filters };
}

function publicUser(user, online = false) {
  return { id: user.id, username: user.username, online };
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function readBody(request) {
  return new Promise((done, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) tooLarge = true;
      else if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) return reject(Object.assign(new Error('Request body too large'), { status: 413 }));
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid JSON object');
        done(body);
      }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    request.on('error', reject);
  });
}

function readBinary(request, limit = 512 * 1024) {
  return new Promise((done, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      else if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => tooLarge
      ? reject(Object.assign(new Error('Image is too large'), { status: 413 }))
      : done(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function validatePng(data, kind) {
  const expected = kind === 'skin' ? [64, 64] : [64, 32];
  if (data.length < 24 || data.length > 512 * 1024
      || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      || data.toString('ascii', 12, 16) !== 'IHDR'
      || data.readUInt32BE(16) !== expected[0] || data.readUInt32BE(20) !== expected[1]) {
    fail(400, kind === 'skin' ? 'Skin must be a 64×64 PNG' : 'Cape must be a 64×32 PNG');
  }
}

export function createApp(databasePath = resolve('data/live.db'), options = {}) {
  const networkAdminToken = options.networkAdminToken ?? process.env.LIVE_NETWORK_ADMIN_TOKEN ?? '';
  if (typeof networkAdminToken !== 'string' || (networkAdminToken && networkAdminToken.length < 32))
    throw new Error('LIVE_NETWORK_ADMIN_TOKEN must contain at least 32 characters');
  const networkAdminHash = networkAdminToken ? createHash('sha256').update(networkAdminToken).digest() : null;
  const networkStatus = new NetworkStatus(options.networkStatus);
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  const webOrigins = options.webOrigins || (process.env.LIVE_WEB_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean);
  const trustProxy = options.trustProxy ?? (process.env.LIVE_TRUST_PROXY === '1');
  const rateLimits = options.rateLimits || {
    registration: [configuredLimit('LIVE_RATE_REGISTRATION_IP', 5), 0],
    authorization: [configuredLimit('LIVE_RATE_AUTH_IP', 30), 0],
    rooms: [configuredLimit('LIVE_RATE_ROOMS_IP', 20), configuredLimit('LIVE_RATE_ROOMS_ACCOUNT', 6)],
    achievements: [configuredLimit('LIVE_RATE_ACHIEVEMENTS_IP', 120), configuredLimit('LIVE_RATE_ACHIEVEMENTS_ACCOUNT', 30)],
    tickets: [configuredLimit('LIVE_RATE_TICKETS_IP', 180), configuredLimit('LIVE_RATE_TICKETS_ACCOUNT', 90)],
    writes: [configuredLimit('LIVE_RATE_WRITES_IP', 300), configuredLimit('LIVE_RATE_WRITES_ACCOUNT', 150)],
    leaderboards: [configuredLimit('LIVE_RATE_LEADERBOARDS_IP', 600), configuredLimit('LIVE_RATE_LEADERBOARDS_ACCOUNT', 300)],
    reads: [configuredLimit('LIVE_RATE_READS_IP', 900), configuredLimit('LIVE_RATE_READS_ACCOUNT', 450)]
  };
  const rateLimiter = new RateLimiter(options.rateWindowMs || configuredLimit('LIVE_RATE_WINDOW_MS', 60000),
    configuredLimit('LIVE_RATE_MAX_KEYS', 20000));
  function ratePolicy(route) {
    if (route === 'POST /accounts') return 'registration';
    if (['POST /sessions', 'POST /device/start', 'POST /device/token'].includes(route)) return 'authorization';
    if (route === 'POST /relay/rooms') return 'rooms';
    if (/^POST \/servers\/\d+\/join-ticket$/.test(route) || route === 'POST /join-tickets/consume') return 'tickets';
    if (route === 'PUT /me/achievements') return 'achievements';
    if (/^POST \/leaderboards\/(traveling|mining|farming|kills)$/.test(route) && rateLimits.leaderboards)
      return 'leaderboards';
    if (route.startsWith('GET ')) return 'reads';
    return 'writes';
  }
  function enforceRate(policy, identity, limit) {
    if (!limit) return;
    const retry = rateLimiter.check(policy, identity, limit);
    if (retry) {
      const error = new Error('Too many requests');
      error.status = 429;
      error.retryAfter = Math.max(1, Math.ceil(retry / 1000));
      throw error;
    }
  }
  db.exec(`PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      salt TEXT NOT NULL, password_hash TEXT NOT NULL, last_seen INTEGER NOT NULL DEFAULT 0,
      presence_status TEXT NOT NULL DEFAULT 'launcher', game_activity TEXT NOT NULL DEFAULT '', presence_platform TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS user_cosmetics (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      skin_png BLOB, cape_png BLOB, updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS user_pack_avatars (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      png BLOB NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS friend_requests (
      sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(sender_id, recipient_id), CHECK(sender_id != recipient_id)
    );
    CREATE TABLE IF NOT EXISTS friendships (
      user_a INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_b INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(user_a, user_b), CHECK(user_a < user_b)
    );
    CREATE TABLE IF NOT EXISTS listings (
      owner_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, address TEXT NOT NULL, port INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, relay_room_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'public',
      direct_ticketed INTEGER NOT NULL DEFAULT 0,
      matchmaking_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS game_invites (
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, recipient_id)
    );
    CREATE TABLE IF NOT EXISTS game_members (
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(owner_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS join_tickets (
      token_hash TEXT PRIMARY KEY,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      guest_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS device_authorizations (
      device_hash TEXT PRIMARY KEY,
      user_code TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS leaderboard_scores (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      board TEXT NOT NULL,
      values_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, board)
    );
    CREATE TABLE IF NOT EXISTS user_achievements (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      achievement_id INTEGER NOT NULL,
      first_seen_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, achievement_id)
    );
    CREATE INDEX IF NOT EXISTS idx_friendships_user_b ON friendships(user_b, user_a);
    CREATE INDEX IF NOT EXISTS idx_friend_requests_recipient ON friend_requests(recipient_id, sender_id);
    CREATE INDEX IF NOT EXISTS idx_game_invites_recipient_expiry ON game_invites(recipient_id, expires_at);
    CREATE INDEX IF NOT EXISTS idx_leaderboard_scores_board ON leaderboard_scores(board);`);
  db.exec(`CREATE TABLE IF NOT EXISTS relay_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );`);
  if (!db.prepare('PRAGMA table_info(listings)').all().some(column => column.name === 'relay_room_id')) {
    db.exec('ALTER TABLE listings ADD COLUMN relay_room_id TEXT');
  }
  if (!db.prepare('PRAGMA table_info(listings)').all().some(column => column.name === 'visibility')) {
    db.exec("ALTER TABLE listings ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'");
  }
  if (!db.prepare('PRAGMA table_info(listings)').all().some(column => column.name === 'direct_ticketed')) {
    db.exec('ALTER TABLE listings ADD COLUMN direct_ticketed INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(listings)').all().some(column => column.name === 'matchmaking_json')) {
    db.exec("ALTER TABLE listings ADD COLUMN matchmaking_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!db.prepare('PRAGMA table_info(listings)').all().some(column => column.name === 'relay_node')) {
    db.exec("ALTER TABLE listings ADD COLUMN relay_node TEXT NOT NULL DEFAULT 'primary'");
  }

  const statements = new Map();
  const prepare = sql => {
    const cached = statements.get(sql);
    if (cached) return cached;
    const statement = db.prepare(sql);
    if (statements.size < 128) statements.set(sql, statement);
    return statement;
  };
  const query = (sql, ...params) => prepare(sql).get(...params);
  const all = (sql, ...params) => prepare(sql).all(...params);
  const run = (sql, ...params) => prepare(sql).run(...params);
  for (const [column, definition] of [['presence_status', "TEXT NOT NULL DEFAULT 'launcher'"], ['game_activity', "TEXT NOT NULL DEFAULT ''"], ['presence_platform', "TEXT NOT NULL DEFAULT ''"]]) {
    if (!db.prepare('PRAGMA table_info(users)').all().some(item => item.name === column))
      db.exec(`ALTER TABLE users ADD COLUMN ${column} ${definition}`);
  }
  let p2p;
  const eventClients = new Map();
  const eventTickets = new Map();
  const writeEvent = (userId, kind = 'refresh') => {
    const clients = eventClients.get(userId);
    if (!clients) return;
    const message = `event: update\ndata: ${JSON.stringify({ kind })}\n\n`;
    for (const client of clients) {
      try { client.response.write(message); } catch { client.response.destroy(); }
    }
  };
  const notifyUsers = (userIds, kind = 'refresh') => {
    p2p?.revalidate();
    for (const userId of new Set(userIds)) writeEvent(Number(userId), kind);
  };
  const notifyAll = (kind = 'refresh') => {
    p2p?.revalidate();
    for (const userId of eventClients.keys()) writeEvent(userId, kind);
  };
  const friendIds = userId => all(`SELECT CASE WHEN user_a = ? THEN user_b ELSE user_a END AS id
      FROM friendships WHERE user_a = ? OR user_b = ?`, userId, userId, userId);
  const notifyFriendsAndSelf = (userId, kind = 'refresh') => {
    const friends = friendIds(userId);
    notifyUsers([userId, ...friends.map(friend => friend.id)], kind);
  };
  const presenceStates = new Map(all('SELECT id, last_seen, presence_status, game_activity, presence_platform FROM users')
    .map(user => [Number(user.id), `${user.last_seen >= Date.now() - PRESENCE_MS}:${user.presence_status}:${user.game_activity}:${user.presence_platform}`]));
  const updatePresenceState = (userId, lastSeen, status, activity, platform = '') => {
    const current = lastSeen >= Date.now() - PRESENCE_MS;
    const previous = presenceStates.get(userId);
    const next = `${current}:${status || 'launcher'}:${activity || ''}:${platform}`;
    presenceStates.set(userId, next);
    if (previous !== undefined && previous !== next) notifyFriendsAndSelf(userId);
  };
  const presenceExpiryTimer = setInterval(() => {
    const now = Date.now();
    for (const user of all('SELECT id, last_seen, presence_status, game_activity, presence_platform FROM users'))
      updatePresenceState(Number(user.id), user.last_seen, user.presence_status, user.game_activity, user.presence_platform);
  }, 10000);
  presenceExpiryTimer.unref?.();

  const relay = options.relay ? new Relay({ ...options.relay, authorizeJoin: (ownerId, ticket) => consumeJoinTicket(ownerId, ticket, 'relay'),
    onRoomState: () => notifyAll() }) : null;
  const remoteRelay = options.remoteRelay ? new RemoteRelay(options.remoteRelay) : null;
  const primaryMinimumAvailableBytes = Number.isSafeInteger(options.primaryMinimumAvailableBytes)
    ? Math.max(0, options.primaryMinimumAvailableBytes) : 100 * 1024 * 1024;
  const primaryRecoveryAvailableBytes = Number.isSafeInteger(options.primaryRecoveryAvailableBytes)
    ? Math.max(primaryMinimumAvailableBytes, options.primaryRecoveryAvailableBytes) : 200 * 1024 * 1024;
  const primaryMemoryAvailable = typeof options.primaryMemoryAvailable === 'function'
    ? options.primaryMemoryAvailable : availableMemoryBytes;
  let primaryStandbyMode = query("SELECT value FROM relay_state WHERE key = 'primary_standby_mode'")?.value === '1';
  const setPrimaryStandbyMode = enabled => {
    if (primaryStandbyMode === enabled) return;
    primaryStandbyMode = enabled;
    run(`INSERT INTO relay_state (key, value) VALUES ('primary_standby_mode', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`, enabled ? '1' : '0');
  };
  const relayFor = node => node === remoteRelay?.name ? remoteRelay : relay;
  const endpointForListing = async (listing, unavailableNodes = null) => {
    const backend = relayFor(listing.relay_node);
    if (!backend) return null;
    if (backend === relay) return backend.connectedRoomFor(Number(listing.owner_id));
    if (unavailableNodes?.has(backend)) return null;
    try { return await backend.endpointFor(Number(listing.owner_id)); }
    catch (error) {
      // Relay availability must not hide a separately reachable direct/P2P host.
      // Stop probing a failed node for every other world in the same directory.
      if (error.status !== 404) unavailableNodes?.add(backend);
      return null;
    }
  };
  const listingStates = new Map();
  const listingSweep = async () => {
    const now = Date.now();
    const next = new Map();
    const unavailableNodes = new Set();
    for (const listing of all('SELECT owner_id, updated_at, relay_room_id, relay_node FROM listings')) {
      const relayEndpoint = await endpointForListing(listing, unavailableNodes);
      const available = listing.relay_room_id ? Boolean(relayEndpoint)
        : listing.updated_at > now - LISTING_MS;
      next.set(Number(listing.owner_id), available);
    }
    let changed = next.size !== listingStates.size;
    if (!changed) for (const [ownerId, available] of next) {
      if (listingStates.get(ownerId) !== available) { changed = true; break; }
    }
    listingStates.clear();
    for (const entry of next) listingStates.set(...entry);
    if (changed) notifyAll();
  };
  const listingExpiryTimer = setInterval(() => { void listingSweep(); }, 5000);
  listingExpiryTimer.unref?.();

  function consumeJoinTicket(ownerId, ticket, route = 'direct') {
    if (typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket)) return false;
    const row = query('SELECT guest_id FROM join_tickets WHERE token_hash = ? AND owner_id = ? AND expires_at > ?', tokenHash(ticket), ownerId, Date.now());
    if (!row) return false;
    run('DELETE FROM join_tickets WHERE token_hash = ?', tokenHash(ticket));
    const listing = query('SELECT visibility, updated_at, relay_room_id FROM listings WHERE owner_id = ?', ownerId);
    if (!listing || !canJoin(ownerId, row.guest_id, listing.visibility)) return false;
    if (listing.updated_at <= Date.now() - LISTING_MS && !listing.relay_room_id) return false;
    if (route === 'direct') console.log(JSON.stringify({ time: new Date().toISOString(), component: 'live-api',
      event: 'direct_ticket_consumed', owner_id: ownerId, guest_id: Number(row.guest_id) }));
    return Number(row.guest_id);
  }
  const online = user => user.last_seen >= Date.now() - PRESENCE_MS;
  const presenceInfo = user => ({ online: online(user), presence: online(user) ? user.presence_status : 'offline',
    activity: online(user) ? user.game_activity : '', platform: online(user) ? user.presence_platform : '' });
  const areFriends = (a, b) => Boolean(query('SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ?', Math.min(a, b), Math.max(a, b)));
  function canJoin(ownerId, userId, mode) {
    if (ownerId === userId || mode === 'public') return true;
    if (query('SELECT 1 FROM game_invites WHERE owner_id = ? AND recipient_id = ? AND expires_at > ?', ownerId, userId, Date.now())) return true;
    if (mode === 'invite_only') return false;
    if (areFriends(ownerId, userId)) return true;
    if (mode !== 'friends_of_friends') return false;
    const members = all('SELECT user_id FROM game_members WHERE owner_id = ?', ownerId);
    return members.some(member => areFriends(member.user_id, userId));
  }
  p2p = new P2PSignaling(options.p2p || {}, (ownerId, guestId, host) => {
    // Existing world access remains authoritative even if a client advertises
    // a more permissive P2P capability. Only standalone hosts use lease metadata.
    const listing = query('SELECT visibility FROM listings WHERE owner_id = ?', ownerId);
    return canJoin(ownerId, guestId, listing ? listing.visibility : host.visibility);
  });
  let remoteStats = null;
  let remoteStatsAt = 0;
  let remoteStatsPending = null;
  async function networkView(ownerId = null) {
    const nodes = [];
    if (relay) nodes.push({ node: 'primary', available: true, ...relay.snapshot() });
    if (remoteRelay) {
      if (!remoteStats || Date.now() - remoteStatsAt > 2000) {
        if (!remoteStatsPending) remoteStatsPending = remoteRelay.stats()
          .then(value => ({ node: remoteRelay.name, available: true, ...value }))
          .catch(() => ({ node: remoteRelay.name, available: false }))
          .then(value => { remoteStats = value; remoteStatsAt = Date.now(); return value; })
          .finally(() => { remoteStatsPending = null; });
        await remoteStatsPending;
      }
      nodes.push(remoteStats);
    }
    const view = networkStatus.view(nodes, ownerId);
    const usernames = new Map();
    const username = id => {
      if (id === null || id === undefined) return null;
      if (!usernames.has(id)) usernames.set(id, query('SELECT username FROM users WHERE id = ?', id)?.username ?? null);
      return usernames.get(id);
    };
    for (const record of view.connections) {
      record.owner_username = username(record.owner_id);
      record.guest_username = username(record.guest_id);
    }
    for (const node of view.relay_nodes) if (node.rooms)
      node.rooms = node.rooms.map(room => ({ ...room, owner_username: username(room.owner_id) }));
    return view;
  }
  const loginFailures = new Map();
  const deviceStarts = new Map();

  function requestAddress(request) {
    const remote = request.socket.remoteAddress || 'unknown';
    const localProxy = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (trustProxy && localProxy && typeof request.headers['x-forwarded-for'] === 'string') {
      const candidate = request.headers['x-forwarded-for'].split(',').at(-1).trim();
      if (isIP(candidate)) return candidate;
    }
    return remote;
  }

  function checkLoginLimit(address) {
    const entry = loginFailures.get(address);
    if (entry && entry.until > Date.now() && entry.count >= MAX_LOGIN_FAILURES) fail(429, 'Too many login attempts; try again later');
    if (entry && entry.until <= Date.now()) loginFailures.delete(address);
  }

  function recordLoginFailure(address) {
    const old = loginFailures.get(address);
    const now = Date.now();
    loginFailures.set(address, old && old.until > now
      ? { count: old.count + 1, until: old.until }
      : { count: 1, until: now + LOGIN_WINDOW_MS });
    if (loginFailures.size > 10000) {
      for (const [key, entry] of loginFailures) if (entry.until <= now) loginFailures.delete(key);
    }
  }

  function authenticate(request) {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization || '');
    if (!match) fail(401, 'Bearer token required');
    const hash = tokenHash(match[1]);
    const now = Date.now();
    const user = query(`SELECT users.id, users.username, users.last_seen, users.presence_status, users.game_activity, users.presence_platform,
      sessions.expires_at AS session_expires_at FROM sessions
      JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ? AND sessions.expires_at > ?`, hash, now);
    if (!user) fail(401, 'Invalid or expired session');
    if (user.session_expires_at <= now + SESSION_MS - SESSION_RENEW_INTERVAL_MS)
      run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', now + SESSION_MS, hash);
    return user;
  }

  function respond(response, status, body) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const origin = request.headers.origin;
      if (origin && webOrigins.includes(origin)) {
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('vary', 'Origin');
        response.setHeader('access-control-allow-headers', 'Authorization, Content-Type');
        response.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
      }
      if (request.method === 'OPTIONS') return respond(response, origin && webOrigins.includes(origin) ? 200 : 403, { ok: Boolean(origin && webOrigins.includes(origin)) });
      const readRequest = request.method === 'GET' || request.method === 'HEAD';
      if (readRequest && ['/account/', '/authorize/'].includes(url.pathname)) {
        response.writeHead(308, { location: url.pathname.slice(0, -1) + url.search });
        return response.end();
      }
      if (readRequest && STATIC_FILES.has(url.pathname)) {
        const [file, contentType] = STATIC_FILES.get(url.pathname);
        const data = readFileSync(new URL(`../site/dist/${file}`, import.meta.url));
        response.writeHead(200, { 'content-type': contentType, 'cache-control': contentType.startsWith('text/html') ? 'no-cache' : 'public, max-age=3600' });
        return response.end(request.method === 'HEAD' ? undefined : data);
      }
      const path = url.pathname.startsWith('/v1/') ? url.pathname.slice(3) : url.pathname;
      let route = `${request.method} ${path}`;
      // Cafe nlibcurl in Cemu supports GET and POST. These exact aliases use
      // the same authenticated handlers as the desktop methods.
      if (request.method === 'POST') {
        const removal = /^\/wiiu(\/friends\/requests\/(?:sent\/)?\d+|\/game-invites\/\d+)\/remove$/.exec(path);
        const relayRemoval = /^\/wiiu(\/relay\/rooms\/[a-f0-9]{24})\/remove$/.exec(path);
        if (removal) route = `DELETE ${removal[1]}`;
        else if (relayRemoval) route = `DELETE ${relayRemoval[1]}`;
        else if (path === '/wiiu/me/achievements') route = 'PUT /me/achievements';
      }
      if (route === 'GET /admin/network') {
        if (!networkAdminHash) fail(404, 'Route not found');
        enforceRate('network-admin:ip', requestAddress(request), rateLimits.reads[0]);
        const value = request.headers.authorization || '';
        const supplied = value.startsWith('Bearer ') ? value.slice(7) : '';
        if (!supplied || !timingSafeEqual(createHash('sha256').update(supplied).digest(), networkAdminHash))
          fail(403, 'Forbidden');
        return respond(response, 200, await networkView());
      }
      if (route === 'POST /internal/relay/authorize') {
        const secret = process.env.LIVE_RELAY_AUTH_SECRET || '';
        if (!secret || request.headers['x-live-relay-secret'] !== secret) return respond(response, 403, { error: 'Forbidden' });
        const body = await readBody(request);
        const guestId = consumeJoinTicket(Number(body.owner_id), body.ticket, 'relay');
        return respond(response, guestId ? 200 : 403, guestId ? { guest_id: guestId } : { error: 'Invalid ticket' });
      }
      if (route !== 'GET /health' && route !== 'GET /events') {
        const policy = ratePolicy(route);
        enforceRate(`${policy}:ip`, requestAddress(request), rateLimits[policy][0]);
      }
      if (route === 'GET /events') {
        const ticket = url.searchParams.get('ticket') || '';
        if (!/^[a-f0-9]{64}$/.test(ticket)) return respond(response, 401, { error: 'Event ticket required' });
        const ticketKey = tokenHash(ticket);
        const grant = eventTickets.get(ticketKey);
        eventTickets.delete(ticketKey);
        if (!grant || grant.expiresAt <= Date.now()) return respond(response, 401, { error: 'Event ticket expired' });
        const clients = eventClients.get(grant.userId);
        if (clients && clients.size >= 8) return respond(response, 429, { error: 'Too many live connections' });

        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no'
        });
        response.write('event: ready\ndata: {}\n\n');
        const client = { response, heartbeat: null };
        const connected = clients || new Set();
        connected.add(client);
        eventClients.set(grant.userId, connected);
        client.heartbeat = setInterval(() => {
          if (!response.destroyed && !response.writableEnded) response.write(': keep-alive\n\n');
        }, 20000);
        client.heartbeat.unref?.();
        response.on('close', () => {
          clearInterval(client.heartbeat);
          connected.delete(client);
          if (connected.size === 0) eventClients.delete(grant.userId);
        });
        return;
      }
      if (route === 'GET /health') return respond(response, 200, {
        ok: true, service: 'LCEReborn Live', relay: relay ? 'embedded' : 'disabled',
        online_users: Number(query('SELECT COUNT(*) AS count FROM users WHERE last_seen >= ?', Date.now() - PRESENCE_MS).count)
      });
      if ((request.method === 'GET' || request.method === 'HEAD') && path.startsWith('/discord/head/')) {
        const head = discordHead(path.slice('/discord/head/'.length));
        if (!head) return respond(response, 400, { error: 'Invalid face pixels' });
        response.writeHead(200, { 'content-type': 'image/png', 'content-length': head.length,
          'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
        return response.end(request.method === 'HEAD' ? undefined : head);
      }
      const cosmeticFile = /^\/users\/(\d+)\/(skin|cape|head)$/.exec(path);
      if (request.method === 'GET' && cosmeticFile) {
        const userId = routeId(cosmeticFile[1]);
        const column = cosmeticFile[2] === 'cape' ? 'cape_png' : 'skin_png';
        const item = query(`SELECT ${column} AS data FROM user_cosmetics WHERE user_id = ?`, userId);
        if (!item?.data) fail(404, 'Cosmetic not found');
        const image = cosmeticFile[2] === 'head' ? profileHead(item.data) : item.data;
        response.writeHead(200, {
          'content-type': 'image/png', 'cache-control': 'public, max-age=60',
          'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff'
        });
        return response.end(image);
      }
      if (route === 'POST /accounts') {
        const body = await readBody(request);
        const username = cleanName(body.username);
        const password = cleanPassword(body.password);
        const salt = randomBytes(16).toString('hex');
        const hash = (await passwordHash(password, salt)).toString('hex');
        try {
          const result = run('INSERT INTO users (username, salt, password_hash) VALUES (?, ?, ?)', username, salt, hash);
          return respond(response, 201, { id: Number(result.lastInsertRowid), username });
        } catch (error) {
          if (error.code === 'ERR_SQLITE_ERROR' && error.message.includes('UNIQUE')) fail(409, 'Username already taken');
          throw error;
        }
      }
      if (route === 'POST /sessions') {
        const address = requestAddress(request);
        checkLoginLimit(address);
        const body = await readBody(request);
        const username = cleanName(body.username);
        const password = cleanPassword(body.password);
        const user = query('SELECT * FROM users WHERE username = ?', username);
        const actual = await passwordHash(password, user?.salt || '00000000000000000000000000000000');
        const expected = Buffer.from(user?.password_hash || '00'.repeat(64), 'hex');
        if (!user || !timingSafeEqual(actual, expected)) {
          recordLoginFailure(address);
          fail(401, 'Invalid credentials');
        }
        loginFailures.delete(address);
        const token = randomBytes(32).toString('hex');
        run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', tokenHash(token), user.id, Date.now() + SESSION_MS);
        const lastSeen = Date.now();
        run("UPDATE users SET last_seen = ?, presence_status = 'launcher', game_activity = '', presence_platform = '' WHERE id = ?", lastSeen, user.id);
        updatePresenceState(Number(user.id), lastSeen, 'launcher', '');
        return respond(response, 201, { token, expires_at: new Date(Date.now() + SESSION_MS).toISOString(), user: publicUser(user, true) });
      }
      if (route === 'POST /device/start') {
        const address = requestAddress(request);
        const now = Date.now();
        const previous = deviceStarts.get(address);
        if (previous && previous.until > now && previous.count >= 10) fail(429, 'Too many authorization requests');
        deviceStarts.set(address, previous && previous.until > now ? { count: previous.count + 1, until: previous.until } : { count: 1, until: now + 5 * 60 * 1000 });
        if (deviceStarts.size > 10000) for (const [key, entry] of deviceStarts) if (entry.until <= now) deviceStarts.delete(key);
        run('DELETE FROM device_authorizations WHERE expires_at <= ?', Date.now());
        const deviceCode = randomBytes(32).toString('hex');
        const userCode = randomBytes(6).toString('hex').toUpperCase();
        run('INSERT INTO device_authorizations (device_hash, user_code, expires_at) VALUES (?, ?, ?)', tokenHash(deviceCode), userCode, Date.now() + 5 * 60 * 1000);
        return respond(response, 201, { device_code: deviceCode, user_code: userCode, expires_in: 300, interval: 3 });
      }
      if (route === 'POST /device/token') {
        const body = await readBody(request);
        if (typeof body.device_code !== 'string' || !/^[a-f0-9]{64}$/.test(body.device_code)) fail(400, 'Invalid device code');
        const hash = tokenHash(body.device_code);
        const device = query('SELECT * FROM device_authorizations WHERE device_hash = ? AND expires_at > ?', hash, Date.now());
        if (!device) fail(410, 'Authorization expired');
        if (device.status === 'pending') return respond(response, 202, { status: 'pending' });
        if (device.status === 'denied') { run('DELETE FROM device_authorizations WHERE device_hash = ?', hash); fail(403, 'Authorization denied'); }
        const account = query('SELECT id, username FROM users WHERE id = ?', device.user_id);
        if (!account) fail(410, 'Authorization expired');
        const token = randomBytes(32).toString('hex');
        db.exec('BEGIN');
        try {
          run('DELETE FROM device_authorizations WHERE device_hash = ?', hash);
          run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', tokenHash(token), account.id, Date.now() + SESSION_MS);
          const lastSeen = Date.now();
          run("UPDATE users SET last_seen = ?, presence_status = 'launcher', game_activity = '', presence_platform = '' WHERE id = ?", lastSeen, account.id);
          db.exec('COMMIT');
          updatePresenceState(Number(account.id), lastSeen, 'launcher', '');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        const player_uuid = createHash('sha256').update(`LCEReborn-Live-player-v1:${account.id}`).digest('hex').slice(0, 32);
        return respond(response, 201, { token, player_uuid, user: publicUser(account, true) });
      }
      const user = authenticate(request);
      if (route !== 'GET /events') {
        const policy = ratePolicy(route);
        enforceRate(`${policy}:account`, user.id, rateLimits[policy][1]);
      }
      if (route === 'PUT /p2p/host') {
        const body = await readBody(request);
        p2pFields(body, ['version', 'host_id', 'name', 'visibility', 'matchmaking', 'route_commit'], ['version', 'name']);
        if (body.version !== 1) fail(400, 'Unsupported P2P signaling version');
        if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 64)
          fail(400, 'Server name must be 1–64 characters');
        const mode = visibility(body.visibility, 'friends');
        const matchmaking = validateMatchmaking(body.matchmaking);
        if (matchmaking.enabled && mode !== 'public') fail(400, 'Matchmaking games must be public');
        if (body.route_commit !== undefined && body.route_commit !== 1) fail(400, 'Invalid P2P route commit version');
        const result = p2p.register(user.id, { name: body.name, visibility: mode, matchmaking, routeCommit: body.route_commit === 1 }, body.host_id);
        if (body.host_id === undefined && !query('SELECT 1 FROM listings WHERE owner_id = ?', user.id)) {
          // A standalone generation is a new world, including after lease expiry
          // or API restart. Grants from the previous world must not carry over.
          run('DELETE FROM game_invites WHERE owner_id = ?', user.id);
          run('DELETE FROM game_members WHERE owner_id = ?', user.id);
          run('DELETE FROM join_tickets WHERE owner_id = ?', user.id);
          run('INSERT INTO game_members VALUES (?, ?)', user.id, user.id);
        }
        notifyAll();
        return respond(response, 200, result);
      }
      if (route === 'DELETE /p2p/host') {
        p2p.unregister(user.id, url.searchParams.get('host_id'));
        if (!query('SELECT 1 FROM listings WHERE owner_id = ?', user.id)) {
          run('DELETE FROM game_invites WHERE owner_id = ?', user.id);
          run('DELETE FROM game_members WHERE owner_id = ?', user.id);
          run('DELETE FROM join_tickets WHERE owner_id = ?', user.id);
        }
        notifyAll();
        return respond(response, 200, { ok: true });
      }
      const createP2P = /^POST \/servers\/(\d+)\/p2p$/.exec(route);
      if (createP2P) {
        const body = await readBody(request);
        p2pFields(body, ['version', 'host_id', 'route_commit'], ['version', 'host_id']);
        if (body.version !== 1) fail(400, 'Unsupported P2P signaling version');
        if (body.route_commit !== undefined && body.route_commit !== 1) fail(400, 'Invalid P2P route commit version');
        return respond(response, 201, p2p.create(routeId(createP2P[1]), user.id, body.host_id, body.route_commit === 1));
      }
      const p2pSignals = /^(GET|POST) \/p2p\/([a-f0-9]{32})\/signals$/.exec(route);
      if (p2pSignals && p2pSignals[1] === 'POST') {
        const body = await readBody(request);
        p2pFields(body, ['role', 'messages']);
        return respond(response, 200, p2p.send(p2pSignals[2], user.id, body.role, body.messages));
      }
      if (route === 'GET /p2p/host/offers' || p2pSignals?.[1] === 'GET') {
        const controller = new AbortController();
        const abort = () => controller.abort();
        response.once('close', abort);
        request.once('aborted', abort);
        try {
          const after = p2pCursor(url.searchParams.get('after'));
          const wait = p2pWait(url.searchParams.get('wait'));
          // A session may be revoked while its response is waiting.
          const authorize = () => authenticate(request);
          const result = route === 'GET /p2p/host/offers'
            ? await p2p.offers(user.id, url.searchParams.get('host_id'), after, wait, controller.signal, authorize)
            : await p2p.signals(p2pSignals[2], user.id, url.searchParams.get('role'), after, wait, controller.signal, authorize);
          if (!response.destroyed) return respond(response, 200, result);
          return;
        } finally {
          response.removeListener('close', abort);
          request.removeListener('aborted', abort);
        }
      }
      const cancelP2P = /^DELETE \/p2p\/([a-f0-9]{32})$/.exec(route);
      if (cancelP2P) {
        p2p.cancel(cancelP2P[1], user.id);
        return respond(response, 200, { ok: true });
      }
      const networkReport = /^PUT \/network\/connections\/([a-f0-9]{24}|[a-f0-9]{32})$/.exec(route);
      if (networkReport) {
        const body = await readBody(request);
        const result = networkStatus.report(user.id, networkReport[1], body, {
          isHost: () => Boolean(query('SELECT 1 FROM listings WHERE owner_id = ?', user.id) || p2p.host(user.id)),
          knownGuest: guestId => Boolean(query('SELECT 1 FROM users WHERE id = ?', guestId))
        });
        return respond(response, 200, result);
      }
      if (route === 'GET /servers/mine/connections') return respond(response, 200, await networkView(user.id));
      if (route === 'GET /achievements') {
        return respond(response, 200, { catalog: ACHIEVEMENT_CATALOG, ids: [...ACHIEVEMENT_IDS], source: 'client-reported' });
      }
      if (route === 'PUT /me/achievements') {
        const body = await readBody(request);
        if (body.catalog !== ACHIEVEMENT_CATALOG || !Array.isArray(body.unlocked)
            || body.unlocked.length > ACHIEVEMENT_IDS.size
            || body.unlocked.some(id => !Number.isInteger(id) || !ACHIEVEMENT_IDS.has(id))
            || new Set(body.unlocked).size !== body.unlocked.length
            || Object.keys(body).some(key => !['catalog', 'unlocked'].includes(key)))
          fail(400, 'Invalid achievement snapshot');
        const now = Date.now();
        db.exec('BEGIN');
        let added = 0;
        try {
          for (const id of body.unlocked)
            added += Number(run('INSERT OR IGNORE INTO user_achievements VALUES (?, ?, ?)', user.id, id, now).changes);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        if (added) notifyUsers([user.id], 'achievements');
        return respond(response, 200, { ok: true, added, source: 'client-reported' });
      }
      const userAchievements = /^GET \/users\/(\d+)\/achievements$/.exec(route);
      if (route === 'GET /me/achievements' || userAchievements) {
        const userId = userAchievements ? routeId(userAchievements[1]) : user.id;
        const target = query('SELECT id, username FROM users WHERE id = ?', userId);
        if (!target) fail(404, 'User not found');
        const unlocked = all('SELECT achievement_id AS id, first_seen_at FROM user_achievements WHERE user_id = ? ORDER BY first_seen_at DESC, achievement_id', userId);
        return respond(response, 200, { user: target, catalog: ACHIEVEMENT_CATALOG,
          total: ACHIEVEMENT_IDS.size, unlocked, source: 'client-reported' });
      }
      if (route === 'GET /leaderboards') {
        const board = url.searchParams.get('board') || '';
        const columns = LEADERBOARD_COLUMNS.get(board);
        if (!columns) fail(400, 'Invalid leaderboard board');
        const filter = url.searchParams.get('filter') || 'overall';
        if (!['overall', 'friends', 'mine'].includes(filter)) fail(400, 'Invalid leaderboard filter');
        const start = Number(url.searchParams.get('start') || '1');
        const count = Number(url.searchParams.get('count') || '15');
        if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1 || count > 50)
          fail(400, 'Invalid leaderboard page');
        const friendClause = filter === 'overall' ? '' : filter === 'mine' ? 'AND u.id = ?'
          : 'AND (u.id = ? OR EXISTS (SELECT 1 FROM friendships f WHERE (f.user_a = ? AND f.user_b = u.id) OR (f.user_b = ? AND f.user_a = u.id)))';
        const params = filter === 'mine' ? [board, user.id] : filter === 'friends' ? [board, user.id, user.id, user.id] : [board];
        const scoreOrder = Array.from({ length: columns }, (_, index) =>
          `COALESCE(CAST(json_extract(s.values_json, '$[${index}]') AS INTEGER), 0)`).join(' + ');
        const total = Number(query(`SELECT COUNT(*) AS count FROM leaderboard_scores s JOIN users u ON u.id = s.user_id
          WHERE s.board = ? ${friendClause}`, ...params).count);
        const rows = all(`SELECT u.id, u.username, s.values_json FROM leaderboard_scores s JOIN users u ON u.id = s.user_id
          WHERE s.board = ? ${friendClause} ORDER BY (${scoreOrder}) DESC, u.username COLLATE NOCASE
          LIMIT ? OFFSET ?`, ...params, count, start - 1);
        return respond(response, 200, { board, filter, total, rows: rows.map((row, index) => ({
          rank: start + index, user_id: Number(row.id), username: row.username,
          values: JSON.parse(row.values_json).slice(0, columns)
        })) });
      }
      const leaderboardSubmit = /^POST \/leaderboards\/(traveling|mining|farming|kills)$/.exec(route);
      if (leaderboardSubmit) {
        const board = leaderboardSubmit[1];
        const columns = LEADERBOARD_COLUMNS.get(board);
        const body = await readBody(request);
        if (!Array.isArray(body.values) || body.values.length !== columns
            || body.values.some(value => !Number.isSafeInteger(value) || value < 0 || value > 0xffffffff))
          fail(400, `Provide ${columns} non-negative integer values`);
        const previous = query('SELECT values_json FROM leaderboard_scores WHERE user_id = ? AND board = ?', user.id, board);
        const merged = previous ? JSON.parse(previous.values_json) : Array(columns).fill(0);
        const values = body.values.map((value, index) => Math.max(merged[index] || 0, value));
        if (previous && values.every((value, index) => value === merged[index]))
          return respond(response, 200, { ok: true });
        run(`INSERT INTO leaderboard_scores (user_id, board, values_json, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(user_id, board) DO UPDATE SET values_json = excluded.values_json, updated_at = excluded.updated_at`,
        user.id, board, JSON.stringify(values), Date.now());
        notifyFriendsAndSelf(user.id, 'leaderboards');
        return respond(response, 200, { ok: true });
      }
      if (route === 'POST /events/ticket') {
        const now = Date.now();
        for (const [key, ticket] of eventTickets) if (ticket.expiresAt <= now) eventTickets.delete(key);
        const pending = [...eventTickets.values()].filter(ticket => ticket.userId === user.id).length;
        if ((eventClients.get(user.id)?.size || 0) + pending >= 8) fail(429, 'Too many live connections');
        const ticket = randomBytes(32).toString('hex');
        eventTickets.set(tokenHash(ticket), { userId: user.id, expiresAt: now + 30000 });
        return respond(response, 201, { ticket, expires_in: 30 });
      }
      if (route === 'POST /device/authorize') {
        const body = await readBody(request);
        if (typeof body.user_code !== 'string' || !/^[A-F0-9]{12}$/.test(body.user_code) || typeof body.allow !== 'boolean') fail(400, 'Invalid authorization request');
        const result = run("UPDATE device_authorizations SET status = ?, user_id = ? WHERE user_code = ? AND status = 'pending' AND expires_at > ?", body.allow ? 'approved' : 'denied', user.id, body.user_code, Date.now());
        if (!result.changes) fail(404, 'Authorization request not found or expired');
        return respond(response, 200, { ok: true });
      }
      if (route === 'DELETE /sessions/current') {
        run('DELETE FROM sessions WHERE token_hash = ?', tokenHash(request.headers.authorization.slice(7)));
        if (!query('SELECT 1 FROM sessions WHERE user_id = ? AND expires_at > ?', user.id, Date.now())) {
          run('UPDATE users SET last_seen = 0 WHERE id = ?', user.id);
          updatePresenceState(Number(user.id), 0);
        }
        return respond(response, 200, { ok: true });
      }
      if (route === 'DELETE /sessions') {
        run('DELETE FROM sessions WHERE user_id = ?', user.id);
        run('UPDATE users SET last_seen = 0 WHERE id = ?', user.id);
        updatePresenceState(Number(user.id), 0);
        return respond(response, 200, { ok: true });
      }
      if (route === 'GET /me') return respond(response, 200, { ...publicUser(user, online(user)), ...presenceInfo(user) });
      if (route === 'PUT /me/avatar') {
        if (request.headers['content-type'] !== 'image/png') fail(415, 'Use a PNG image');
        const png = await readBinary(request, 8192);
        if (png.length < 33 || png.toString('hex', 0, 8) !== '89504e470d0a1a0a'
            || png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR'
            || png.readUInt32BE(16) !== 32 || png.readUInt32BE(20) !== 32) fail(400, 'Avatar must be a 32x32 PNG');
        const changed = run(`INSERT INTO user_pack_avatars VALUES (?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET png = excluded.png,
          updated_at = MAX(excluded.updated_at, user_pack_avatars.updated_at + 1)
          WHERE user_pack_avatars.png != excluded.png`, user.id, png, Date.now()).changes;
        if (changed) notifyUsers(friendIds(user.id).map(friend => friend.id));
        return respond(response, 200, { ok: true });
      }
      if (route === 'DELETE /me/avatar') {
        if (run('DELETE FROM user_pack_avatars WHERE user_id = ?', user.id).changes)
          notifyUsers(friendIds(user.id).map(friend => friend.id));
        return respond(response, 200, { ok: true });
      }
      const packAvatar = /^GET \/users\/(\d+)\/avatar$/.exec(route);
      if (packAvatar) {
        const id = routeId(packAvatar[1]);
        if (id !== user.id && !areFriends(user.id, id)) fail(404, 'Avatar not found');
        const avatar = query('SELECT png FROM user_pack_avatars WHERE user_id = ?', id);
        if (!avatar) fail(404, 'Avatar not found');
        response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff' });
        return response.end(avatar.png);
      }
      if (route === 'GET /me/cosmetics') {
        const item = query('SELECT skin_png, cape_png, updated_at FROM user_cosmetics WHERE user_id = ?', user.id);
        return respond(response, 200, {
          user_id: user.id, skin: Boolean(item?.skin_png), cape: Boolean(item?.cape_png), updated_at: item?.updated_at || 0
        });
      }
      const cosmeticUpload = /^PUT \/me\/cosmetics\/(skin|cape)$/.exec(route);
      if (cosmeticUpload) {
        const kind = cosmeticUpload[1];
        const data = await readBinary(request);
        if (request.headers['content-type'] !== 'image/png') fail(415, 'Use a PNG image');
        validatePng(data, kind);
        const column = kind === 'skin' ? 'skin_png' : 'cape_png';
        run(`INSERT INTO user_cosmetics (user_id, ${column}, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at`, user.id, data, Date.now());
        notifyUsers([user.id], 'cosmetics');
        notifyUsers(friendIds(user.id).map(friend => friend.id));
        return respond(response, 200, { ok: true, kind });
      }
      const cosmeticDelete = /^DELETE \/me\/cosmetics\/(skin|cape)$/.exec(route);
      if (cosmeticDelete) {
        const column = cosmeticDelete[1] === 'skin' ? 'skin_png' : 'cape_png';
        run(`UPDATE user_cosmetics SET ${column} = NULL, updated_at = ? WHERE user_id = ?`, Date.now(), user.id);
        notifyUsers([user.id], 'cosmetics');
        notifyUsers(friendIds(user.id).map(friend => friend.id));
        return respond(response, 200, { ok: true });
      }
      if (route === 'PUT /me/password') {
        const body = await readBody(request);
        const currentPassword = cleanPassword(body.current_password);
        const newPassword = cleanPassword(body.new_password);
        const account = query('SELECT salt, password_hash FROM users WHERE id = ?', user.id);
        const actual = await passwordHash(currentPassword, account.salt);
        if (!timingSafeEqual(actual, Buffer.from(account.password_hash, 'hex'))) fail(401, 'Invalid current password');
        const salt = randomBytes(16).toString('hex');
        const hash = (await passwordHash(newPassword, salt)).toString('hex');
        db.exec('BEGIN');
        try {
          run('UPDATE users SET salt = ?, password_hash = ? WHERE id = ?', salt, hash, user.id);
          run('DELETE FROM sessions WHERE user_id = ?', user.id);
          run('UPDATE users SET last_seen = 0 WHERE id = ?', user.id);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        updatePresenceState(Number(user.id), 0);
        return respond(response, 200, { ok: true, signed_out: true });
      }
      if (route === 'POST /presence') {
        const lastSeen = Date.now();
        const body = await readBody(request);
        const status = ['website', 'launcher', 'game', 'minigame'].includes(body.status) ? body.status : 'launcher';
        const consolePresence = user.presence_platform === 'wiiu' || user.presence_platform === 'switch';
        if (status === 'website' && user.presence_status !== 'website' && user.last_seen >= lastSeen - (consolePresence ? PRESENCE_MS : 20000))
          return respond(response, 200, { ok: true, preserved: true });
        const activities = new Set(['world', 'battle', 'tumble', 'glide', 'build']);
        const activity = typeof body.activity === 'string' && activities.has(body.activity) ? body.activity : '';
        const platform = status !== 'website' && (body.platform === 'wiiu' || body.platform === 'switch') ? body.platform : '';
        run('UPDATE users SET last_seen = ?, presence_status = ?, game_activity = ?, presence_platform = ? WHERE id = ?', lastSeen, status, activity, platform, user.id);
        updatePresenceState(Number(user.id), lastSeen, status, activity, platform);
        return respond(response, 200, { ok: true });
      }
      if (route === 'GET /friends') {
        const friends = all(`SELECT u.id, u.username, u.last_seen, u.presence_status, u.game_activity, u.presence_platform,
          c.updated_at AS cosmetics_updated_at,
          a.updated_at AS avatar_updated_at FROM friendships f JOIN users u
          ON u.id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
          LEFT JOIN user_cosmetics c ON c.user_id = u.id
          LEFT JOIN user_pack_avatars a ON a.user_id = u.id
          WHERE f.user_a = ? OR f.user_b = ? ORDER BY u.username`, user.id, user.id, user.id);
        return respond(response, 200, { friends: friends.map(friend => ({
          ...publicUser(friend, online(friend)), ...presenceInfo(friend),
          cosmetics_updated_at: friend.cosmetics_updated_at || 0, avatar_updated_at: friend.avatar_updated_at || 0
        })) });
      }
      if (route === 'GET /users/search') {
        const prefix = url.searchParams.get('q') || '';
        if (!/^[A-Za-z0-9_]{2,20}$/.test(prefix)) fail(400, 'Enter at least 2 valid username characters');
        const matches = all(`SELECT u.id, u.username, c.updated_at AS cosmetics_updated_at FROM users u
          LEFT JOIN user_cosmetics c ON c.user_id = u.id
          WHERE substr(u.username, 1, length(?)) = ? COLLATE NOCASE AND u.id != ?
            AND NOT EXISTS (SELECT 1 FROM friendships f WHERE
              (f.user_a = ? AND f.user_b = u.id) OR (f.user_b = ? AND f.user_a = u.id))
            AND NOT EXISTS (SELECT 1 FROM friend_requests r WHERE
              (r.sender_id = ? AND r.recipient_id = u.id) OR (r.recipient_id = ? AND r.sender_id = u.id))
          ORDER BY u.username COLLATE NOCASE LIMIT 3`, prefix, prefix, user.id, user.id, user.id, user.id, user.id);
        return respond(response, 200, { users: matches.map(match => ({
          id: Number(match.id), username: match.username, cosmetics_updated_at: match.cosmetics_updated_at || 0
        })) });
      }
      if (route === 'GET /friends/requests') {
        const incoming = all(`SELECT u.id, u.username FROM friend_requests r JOIN users u ON u.id = r.sender_id
          WHERE r.recipient_id = ? ORDER BY u.username`, user.id);
        return respond(response, 200, { incoming });
      }
      if (route === 'GET /friends/requests/sent') {
        const sent = all(`SELECT u.id, u.username FROM friend_requests r JOIN users u ON u.id = r.recipient_id
          WHERE r.sender_id = ? ORDER BY u.username`, user.id);
        return respond(response, 200, { sent });
      }
      if (route === 'POST /friends/requests') {
        const body = await readBody(request);
        const target = query('SELECT id FROM users WHERE username = ?', cleanName(body.username));
        if (!target) fail(404, 'User not found');
        if (target.id === user.id) fail(400, 'Cannot add yourself');
        const a = Math.min(user.id, target.id), b = Math.max(user.id, target.id);
        if (query('SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ?', a, b)) fail(409, 'Already friends');
        if (query('SELECT 1 FROM friend_requests WHERE sender_id = ? AND recipient_id = ?', target.id, user.id)) fail(409, 'Accept the incoming request');
        if (query('SELECT 1 FROM friend_requests WHERE sender_id = ? AND recipient_id = ?', user.id, target.id)) fail(409, 'Request already sent');
        run('INSERT INTO friend_requests VALUES (?, ?)', user.id, target.id);
        notifyUsers([user.id, target.id]);
        return respond(response, 201, { ok: true });
      }
      const accept = /^POST \/friends\/requests\/(\d+)\/accept$/.exec(route);
      if (accept) {
        const sender = routeId(accept[1]);
        if (!query('SELECT 1 FROM friend_requests WHERE sender_id = ? AND recipient_id = ?', sender, user.id)) fail(404, 'Request not found');
        db.exec('BEGIN');
        try {
          run('INSERT OR IGNORE INTO friendships VALUES (?, ?)', Math.min(sender, user.id), Math.max(sender, user.id));
          run('DELETE FROM friend_requests WHERE (sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)', sender, user.id, user.id, sender);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        notifyUsers([user.id, sender]);
        return respond(response, 200, { ok: true });
      }
      const reject = /^DELETE \/friends\/requests\/(\d+)$/.exec(route);
      if (reject) {
        const sender = routeId(reject[1]);
        const result = run('DELETE FROM friend_requests WHERE sender_id = ? AND recipient_id = ?', sender, user.id);
        if (!result.changes) fail(404, 'Request not found');
        notifyUsers([user.id, sender]);
        return respond(response, 200, { ok: true });
      }
      const cancel = /^DELETE \/friends\/requests\/sent\/(\d+)$/.exec(route);
      if (cancel) {
        const recipient = routeId(cancel[1]);
        const result = run('DELETE FROM friend_requests WHERE sender_id = ? AND recipient_id = ?', user.id, recipient);
        if (!result.changes) fail(404, 'Request not found');
        notifyUsers([user.id, recipient]);
        return respond(response, 200, { ok: true });
      }
      const unfriend = /^DELETE \/friends\/(\d+)$/.exec(route);
      if (unfriend) {
        const other = routeId(unfriend[1]);
        const result = run('DELETE FROM friendships WHERE user_a = ? AND user_b = ?', Math.min(user.id, other), Math.max(user.id, other));
        if (!result.changes) fail(404, 'Friend not found');
        run('DELETE FROM game_invites WHERE (owner_id = ? AND recipient_id = ?) OR (owner_id = ? AND recipient_id = ?)', user.id, other, other, user.id);
        notifyUsers([user.id, other]);
        return respond(response, 200, { ok: true });
      }
      if (route === 'GET /servers') {
        const rows = all(`SELECT l.owner_id, l.name, l.address, l.port, l.updated_at, l.relay_room_id, l.relay_node, l.visibility, l.direct_ticketed, l.matchmaking_json, u.username AS owner
          FROM listings l JOIN users u ON u.id = l.owner_id ORDER BY l.updated_at DESC`);
        const servers = [];
        const unavailableNodes = new Set();
        const p2pHosts = new Map(p2p.listHosts().map(host => [host.ownerId, host]));
        for (const row of rows) {
          const { owner_id, relay_room_id, relay_node, matchmaking_json, ...listing } = row;
          const p2pHost = p2pHosts.get(Number(owner_id));
          p2pHosts.delete(Number(owner_id));
          if (!canJoin(owner_id, user.id, row.visibility)) continue;
          const relayEndpoint = await endpointForListing(row, unavailableNodes);
          if (relay_room_id && !relayEndpoint && !p2pHost) continue;
          if (row.updated_at <= Date.now() - LISTING_MS && !relayEndpoint && !p2pHost) continue;
          const isRelay = Boolean(relay_room_id);
          let matchmaking = {};
          try { matchmaking = JSON.parse(matchmaking_json || '{}'); } catch {}
          const direct = !isRelay && (row.updated_at > Date.now() - LISTING_MS || relayEndpoint)
            ? { address: row.address, port: row.port } : null;
          servers.push({ owner_id, ...listing, matchmaking, direct, relay: relayEndpoint,
            ...(p2pHost ? { p2p: { version: 1, host_id: p2pHost.hostId, ...(p2pHost.routeCommit ? { route_commit: 1 } : {}) } } : {}) });
        }
        for (const [ownerId, host] of p2pHosts) {
          if (!canJoin(ownerId, user.id, host.visibility)) continue;
          const owner = query('SELECT username FROM users WHERE id = ?', ownerId);
          if (!owner) continue;
          servers.push({ owner_id: ownerId, owner: owner.username, name: host.name, visibility: host.visibility,
            address: null, port: null, updated_at: host.updatedAt, direct_ticketed: 0,
            matchmaking: host.matchmaking, direct: null, relay: null, p2p: { version: 1, host_id: host.hostId, ...(host.routeCommit ? { route_commit: 1 } : {}) } });
        }
        return respond(response, 200, { servers });
      }
      if (route === 'GET /game-invites') {
        const rows = all(`SELECT i.owner_id, u.username AS owner, l.name, l.owner_id AS listing_owner, i.expires_at
          FROM game_invites i JOIN users u ON u.id = i.owner_id
          LEFT JOIN listings l ON l.owner_id = i.owner_id
          WHERE i.recipient_id = ? AND i.expires_at > ? ORDER BY i.expires_at DESC`, user.id, Date.now());
        const invitations = [];
        for (const { listing_owner, ...invitation } of rows) {
          if (listing_owner === null) {
            const host = p2p.host(invitation.owner_id);
            if (!host) continue;
            invitation.name = host.name;
          }
          invitations.push(invitation);
        }
        return respond(response, 200, { invitations });
      }
      const dismissInvite = /^DELETE \/game-invites\/(\d+)$/.exec(route);
      if (dismissInvite) {
        const ownerId = routeId(dismissInvite[1]);
        const result = run('DELETE FROM game_invites WHERE owner_id = ? AND recipient_id = ?', ownerId, user.id);
        if (!result.changes) fail(404, 'Invitation not found');
        notifyUsers([ownerId, user.id]);
        return respond(response, 200, { ok: true });
      }
      const joinTicket = /^POST \/servers\/(\d+)\/join-ticket$/.exec(route);
      if (joinTicket) {
        const ownerId = routeId(joinTicket[1]);
        const listing = query('SELECT visibility, updated_at, relay_room_id, relay_node, owner_id FROM listings WHERE owner_id = ?', ownerId);
        if (!listing || !canJoin(ownerId, user.id, listing.visibility)) fail(404, 'Game not found');
        const liveRelay = await endpointForListing(listing);
        if (listing.updated_at <= Date.now() - LISTING_MS && !liveRelay) fail(404, 'Game not available');
        if (listing.relay_room_id && !liveRelay) fail(404, 'Game not available');
        const ticket = randomBytes(32).toString('hex');
        const expiresAt = Date.now() + 30 * 1000;
        run('DELETE FROM join_tickets WHERE expires_at <= ?', Date.now());
        run('INSERT INTO join_tickets VALUES (?, ?, ?, ?)', tokenHash(ticket), ownerId, user.id, expiresAt);
        return respond(response, 201, { ticket, expires_at: new Date(expiresAt).toISOString() });
      }
      if (route === 'POST /join-tickets/consume') {
        const body = await readBody(request);
        const guestId = consumeJoinTicket(user.id, body.ticket);
        if (!guestId) fail(403, 'Invalid or expired join ticket');
        return respond(response, 200, { ok: true, guest_id: guestId });
      }
      if (route === 'POST /servers/mine/invites') {
        const listing = query('SELECT 1 FROM listings WHERE owner_id = ?', user.id);
        if (!listing && !p2p.host(user.id)) fail(404, 'Host a game before inviting friends');
        const body = await readBody(request);
        const target = query('SELECT id FROM users WHERE username = ?', cleanName(body.username));
        if (!target || !areFriends(user.id, target.id)) fail(404, 'Friend not found');
        const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
        run(`INSERT INTO game_invites VALUES (?, ?, ?) ON CONFLICT(owner_id, recipient_id)
          DO UPDATE SET expires_at = excluded.expires_at`, user.id, target.id, expiresAt);
        notifyUsers([user.id, target.id]);
        return respond(response, 201, { ok: true, expires_at: new Date(expiresAt).toISOString() });
      }
      if (route === 'PUT /servers/mine/members') {
        if (!query('SELECT 1 FROM listings WHERE owner_id = ?', user.id) && !p2p.host(user.id)) fail(404, 'Game not found');
        const body = await readBody(request);
        if (!Array.isArray(body.user_ids) || body.user_ids.length > 7 || body.user_ids.some(id => !Number.isSafeInteger(id) || id < 1 || id === user.id)
            || new Set(body.user_ids).size !== body.user_ids.length) fail(400, 'Provide up to seven distinct player IDs');
        for (const id of body.user_ids) if (!query('SELECT 1 FROM users WHERE id = ?', id)) fail(400, 'Unknown player ID');
        db.exec('BEGIN');
        try {
          run('DELETE FROM game_members WHERE owner_id = ?', user.id);
          run('INSERT INTO game_members VALUES (?, ?)', user.id, user.id);
          for (const id of body.user_ids) run('INSERT INTO game_members VALUES (?, ?)', user.id, id);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        notifyAll();
        return respond(response, 200, { ok: true });
      }
      const cancelInvite = /^DELETE \/servers\/mine\/invites\/(\d+)$/.exec(route);
      if (cancelInvite) {
        const recipientId = routeId(cancelInvite[1]);
        const result = run('DELETE FROM game_invites WHERE owner_id = ? AND recipient_id = ?', user.id, recipientId);
        if (!result.changes) fail(404, 'Invitation not found');
        notifyUsers([user.id, recipientId]);
        return respond(response, 200, { ok: true });
      }
      if (route === 'PUT /servers/mine') {
        const body = await readBody(request);
        if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 64) fail(400, 'Server name must be 1–64 characters');
        if (typeof body.address !== 'string' || !/^[a-zA-Z0-9.:[\]-]{1,255}$/.test(body.address)) fail(400, 'Invalid server address');
        if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) fail(400, 'Invalid port');
        const mode = visibility(body.visibility, 'public');
        const matchmaking = validateMatchmaking(body.matchmaking);
        if (matchmaking.enabled && mode !== 'public') fail(400, 'Matchmaking games must be public');
        if (body.ticketed !== undefined && typeof body.ticketed !== 'boolean') fail(400, 'ticketed must be boolean');
        if (mode !== 'public' && body.ticketed !== true) fail(400, 'Private direct games require ticket verification');
        const isNew = !query('SELECT 1 FROM listings WHERE owner_id = ?', user.id);
        run(`INSERT INTO listings (owner_id, name, address, port, updated_at, relay_room_id, visibility, direct_ticketed, matchmaking_json) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
          ON CONFLICT(owner_id) DO UPDATE SET name = excluded.name, address = excluded.address,
          port = excluded.port, updated_at = excluded.updated_at, relay_room_id = NULL,
          visibility = excluded.visibility, direct_ticketed = excluded.direct_ticketed, matchmaking_json = excluded.matchmaking_json`, user.id, body.name, body.address, body.port, Date.now(), mode, body.ticketed ? 1 : 0, JSON.stringify(matchmaking));
        if (isNew) run('INSERT OR IGNORE INTO game_members VALUES (?, ?)', user.id, user.id);
        notifyAll();
        return respond(response, 200, { ok: true });
      }
      if (route === 'DELETE /servers/mine') {
        p2p.removeHost(user.id);
        run('DELETE FROM listings WHERE owner_id = ?', user.id);
        run('DELETE FROM game_invites WHERE owner_id = ?', user.id);
        run('DELETE FROM game_members WHERE owner_id = ?', user.id);
        run('DELETE FROM join_tickets WHERE owner_id = ?', user.id);
        notifyAll();
        return respond(response, 200, { ok: true });
      }
      if (route === 'POST /relay/rooms') {
        if (!relay && !remoteRelay) fail(503, 'Relay is disabled');
        const body = await readBody(request);
        if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 64) fail(400, 'Server name must be 1–64 characters');
        const mode = visibility(body.visibility, 'friends');
        const matchmaking = validateMatchmaking(body.matchmaking);
        if (matchmaking.enabled && mode !== 'public') fail(400, 'Matchmaking games must be public');
        // Rooms are never migrated: this choice applies only to this new room.
        const availableBytes = primaryMemoryAvailable();
        if (remoteRelay && availableBytes < primaryMinimumAvailableBytes) setPrimaryStandbyMode(true);
        else if (primaryStandbyMode && availableBytes >= primaryRecoveryAvailableBytes) setPrimaryStandbyMode(false);
        const usePrimary = relay && (!remoteRelay || !primaryStandbyMode);
        const backend = usePrimary ? relay : remoteRelay;
        if (!backend) fail(503, 'No relay node is available');
        const room = await backend.createRoom(user.id);
        const relayNode = usePrimary ? 'primary' : remoteRelay.name;
        console.log(JSON.stringify({ time: new Date().toISOString(), component: 'live-api', event: 'world_published',
          room_id: room.id, owner_id: user.id, owner: user.username, name: body.name, visibility: mode,
          relay_node: relayNode, primary_available_bytes: availableBytes, primary_standby_mode: primaryStandbyMode }));
        run('DELETE FROM game_invites WHERE owner_id = ?', user.id);
        run('DELETE FROM game_members WHERE owner_id = ?', user.id);
        run('DELETE FROM join_tickets WHERE owner_id = ?', user.id);
        run('INSERT INTO game_members VALUES (?, ?)', user.id, user.id);
        run(`INSERT INTO listings (owner_id, name, address, port, updated_at, relay_room_id, relay_node, visibility, direct_ticketed, matchmaking_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
          ON CONFLICT(owner_id) DO UPDATE SET name = excluded.name, address = excluded.address,
          port = excluded.port, updated_at = excluded.updated_at, relay_room_id = excluded.relay_room_id,
          relay_node = excluded.relay_node, visibility = excluded.visibility, direct_ticketed = 0, matchmaking_json = excluded.matchmaking_json`, user.id, body.name, room.address, room.port, Date.now(), room.id, relayNode, mode, JSON.stringify(matchmaking));
        notifyAll();
        return respond(response, 201, room);
      }
      const relayListing = /^PUT \/relay\/rooms\/([a-f0-9]{24})\/listing$/.exec(route);
      if (relayListing) {
        const current = query('SELECT relay_node FROM listings WHERE owner_id = ? AND relay_room_id = ?', user.id, relayListing[1]);
        const backend = current && relayFor(current.relay_node);
        if (!backend) fail(404, 'Relay room not found');
        const room = backend === relay ? relay.rooms.get(relayListing[1]) : await backend.room(relayListing[1]);
        if (!room || Number(room.ownerId ?? room.owner_id) !== user.id) fail(404, 'Relay room not found');
        const body = await readBody(request);
        if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 64) fail(400, 'Server name must be 1–64 characters');
        const mode = visibility(body.visibility, 'friends');
        const matchmaking = validateMatchmaking(body.matchmaking);
        if (matchmaking.enabled && mode !== 'public') fail(400, 'Matchmaking games must be public');
        run(`INSERT INTO listings (owner_id, name, address, port, updated_at, relay_room_id, relay_node, visibility, direct_ticketed, matchmaking_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
          ON CONFLICT(owner_id) DO UPDATE SET name = excluded.name, address = excluded.address,
          port = excluded.port, updated_at = excluded.updated_at, relay_room_id = excluded.relay_room_id,
          relay_node = excluded.relay_node, visibility = excluded.visibility, direct_ticketed = 0, matchmaking_json = excluded.matchmaking_json`,
          user.id, body.name, room.address || relay.publicHost, room.port, Date.now(), room.id, current.relay_node, mode, JSON.stringify(matchmaking));
        notifyAll();
        return respond(response, 200, { ok: true });
      }
      const removeRoom = /^DELETE \/relay\/rooms\/([a-f0-9]{24})$/.exec(route);
      if (removeRoom) {
        const current = query('SELECT relay_node FROM listings WHERE owner_id = ? AND relay_room_id = ?', user.id, removeRoom[1]);
        const backend = current ? relayFor(current.relay_node)
          : (relay?.rooms.has(removeRoom[1]) ? relay : remoteRelay);
        if (!backend) fail(404, 'Relay room not found');
        const room = backend === relay ? relay.rooms.get(removeRoom[1]) : await backend.room(removeRoom[1]);
        if (!room || Number(room.ownerId ?? room.owner_id) !== user.id || !await backend.removeRoom(removeRoom[1], user.id)) fail(404, 'Relay room not found');
        const deleted = run('DELETE FROM listings WHERE owner_id = ? AND relay_room_id = ?', user.id, room.id);
        if (deleted.changes) {
          p2p.removeHost(user.id);
          run('DELETE FROM game_invites WHERE owner_id = ?', user.id);
          run('DELETE FROM game_members WHERE owner_id = ?', user.id);
          run('DELETE FROM join_tickets WHERE owner_id = ?', user.id);
        }
        notifyAll();
        return respond(response, 200, { ok: true });
      }
      fail(404, 'Route not found');
    } catch (error) {
      if (error.retryAfter && !response.headersSent) response.setHeader('retry-after', String(error.retryAfter));
      if (!response.writableEnded && !response.destroyed) respond(response, error.status || 500, { error: error.status ? error.message : 'Internal server error' });
      if (!error.status) console.error(error);
    }
  });
  server.relay = relay;
  server.p2p = p2p;
  server.networkStatus = networkStatus;
  const closeServer = server.close;
  server.close = function (...args) {
    // Release long polls before http.Server waits for active requests to finish.
    p2p.close();
    return closeServer.apply(this, args);
  };
  server.on('close', () => {
    p2p.close();
    networkStatus.close();
    clearInterval(presenceExpiryTimer);
    clearInterval(listingExpiryTimer);
    for (const clients of eventClients.values()) for (const client of clients) {
      clearInterval(client.heartbeat);
      client.response.end();
    }
    eventClients.clear();
    eventTickets.clear();
    db.close();
    if (relay) void relay.shutdown();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const host = process.env.LIVE_HOST || '127.0.0.1';
  const port = Number(process.env.LIVE_PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('LIVE_PORT must be 1–65535');
  const relayBind = process.env.LIVE_RELAY_BIND || host;
  const hasRelayTls = Boolean(process.env.LIVE_RELAY_TLS_CERT && process.env.LIVE_RELAY_TLS_KEY);
  if (process.env.LIVE_RELAY_ENABLED === '1' && !['127.0.0.1', '::1', 'localhost'].includes(relayBind)
      && !hasRelayTls && process.env.LIVE_ALLOW_INSECURE_RELAY !== '1') {
    throw new Error('Public relay requires LIVE_RELAY_TLS_CERT and LIVE_RELAY_TLS_KEY');
  }
  const app = createApp(resolve(process.env.LIVE_DB || 'data/live.db'), {
    relay: process.env.LIVE_RELAY_ENABLED === '1' ? {
      bind: relayBind,
      publicHost: process.env.LIVE_RELAY_PUBLIC_HOST || host,
      controlPort: Number(process.env.LIVE_RELAY_CONTROL_PORT || 8081),
      firstPort: Number(process.env.LIVE_RELAY_FIRST_PORT || 30000),
      lastPort: Number(process.env.LIVE_RELAY_LAST_PORT || 30099),
      maxRooms: configuredLimit('LIVE_RELAY_MAX_ROOMS', 32),
      maxConnections: configuredLimit('LIVE_RELAY_MAX_CONNECTIONS', 256),
      maxPendingJoins: configuredLimit('LIVE_RELAY_MAX_PENDING_JOINS', 64),
      maxBytesPerSecond: configuredLimit('LIVE_RELAY_MAX_BYTES_PER_SECOND', 16 * 1024 * 1024),
      tlsOptions: hasRelayTls
        ? { cert: readFileSync(process.env.LIVE_RELAY_TLS_CERT), key: readFileSync(process.env.LIVE_RELAY_TLS_KEY) }
        : null
    } : null,
    remoteRelay: process.env.LIVE_REMOTE_RELAY_TWO_URL && process.env.LIVE_REMOTE_RELAY_TWO_SECRET ? {
      name: process.env.LIVE_REMOTE_RELAY_TWO_NAME || 'relaytwo',
      url: process.env.LIVE_REMOTE_RELAY_TWO_URL,
      secret: process.env.LIVE_REMOTE_RELAY_TWO_SECRET
    } : null,
    primaryMinimumAvailableBytes: configuredLimit('LIVE_RELAY_PRIMARY_MIN_AVAILABLE_MB', 100) * 1024 * 1024,
    primaryRecoveryAvailableBytes: configuredLimit('LIVE_RELAY_PRIMARY_RECOVER_MB', 200) * 1024 * 1024
  });
  (app.relay ? app.relay.ready : Promise.resolve()).then(() => app.listen(port, host, () => {
    console.log(`LCEReborn Live listening on http://${host}:${port}`);
  })).catch(error => { console.error('Relay startup failed:', error); process.exitCode = 1; });
}
