const ROUTES = ['direct_tcp', 'direct_p2p', 'relay'];
const REASONS = /^[a-z0-9_]{1,64}$/;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

// Direct traffic never traverses the API. Keep those records explicitly marked
// as host reports; only relay snapshots are observations of transferred bytes.
export class NetworkStatus {
  constructor({ maxEntries = 1024, staleMs = 45000, retentionMs = 300000 } = {}) {
    if (![maxEntries, staleMs, retentionMs].every(value => Number.isSafeInteger(value) && value > 0))
      throw new Error('Invalid network status limits');
    Object.assign(this, { maxEntries, staleMs, retentionMs });
    this.reports = new Map();
  }

  sweep(now = Date.now()) {
    for (const [key, record] of this.reports) {
      const inactiveAt = record.state === 'closed' ? record.reported_at : record.reported_at + this.staleMs;
      if (now - inactiveAt > this.retentionMs) this.reports.delete(key);
    }
  }

  report(ownerId, connectionId, body, { isHost, knownGuest }) {
    if (typeof connectionId !== 'string' || !/^(?:[a-f0-9]{24}|[a-f0-9]{32})$/.test(connectionId))
      fail(400, 'Invalid network connection ID');
    const now = Date.now();
    this.sweep(now);
    const allowed = ['guest_id', 'route', 'state', 'started_at', 'bytes_up', 'bytes_down', 'fallback_reason', 'purpose'];
    const required = allowed.filter(key => !['fallback_reason', 'purpose'].includes(key));
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !allowed.includes(key))
        || required.some(key => !Object.hasOwn(body, key))
        || !ROUTES.includes(body.route) || !['connected', 'closed'].includes(body.state)
        || (body.purpose !== undefined && !['game', 'probe', 'unknown'].includes(body.purpose))
        || !Number.isSafeInteger(body.started_at) || body.started_at < 0 || body.started_at > now + 30000
        || ![body.bytes_up, body.bytes_down].every(value => Number.isSafeInteger(value) && value >= 0)
        || (body.fallback_reason !== undefined && (typeof body.fallback_reason !== 'string' || !REASONS.test(body.fallback_reason))))
      fail(400, 'Invalid network connection report');
    if (body.guest_id !== null && (!Number.isSafeInteger(body.guest_id) || body.guest_id < 1 || !knownGuest(body.guest_id)))
      fail(400, 'Unknown network guest account');
    const key = `${ownerId}:${connectionId}`;
    const previous = this.reports.get(key);
    if (!previous && !isHost()) fail(403, 'Host a world before reporting connections');
    if (previous) {
      if (previous.route !== body.route || previous.started_at !== body.started_at
          || (previous.purpose !== 'unknown' && body.purpose !== undefined && previous.purpose !== body.purpose)
          || (previous.guest_id !== null && previous.guest_id !== body.guest_id)
          || previous.bytes_up > body.bytes_up || previous.bytes_down > body.bytes_down
          || (previous.state === 'closed' && body.state !== 'closed'))
        fail(409, 'Network connection report conflicts with its previous state');
    } else if (this.reports.size >= this.maxEntries) {
      // Keep current observations; make room by evicting the oldest inactive report.
      const inactive = [...this.reports].filter(([, value]) => value.state === 'closed' || now - value.reported_at > this.staleMs)
        .sort((a, b) => a[1].reported_at - b[1].reported_at)[0];
      if (!inactive) fail(503, 'Network status capacity reached');
      this.reports.delete(inactive[0]);
    }
    const record = { connection_id: connectionId, owner_id: Number(ownerId), guest_id: body.guest_id,
      route: body.route, state: body.state, started_at: body.started_at, reported_at: now,
      purpose: body.purpose ?? previous?.purpose ?? 'unknown',
      bytes_up: body.bytes_up, bytes_down: body.bytes_down, source: 'host_report',
      ...(body.fallback_reason ? { fallback_reason: body.fallback_reason }
        : previous?.fallback_reason ? { fallback_reason: previous.fallback_reason } : {}) };
    this.reports.set(key, record);
    return { ok: true, reported_at: now };
  }

  view(relayNodes = [], ownerId = null) {
    const now = Date.now();
    this.sweep(now);
    const connections = new Map();
    for (const [key, report] of this.reports) {
      if (ownerId !== null && report.owner_id !== Number(ownerId)) continue;
      const freshness = report.state === 'closed' ? 'closed' : now - report.reported_at > this.staleMs ? 'stale' : 'fresh';
      connections.set(key, { ...report, freshness });
    }
    const nodes = [];
    for (const node of relayNodes) {
      if (!node.available) { nodes.push({ node: node.node, available: false }); continue; }
      const rooms = (node.rooms || []).filter(room => ownerId === null || room.owner_id === Number(ownerId));
      nodes.push({ node: node.node, available: true, observed_at: node.observed_at, rooms });
      for (const observed of node.connections || []) {
        if (ownerId !== null && observed.owner_id !== Number(ownerId)) continue;
        const key = `${observed.owner_id}:${observed.connection_id}`;
        const reported = connections.get(key);
        connections.set(key, { connection_id: observed.connection_id, room_id: observed.room_id,
          owner_id: observed.owner_id, guest_id: observed.guest_id, route: 'relay', state: observed.state,
          started_at: observed.started_at, reported_at: observed.reported_at,
          bytes_up: observed.bytes_up, bytes_down: observed.bytes_down,
          purpose: observed.purpose || reported?.purpose || 'unknown',
          ...(observed.fallback_reason ? { fallback_reason: observed.fallback_reason } : {}),
          relay_node: node.node, source: 'relay_observed',
          freshness: observed.state === 'closed' ? 'closed' : 'fresh',
          ...(reported ? { host_reported_at: reported.reported_at } : {}),
          ...(!observed.fallback_reason && reported?.fallback_reason ? { fallback_reason: reported.fallback_reason } : {}) });
      }
    }
    const values = [...connections.values()].sort((a, b) => b.reported_at - a.reported_at);
    const summary = { active: 0, game: 0, unknown: 0, probes: 0, stale: 0, closed: 0,
      by_route: { direct_tcp: 0, direct_p2p: 0, relay: 0 } };
    for (const record of values) {
      if (record.freshness === 'closed') ++summary.closed;
      else if (record.freshness === 'stale') ++summary.stale;
      else if (record.purpose === 'probe') ++summary.probes;
      else {
        ++summary.active;
        ++summary.by_route[record.route];
        ++summary[record.purpose === 'game' ? 'game' : 'unknown'];
      }
    }
    return { generated_at: now, summary, connections: values, relay_nodes: nodes };
  }

  close() {
    this.reports.clear();
  }
}
