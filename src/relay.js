import net from 'node:net';
import tls from 'node:tls';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

const HANDSHAKE_LIMIT = 1024;
const HANDSHAKE_MS = 8000;
const JOIN_MS = 10000;
const MAX_PLAYERS_PER_ROOM = 16;

const hash = value => createHash('sha256').update(value).digest();
const audit = (event, fields) => console.log(JSON.stringify({ time: new Date().toISOString(), component: 'relay', event, ...fields }));

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

function readHandshake(socket, callback) {
  let buffer = Buffer.alloc(0);
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
  function data(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    const newline = buffer.indexOf(10);
    if ((newline < 0 && buffer.length > HANDSHAKE_LIMIT) || newline > HANDSHAKE_LIMIT) return socket.destroy();
    if (newline < 0) return;
    clearTimeout(timer);
    socket.removeListener('data', data);
    try {
      const hello = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
      const rest = buffer.subarray(newline + 1);
      callback(hello, rest);
    } catch { socket.destroy(); }
  }
  socket.on('data', data);
  socket.once('close', () => clearTimeout(timer));
}

export class Relay {
  constructor({ bind = '127.0.0.1', publicHost = '127.0.0.1', controlPort = 8081, firstPort = 30000, lastPort = 30099,
    maxRooms = 32, maxConnections = 256, maxPendingJoins = 64, maxBytesPerSecond = 16 * 1024 * 1024,
    authorizeJoin = () => false, onRoomState = () => {}, tlsOptions = null } = {}) {
    this.bind = bind;
    this.publicHost = publicHost;
    this.controlPort = controlPort;
    this.firstPort = firstPort;
    this.lastPort = lastPort;
    this.authorizeJoin = authorizeJoin;
    this.onRoomState = onRoomState;
    this.tlsOptions = tlsOptions;
    this.maxRooms = maxRooms;
    this.maxConnections = maxConnections;
    this.maxPendingJoins = maxPendingJoins;
    this.maxBytesPerSecond = maxBytesPerSecond;
    this.bandwidthTokens = maxBytesPerSecond * 2;
    this.bandwidthUpdated = Date.now();
    this.activeSockets = new Set();
    this.rooms = new Map();
    this.closedPlayers = new Map();
    this.creatingRooms = 0;
    this.control = this.createServer(socket => this.handleControl(socket));
    this.control.on('tlsClientError', () => {});
    this.control.maxConnections = 128;
    this.ready = listen(this.control, controlPort, bind).then(port => { this.controlPort = port; });
    this.statsTimer = setInterval(() => {
      audit('load', { rooms: this.rooms.size, connections: this.activeSockets.size,
        hosts: [...this.rooms.values()].filter(room => room.host && !room.host.destroyed).length,
        players: [...this.rooms.values()].reduce((count, room) => count + [...room.players.values()].filter(player => player.connected).length, 0),
        room_stats: [...this.rooms.values()].map(room => ({ room_id: room.id, owner_id: room.ownerId, port: room.port,
          host_connected: Boolean(room.host && !room.host.destroyed),
          players: [...room.players.values()].filter(player => player.connected).length,
          bytes_up: room.bytesUp, bytes_down: room.bytesDown })) });
    }, 60000);
    this.statsTimer.unref?.();
  }

  createServer(handler) {
    const server = this.tlsOptions ? tls.createServer({ ...this.tlsOptions, handshakeTimeout: HANDSHAKE_MS }) : net.createServer();
    server.on('connection', socket => {
      if (this.activeSockets.size >= this.maxConnections) {
        audit('connection_limit', { connections: this.activeSockets.size });
        socket.destroy();
        return;
      }
      this.activeSockets.add(socket);
      socket.once('close', () => this.activeSockets.delete(socket));
    });
    const admitted = socket => {
      if (socket.destroyed) return;
      socket.on('data', chunk => {
        const now = Date.now();
        this.bandwidthTokens = Math.min(this.maxBytesPerSecond * 2,
          this.bandwidthTokens + Math.max(0, now - this.bandwidthUpdated) * this.maxBytesPerSecond / 1000);
        this.bandwidthUpdated = now;
        if (chunk.length > this.bandwidthTokens) {
          audit('bandwidth_limit', { connections: this.activeSockets.size });
          socket.destroy();
        } else this.bandwidthTokens -= chunk.length;
      });
      handler(socket);
    };
    server.on(this.tlsOptions ? 'secureConnection' : 'connection', admitted);
    return server;
  }

  async createRoom(ownerId) {
    await this.ready;
    for (const room of this.rooms.values()) {
      if (room.ownerId === ownerId) await this.removeRoom(room.id, ownerId);
    }
    if (this.rooms.size + this.creatingRooms >= this.maxRooms) {
      audit('room_limit', { rooms: this.rooms.size, creating: this.creatingRooms, owner_id: ownerId });
      throw Object.assign(new Error('Relay room capacity reached'), { status: 503 });
    }
    ++this.creatingRooms;
    const id = randomBytes(12).toString('hex');
    const secret = randomBytes(32).toString('hex');
    const room = { id, ownerId, secretHash: hash(secret), host: null, pending: new Map(), sockets: new Set(), players: new Map(), bytesUp: 0, bytesDown: 0, startedAt: Date.now() };
    room.game = this.createServer(socket => this.handleJoin(room, socket));
    room.game.on('tlsClientError', () => {});
    room.game.maxConnections = 1 + MAX_PLAYERS_PER_ROOM * 2;
    try {
      let lastError;
      for (let port = this.firstPort; port <= this.lastPort; port++) {
        try {
          room.port = await listen(room.game, port, this.bind);
          break;
        } catch (error) {
          lastError = error;
          if (error.code !== 'EADDRINUSE') throw error;
        }
      }
      if (!room.port) throw Object.assign(new Error('No relay ports available'), { status: 503, cause: lastError });
      this.rooms.set(id, room);
      audit('room_created', { room_id: id, owner_id: ownerId, port: room.port, rooms: this.rooms.size });
      return { id, secret, address: this.publicHost, port: room.port, control_port: this.controlPort, tls: Boolean(this.tlsOptions) };
    } finally {
      --this.creatingRooms;
    }
  }

  connectedRoomFor(ownerId) {
    for (const room of this.rooms.values()) {
      if (room.ownerId === ownerId && room.host && !room.host.destroyed) {
        return { address: this.publicHost, port: room.port, ...(this.tlsOptions ? { tls: true } : {}) };
      }
    }
    return null;
  }

  snapshot() {
    const now = Date.now();
    for (const [id, record] of this.closedPlayers) if (now - record.reported_at > 300000) this.closedPlayers.delete(id);
    const connections = [...this.closedPlayers.values()];
    const rooms = [];
    for (const room of this.rooms.values()) {
      rooms.push({ room_id: room.id, owner_id: room.ownerId, started_at: room.startedAt,
        host_connected: Boolean(room.host && !room.host.destroyed),
        players: [...room.players.values()].filter(player => player.connected).length,
        bytes_up: room.bytesUp, bytes_down: room.bytesDown });
      for (const [id, player] of room.players) if (player.connected)
        connections.push(this.playerStatus(room, id, player, 'connected', now));
    }
    return { observed_at: now, rooms, connections };
  }

  playerStatus(room, id, player, state, now = Date.now()) {
    return { connection_id: id, room_id: room.id, owner_id: room.ownerId, guest_id: player.guestId,
      route: 'relay', state, started_at: player.startedAt, reported_at: now,
      purpose: player.purpose || 'unknown',
      bytes_up: player.bytesUp, bytes_down: player.bytesDown, source: 'relay_observed',
      ...(player.fallbackReason ? { fallback_reason: player.fallbackReason } : {}) };
  }

  handleControl(socket) {
    socket.setNoDelay(true);
    readHandshake(socket, async (hello, rest) => {
      const room = hello && typeof hello.room === 'string' ? this.rooms.get(hello.room) : null;
      if (!room || typeof hello.secret !== 'string' || !/^[a-f0-9]{64}$/.test(hello.secret)
          || !timingSafeEqual(hash(hello.secret), room.secretHash)) return socket.destroy();
      if (hello.role === 'host') {
        if (room.host) room.host.destroy();
        room.host = socket;
        room.sockets.add(socket);
        audit('host_connected', { room_id: room.id, owner_id: room.ownerId, players: room.players.size });
        this.onRoomState(room.ownerId);
        socket.once('close', () => {
          room.sockets.delete(socket);
          if (room.host === socket) {
            room.host = null;
            audit('host_disconnected', { room_id: room.id, owner_id: room.ownerId, players: room.players.size });
            this.onRoomState(room.ownerId);
          }
        });
        socket.write('{"type":"ready"}\n');
      } else if (hello.role === 'data' && typeof hello.join === 'string') {
        const pending = room.pending.get(hello.join);
        if (!pending || room.host === null) return socket.destroy();
        room.pending.delete(hello.join);
        clearTimeout(pending.timer);
        const client = pending.socket;
        const player = room.players.get(hello.join);
        if (player) {
          player.connected = true;
          player.startedAt = Date.now();
          audit('player_connected', { room_id: room.id, owner_id: room.ownerId, guest_id: player.guestId,
            players: [...room.players.values()].filter(entry => entry.connected).length });
          client.on('data', chunk => { player.bytesUp += chunk.length; room.bytesUp += chunk.length; });
          socket.on('data', chunk => { player.bytesDown += chunk.length; room.bytesDown += chunk.length; });
        }
        room.sockets.add(socket);
        socket.once('close', () => room.sockets.delete(socket));
        if (rest.length) {
          if (player) { player.bytesDown += rest.length; room.bytesDown += rest.length; }
          client.write(rest);
        }
        client.pipe(socket);
        socket.pipe(client);
        client.resume();
        socket.on('error', () => client.destroy());
        client.on('error', () => socket.destroy());
        client.once('close', () => socket.destroy());
        socket.once('close', () => client.destroy());
      } else socket.destroy();
    });
  }

  handleJoin(room, socket) {
    if (!room.host || room.host.destroyed) return socket.destroy();
    if (room.pending.size >= MAX_PLAYERS_PER_ROOM || room.sockets.size >= 1 + MAX_PLAYERS_PER_ROOM * 2) return socket.destroy();
    if ([...this.rooms.values()].reduce((count, entry) => count + entry.pending.size, 0) >= this.maxPendingJoins)
      return socket.destroy();
    readHandshake(socket, async (hello, rest) => {
      if (hello?.fallback_reason !== undefined
          && (typeof hello.fallback_reason !== 'string' || !/^[a-z0-9_]{1,64}$/.test(hello.fallback_reason)))
        return socket.destroy();
      if (hello?.purpose !== undefined && !['game', 'probe', 'unknown'].includes(hello.purpose)) return socket.destroy();
      let guestId = false;
      try { guestId = await this.authorizeJoin(room.ownerId, hello?.ticket, 'relay'); } catch {}
      if (!guestId) { audit('join_rejected', { room_id: room.id, owner_id: room.ownerId }); return socket.destroy(); }
      socket.pause();
      if (rest.length) socket.unshift(rest);
      this.acceptJoin(room, socket, guestId, hello?.fallback_reason, hello?.purpose);
    });
  }

  acceptJoin(room, socket, guestId, fallbackReason, purpose = 'unknown') {
    socket.pause();
    const join = randomBytes(12).toString('hex');
    const timer = setTimeout(() => {
      room.pending.delete(join);
      socket.destroy();
    }, JOIN_MS);
    room.pending.set(join, { socket, timer });
    const player = { guestId: Number.isSafeInteger(guestId) ? guestId : null, connected: false,
      bytesUp: 0, bytesDown: 0, startedAt: Date.now(), fallbackReason, purpose };
    room.players.set(join, player);
    room.sockets.add(socket);
    socket.once('close', () => {
      room.sockets.delete(socket);
      clearTimeout(timer);
      room.pending.delete(join);
      room.players.delete(join);
      if (player.connected) {
        this.closedPlayers.set(join, this.playerStatus(room, join, player, 'closed'));
        while (this.closedPlayers.size > 1024) this.closedPlayers.delete(this.closedPlayers.keys().next().value);
      }
      audit('player_disconnected', { room_id: room.id, owner_id: room.ownerId, guest_id: player.guestId,
        connected: player.connected, bytes_up: player.bytesUp, bytes_down: player.bytesDown,
        players: [...room.players.values()].filter(entry => entry.connected).length });
    });
    room.host.write(JSON.stringify({ type: 'join', id: join, guest_id: player.guestId,
      purpose,
      ...(fallbackReason ? { fallback_reason: fallbackReason } : {}) }) + '\n');
  }

  async removeRoom(id, ownerId) {
    const room = this.rooms.get(id);
    if (!room || room.ownerId !== ownerId) return false;
    this.rooms.delete(id);
    audit('room_closed', { room_id: room.id, owner_id: ownerId, port: room.port, players: room.players.size,
      bytes_up: room.bytesUp, bytes_down: room.bytesDown, rooms: this.rooms.size });
    this.onRoomState(ownerId);
    for (const pending of room.pending.values()) clearTimeout(pending.timer);
    room.pending.clear();
    for (const socket of room.sockets) socket.destroy();
    await close(room.game);
    return true;
  }

  async shutdown() {
    clearInterval(this.statsTimer);
    await this.ready;
    await Promise.all([...this.rooms.values()].map(room => this.removeRoom(room.id, room.ownerId)));
    await close(this.control);
  }
}
