function requestError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export class RemoteRelay {
  constructor({ name, url, secret }) {
    if (!name || !url || !secret) throw new Error('Remote relay requires name, url and secret');
    this.name = name;
    this.url = url.replace(/\/$/, '');
    this.secret = secret;
  }

  async request(path, { method = 'GET', body, timeoutMs = 5000 } = {}) {
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetch(`${this.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.secret}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal
      });
    } catch {
      throw requestError(`Relay node ${this.name} is unavailable`, 503);
    }
    const data = await response.json().catch(() => ({}));
    // A peer can send headers and then stall its body. Keep that failure visible
    // to directory callers so they skip this node for the rest of the pass.
    if (signal.aborted) throw requestError(`Relay node ${this.name} is unavailable`, 503);
    if (!response.ok) throw requestError(data.error || `Relay node ${this.name} rejected request`, response.status === 404 ? 404 : 503);
    return data;
  }

  health() { return this.request('/health'); }
  stats() { return this.request('/stats'); }
  createRoom(ownerId) { return this.request('/rooms', { method: 'POST', body: { owner_id: ownerId } }); }
  removeRoom(roomId, ownerId) { return this.request(`/rooms/${roomId}`, { method: 'DELETE', body: { owner_id: ownerId } }); }
  room(roomId) { return this.request(`/rooms/${roomId}`); }
  endpointFor(ownerId) { return this.request(`/owners/${ownerId}`, { timeoutMs: 1500 }).then(data => data.endpoint || null); }
}
