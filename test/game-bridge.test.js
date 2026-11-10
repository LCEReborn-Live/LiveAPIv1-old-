import test from 'node:test';
import assert from 'node:assert/strict';
import { GameBridge } from '../src/game-bridge.js';

test('world lifecycle and friend directory use transient bridges', async () => {
  const calls = [], closed = [];
  let listings = [{ owner_id: 1, owner: 'Alex', name: 'World', relay: { port: 1 } }];
  const bridge = new GameBridge({ apiUrl: 'https://example.test', token: 'a'.repeat(64),
    hostFactory: async options => { calls.push(options); return { stop: async () => calls.push('stop') }; },
    joinFactory: async options => ({ address: () => ({ port: 30001 }), close: () => closed.push(options.owner) }),
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.authorization, `Bearer ${'a'.repeat(64)}`);
      return { ok: true, json: async () => ({ servers: listings }) };
    }
  });
  await bridge.setWorld({ name: 'My World', private: true, port: 25570 });
  assert.equal(calls[0].visibility, 'invite_only');
  const entries = await bridge.refresh();
  assert.deepEqual(entries, [{ ownerId: '1', owner: 'Alex', name: 'World', address: '127.0.0.1', port: 30001 }]);
  assert.equal(JSON.stringify(entries).includes('a'.repeat(64)), false);
  listings = [];
  assert.deepEqual(await bridge.refresh(), []);
  assert.deepEqual(closed, ['Alex']);
  await bridge.setWorld(null);
  assert.equal(calls[1], 'stop');
  await bridge.close();
});

test('close waits for a room being created and then removes it', async () => {
  let release, stopped = false;
  const bridge = new GameBridge({ apiUrl: 'https://example.test', token: 'b'.repeat(64),
    hostFactory: () => new Promise(resolve => { release = () => resolve({ stop: async () => { stopped = true; } }); }) });
  const start = bridge.setWorld({ name: 'World', port: 25570 });
  await new Promise(resolve => setImmediate(resolve));
  const close = bridge.close();
  release();
  await Promise.all([start, close]);
  assert.equal(stopped, true);
});
