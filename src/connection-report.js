import { randomBytes } from 'node:crypto';

// Measurements belong to the host. The API labels them as host reports rather
// than claiming it can observe traffic which deliberately bypasses the relay.
export function createConnectionReporter({ apiUrl, token, intervalMs = 15000, fetchImpl = fetch }) {
  const records = new Map();
  let stopped = false;
  const publish = record => {
    record.dirty = true;
    if (record.pending) return record.pending;
    record.pending = (async () => {
      while (record.dirty) {
        record.dirty = false;
        try {
          await fetchImpl(new URL(`/v1/network/connections/${record.id}`, apiUrl), {
            method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(record.value), signal: AbortSignal.timeout(3000)
          });
        } catch { /* An old/offline API must not affect game transport. */ }
        // If shutdown happened during the request, still drain its final state.
      }
    })().finally(() => {
      record.pending = null;
      if (record.value.state === 'closed') records.delete(record.id);
    });
    return record.pending;
  };
  const timer = setInterval(() => { for (const record of records.values()) void publish(record); }, intervalMs);
  timer.unref?.();
  return {
    track({ id = randomBytes(12).toString('hex'), guestId = null, route, guest, game, fallbackReason, purpose = 'unknown' }) {
      if (stopped) return () => {};
      const value = { guest_id: guestId, route, state: 'connected', started_at: Date.now(), bytes_up: 0, bytes_down: 0,
        purpose: ['game', 'probe'].includes(purpose) ? purpose : 'unknown' };
      if (/^[a-z0-9_]{1,64}$/.test(fallbackReason || '')) value.fallback_reason = fallbackReason;
      const record = { id, value, pending: null, dirty: false, close: null };
      records.set(id, record);
      let first = true;
      const up = chunk => {
        value.bytes_up += chunk.length;
        if (first && chunk.length) {
          first = false;
          if (value.purpose === 'unknown') value.purpose = chunk[0] === 0xfa ? 'probe' : chunk[0] === 0xfe ? 'game' : 'unknown';
        }
      };
      const down = chunk => { value.bytes_down += chunk.length; };
      guest.on('data', up);
      game.on('data', down);
      let closed = false;
      const close = () => {
        if (closed) return record.pending || Promise.resolve();
        closed = true;
        guest.removeListener('data', up);
        game.removeListener('data', down);
        guest.removeListener('close', close);
        game.removeListener('close', close);
        value.state = 'closed';
        return publish(record);
      };
      record.close = close;
      guest.once('close', close);
      game.once('close', close);
      void publish(record);
      return close;
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await Promise.allSettled([...records.values()].map(record => record.close()));
    }
  };
}
