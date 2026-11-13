import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/server.js';

test('public online count deduplicates sessions and expires inactive accounts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'live-online-'));
  const path = join(directory, 'live.db');
  const server = createApp(path);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const post = async (path, body, token) => {
    const response = await fetch(base + path, { method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {}) },
      body: JSON.stringify(body) });
    assert.equal(response.ok, true);
    return response.json();
  };
  const count = async () => {
    const response = await fetch(base + '/health');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(Object.hasOwn(body, 'users'), false);
    return body.online_users;
  };
  let db;
  try {
    assert.equal(await count(), 0);
    const account = {username: 'OnlineOne', password: 'safe password one'};
    await post('/accounts', account);
    assert.equal(await count(), 0, 'Registration alone is not an online session');
    const first = await post('/sessions', account);
    await post('/sessions', account);
    assert.equal(await count(), 1, 'Two sessions of the same account count once');
    await post('/presence', {status: 'website'}, first.token);
    await post('/presence', {status: 'game', activity: 'world'}, first.token);
    assert.equal(await count(), 1);
    const secondAccount = {username: 'OnlineTwo', password: 'safe password two'};
    await post('/accounts', secondAccount);
    const second = await post('/sessions', secondAccount);
    await post('/presence', {status: 'minigame', activity: 'tumble'}, second.token);
    assert.equal(await count(), 2);
    db = new DatabaseSync(path);
    db.prepare('UPDATE users SET last_seen = ? WHERE username = ?').run(Date.now() - 91000, 'OnlineOne');
    assert.equal(await count(), 1, 'Stale presence stops counting without a logout');
    db.prepare('UPDATE users SET last_seen = 0').run();
    assert.equal(await count(), 0);
    await post('/presence', {status: 'launcher'}, first.token);
    assert.equal(await count(), 1, 'Heartbeat restores online presence');
  } finally {
    db?.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, {recursive: true, force: true});
  }
});
