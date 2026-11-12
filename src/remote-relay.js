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

  async request(path, { method = 'GET', body } = {}) {
    let response;
    try {
      response = await fetch(`${this.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.secret}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(5000)
      });
    } catch {
      throw requestError(`Relay node ${this.name} is unavailable`, 503);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw requestError(data.error || `Relay node ${this.name} rejected request`, response.status === 404 ? 404 : 503);
    return data;
  }

  health() { return this.request('/health'); }
  createRoom(ownerId) { return this.request('/rooms', { method: 'POST', body: { owner_id: ownerId } }); }
  removeRoom(roomId, ownerId) { return this.request(`/rooms/${roomId}`, { method: 'DELETE', body: { owner_id: ownerId } }); }
  room(roomId) { return this.request(`/rooms/${roomId}`); }
  endpointFor(ownerId) { return this.request(`/owners/${ownerId}`).then(data => data.endpoint || null); }
}
