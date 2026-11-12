export function configuredLimit(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

// Fixed windows bound work before parsing a request body. Each policy has its own
// key, so a busy presence client cannot consume its owner's join-ticket budget.
export class RateLimiter {
  constructor(windowMs = 60000, maxKeys = 20000) {
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.entries = new Map();
  }

  check(policy, identity, limit) {
    const now = Date.now();
    const key = `${policy}:${identity}`;
    let entry = this.entries.get(key);
    if (!entry || entry.until <= now) {
      if (!entry && this.entries.size >= this.maxKeys) {
        for (const [oldKey, old] of this.entries) if (old.until <= now) this.entries.delete(oldKey);
        if (this.entries.size >= this.maxKeys) return this.windowMs;
      }
      entry = { count: 0, until: now + this.windowMs };
      this.entries.set(key, entry);
    }
    if (entry.count >= limit) return entry.until - now;
    ++entry.count;
    return 0;
  }
}
