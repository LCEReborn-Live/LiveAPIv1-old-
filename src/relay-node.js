import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { Relay } from './relay.js';

const required = name => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const managementSecret = required('LIVE_RELAY_MANAGEMENT_SECRET');
const api = required('LIVE_RELAY_API_INTERNAL_URL').replace(/\/$/, '');
const apiSecret = required('LIVE_RELAY_API_SECRET');
const cert = readFileSync(required('LIVE_RELAY_TLS_CERT'));
const key = readFileSync(required('LIVE_RELAY_TLS_KEY'));
const relay = new Relay({ bind: process.env.LIVE_RELAY_BIND || '0.0.0.0',
  publicHost: required('LIVE_RELAY_PUBLIC_HOST'),
  controlPort: Number(process.env.LIVE_RELAY_CONTROL_PORT || 8081),
  firstPort: Number(process.env.LIVE_RELAY_FIRST_PORT || 30000),
  lastPort: Number(process.env.LIVE_RELAY_LAST_PORT || 30009),
  maxRooms: Number(process.env.LIVE_RELAY_MAX_ROOMS || 8),
  maxConnections: Number(process.env.LIVE_RELAY_MAX_CONNECTIONS || 128),
  maxPendingJoins: Number(process.env.LIVE_RELAY_MAX_PENDING_JOINS || 32),
  maxBytesPerSecond: Number(process.env.LIVE_RELAY_MAX_BYTES_PER_SECOND || 8388608),
  tlsOptions: { cert, key },
  authorizeJoin: async (ownerId, ticket) => {
    try {
      const result = await fetch(`${api}/v1/internal/relay/authorize`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-live-relay-secret': apiSecret },
        body: JSON.stringify({ owner_id: ownerId, ticket }), signal: AbortSignal.timeout(4000) });
      if (!result.ok) return false;
      return (await result.json()).guest_id || false;
    } catch { return false; }
  }
});

const server = createServer(async (request, response) => {
  const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
  if (request.headers.authorization !== `Bearer ${managementSecret}`) return send(403, { error: 'Forbidden' });
  if (request.method === 'GET' && request.url === '/health')
    return send(200, { ok: true, rooms: relay.rooms.size, connections: relay.activeSockets.size, max_rooms: relay.maxRooms });
  if (request.method === 'GET' && request.url === '/stats') return send(200, relay.snapshot());
  let body = '';
  for await (const chunk of request) { body += chunk; if (body.length > 4096) return send(413, { error: 'Request too large' }); }
  try {
    const data = body ? JSON.parse(body) : {};
    if (request.method === 'POST' && request.url === '/rooms') {
      const room = await relay.createRoom(Number(data.owner_id));
      return send(201, room);
    }
    const owner = /^\/owners\/(\d+)$/.exec(request.url);
    if (request.method === 'GET' && owner) {
      const endpoint = relay.connectedRoomFor(Number(owner[1]));
      return send(200, { endpoint });
    }
    const match = /^\/rooms\/([a-f0-9]{24})$/.exec(request.url);
    if (request.method === 'GET' && match) {
      const room = relay.rooms.get(match[1]);
      if (!room) return send(404, { error: 'Room not found' });
      return send(200, { id: room.id, owner_id: room.ownerId, address: relay.publicHost, port: room.port, control_port: relay.controlPort, tls: Boolean(relay.tlsOptions) });
    }
    if (request.method === 'DELETE' && match) {
      const room = relay.rooms.get(match[1]);
      if (!room || !await relay.removeRoom(match[1], Number(data.owner_id))) return send(404, { error: 'Room not found' });
      return send(200, { ok: true });
    }
    return send(404, { error: 'Not found' });
  } catch (error) { send(error.status || 500, { error: error.status ? error.message : 'Relay error' }); }
});

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await relay.ready;
  server.listen(Number(process.env.LIVE_RELAY_MANAGEMENT_PORT || 8090), '127.0.0.1', () =>
    console.log('Remote relay management listening on loopback'));
}
