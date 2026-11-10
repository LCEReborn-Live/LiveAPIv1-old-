import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';

test('game session publishes a world and a friend connects through its local bridge', { timeout: 45000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'live-game-test-'));
  const hostDir = join(directory, 'host'), friendDir = join(directory, 'friend');
  mkdirSync(hostDir); mkdirSync(friendDir);
  const api = createApp(join(directory, 'test.db'), { relay: { bind: '127.0.0.1', publicHost: '127.0.0.1', controlPort: 0, firstPort: 0, lastPort: 0 } });
  const game = net.createServer(socket => socket.on('data', data => socket.write(data)));
  await Promise.all([new Promise(done => api.listen(0, '127.0.0.1', done)), new Promise(done => game.listen(0, '127.0.0.1', done))]);
  const base = `http://127.0.0.1:${api.address().port}`;
  const children = [];
  async function call(method, url, body, token) {
    const response = await fetch(base + '/v1' + url, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${method} ${url}: ${response.status}`);
    return response.json();
  }
  async function waitFor(fn) {
    for (let i = 0; i < 200; i++) { const result = await fn(); if (result) return result; await new Promise(done => setTimeout(done, 100)); }
    throw new Error('Timed out waiting for Live session');
  }
  try {
    for (const username of ['HostTest', 'FriendTest']) await call('POST', '/accounts', { username, password: 'safe password' });
    const host = (await call('POST', '/sessions', { username: 'HostTest', password: 'safe password' })).token;
    const friend = (await call('POST', '/sessions', { username: 'FriendTest', password: 'safe password' })).token;
    await call('POST', '/friends/requests', { username: 'FriendTest' }, host);
    const request = (await call('GET', '/friends/requests', null, friend)).incoming[0];
    await call('POST', `/friends/requests/${request.id}/accept`, null, friend);
    for (const [username, token, dir] of [['HostTest', host, hostDir], ['FriendTest', friend, friendDir]]) {
      const child = spawn(process.execPath, ['src/game-session.js'], { stdio: ['pipe', 'ignore', 'pipe'] });
      child.stderr.resume(); children.push(child);
      child.stdin.write(JSON.stringify({ apiUrl: base, token, username, directory: dir }) + '\n');
    }
    writeFileSync(join(hostDir, 'world.txt'), `1\t${game.address().port}\t0`);
    const port = await waitFor(() => {
      try { return Number(readFileSync(join(friendDir, 'servers.txt'), 'utf8').split('\t')[0]) || 0; } catch { return 0; }
    });
    const directoryEntry = await waitFor(() => {
      try { return JSON.parse(readFileSync(join(friendDir, 'directory.json'), 'utf8')).find(entry => entry.owner === 'HostTest'); }
      catch { return null; }
    });
    assert.equal(directoryEntry.port, port);
    const socket = net.connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write('game packets');
    const [data] = await once(socket, 'data');
    assert.equal(data.toString(), 'game packets');
    socket.destroy();
    writeFileSync(join(hostDir, 'world.txt'), '0');
    await waitFor(async () => (await call('GET', '/servers', null, friend)).servers.length === 0);
    await waitFor(() => {
      try { return readFileSync(join(friendDir, 'servers.txt'), 'utf8') === ''; } catch { return false; }
    });
    writeFileSync(join(hostDir, 'world.txt'), `1\t${game.address().port}\t1`);
    await waitFor(async () => (await call('GET', '/servers', null, host)).servers.length === 1);
    assert.equal((await call('GET', '/servers', null, friend)).servers.length, 0);
    await call('POST', '/servers/mine/invites', { username: 'FriendTest' }, host);
    await waitFor(async () => (await call('GET', '/servers', null, friend)).servers.length === 1);
    await waitFor(() => {
      try { return Number(readFileSync(join(friendDir, 'servers.txt'), 'utf8').split('\t')[0]) > 0; } catch { return false; }
    });
  } finally {
    await Promise.all(children.map(child => new Promise(done => { child.once('exit', done); child.stdin.end(); })));
    await Promise.all([new Promise(done => api.close(done)), new Promise(done => game.close(done))]);
    rmSync(directory, { recursive: true, force: true });
  }
});
