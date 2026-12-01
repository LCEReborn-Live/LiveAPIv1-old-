import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';

test('accounts, sessions, friends and server listings', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcereborn-live-'));
  const server = createApp(join(directory, 'test.db'), { webOrigins: ['https://live.example.test'] });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, path, body, token) {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, data: await response.json() };
  }
  try {
    assert.equal((await call('GET', '/health')).status, 200);
    const homepage = await fetch(base + '/');
    assert.equal(homepage.status, 200);
    assert.match(await homepage.text(), /LCEReborn Live/);
    assert.equal((await fetch(base + '/', { method: 'HEAD' })).status, 200);
    const accountPage = await fetch(base + '/account');
    assert.equal(accountPage.status, 200);
    assert.match(await accountPage.text(), /id="auth-form"/);
    assert.match(await (await fetch(base + '/downloads/')).text(), /PC launcher/);
    assert.match(await (await fetch(base + '/guide/')).text(), /Connect your Wii U/);
    assert.match(await (await fetch(base + '/plugins/template/news.html')).text(), /id="news-release-list"/);
    const preflight = await fetch(base + '/v1/sessions', { method: 'OPTIONS', headers: { origin: 'https://live.example.test', 'access-control-request-method': 'POST' } });
    assert.equal(preflight.status, 200);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://live.example.test');
    assert.equal((await call('GET', '/v1/health')).status, 200);
    assert.equal((await call('POST', '/accounts', null)).status, 400);
    assert.equal((await call('POST', '/accounts', { username: 'Alice', password: 'safe password 1' })).status, 201);
    assert.equal((await call('POST', '/accounts', { username: 'alice', password: 'safe password 2' })).status, 409);
    assert.equal((await call('POST', '/accounts', { username: 'Bob', password: 'safe password 2' })).status, 201);
    assert.equal((await call('POST', '/sessions', { username: 'Alice', password: 'incorrect password' })).status, 401);
    const alice = (await call('POST', '/v1/sessions', { username: 'Alice', password: 'safe password 1' })).data.token;
    const bob = (await call('POST', '/sessions', { username: 'Bob', password: 'safe password 2' })).data.token;
    const device = (await call('POST', '/device/start')).data;
    assert.equal((await call('POST', '/device/token', { device_code: device.device_code })).status, 202);
    assert.equal((await call('POST', '/device/authorize', { user_code: device.user_code, allow: true }, alice)).status, 200);
    const deviceSession = await call('POST', '/device/token', { device_code: device.device_code });
    assert.equal(deviceSession.status, 201);
    const expectedUuid = createHash('sha256').update(`LCEReborn-Live-player-v1:${deviceSession.data.user.id}`).digest('hex').slice(0, 32);
    assert.equal(deviceSession.data.player_uuid, expectedUuid);
    assert.equal((await call('GET', '/me', undefined, deviceSession.data.token)).data.username, 'Alice');
    assert.equal((await call('POST', '/device/token', { device_code: device.device_code })).status, 410);
    const denied = (await call('POST', '/device/start')).data;
    assert.equal((await call('POST', '/device/authorize', { user_code: denied.user_code, allow: false }, alice)).status, 200);
    assert.equal((await call('POST', '/device/token', { device_code: denied.device_code })).status, 403);
    assert.equal((await call('POST', '/device/token', { device_code: denied.device_code })).status, 410);
    assert.equal((await call('GET', '/friends')).status, 401);
    assert.equal((await call('POST', '/friends/requests', { username: 'Bob' }, alice)).status, 201);
    assert.equal((await call('POST', '/friends/requests', { username: 'Bob' }, alice)).status, 409);
    const incoming = (await call('GET', '/friends/requests', undefined, bob)).data.incoming;
    assert.equal(incoming[0].username, 'Alice');
    const sent = (await call('GET', '/friends/requests/sent', undefined, alice)).data.sent;
    assert.equal(sent[0].username, 'Bob');
    assert.equal((await call('DELETE', `/friends/requests/sent/${sent[0].id}`, undefined, alice)).status, 200);
    assert.equal((await call('GET', '/friends/requests', undefined, bob)).data.incoming.length, 0);
    assert.equal((await call('POST', '/friends/requests', { username: 'Bob' }, alice)).status, 201);
    assert.equal((await call('DELETE', `/friends/requests/${incoming[0].id}`, undefined, bob)).status, 200);
    assert.equal((await call('POST', '/friends/requests', { username: 'Bob' }, alice)).status, 201);
    assert.equal((await call('POST', `/friends/requests/${incoming[0].id}/accept`, undefined, bob)).status, 200);
    assert.equal((await call('GET', '/friends', undefined, alice)).data.friends[0].username, 'Bob');
    const pngHead = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAMElEQVR4nO3OIQEAAAgDMGJg6d/mhSAGZmJ+len9VAICAgICAgICAgICAgICAnkOHG6rKHnTj5I2AAAAAElFTkSuQmCC', 'base64');
    const avatarUrl = `/v1/users/${deviceSession.data.user.id}/avatar`;
    const uploadAvatar = body => fetch(base + '/v1/me/avatar', {
      method: 'PUT', headers: { 'content-type': 'image/png', authorization: `Bearer ${alice}` }, body
    });
    assert.equal((await uploadAvatar(pngHead.subarray(0, 24))).status, 400);
    assert.equal((await uploadAvatar(pngHead)).status, 200);
    assert.equal((await fetch(base + avatarUrl)).status, 401);
    const fromFriend = await fetch(base + avatarUrl, { headers: { authorization: `Bearer ${bob}` } });
    assert.equal(fromFriend.status, 200);
    assert.deepEqual(Buffer.from(await fromFriend.arrayBuffer()), pngHead);
    const friendAvatar = (await call('GET', '/friends', undefined, bob)).data.friends[0];
    assert.ok(friendAvatar.avatar_updated_at > 0);
    assert.equal((await uploadAvatar(pngHead)).status, 200);
    assert.equal((await call('GET', '/friends', undefined, bob)).data.friends[0].avatar_updated_at, friendAvatar.avatar_updated_at);
    const newestHead = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAMUlEQVR4nO3OIQEAAAgDMDK8fyUCkAZiYCbmV+nZTyUgICAgICAgICAgICAgIJDnwAFLY9yXRnYC/QAAAABJRU5ErkJggg==', 'base64');
    assert.equal((await uploadAvatar(newestHead)).status, 200);
    assert.ok((await call('GET', '/friends', undefined, bob)).data.friends[0].avatar_updated_at > friendAvatar.avatar_updated_at);
    const newestFromFriend = await fetch(base + avatarUrl, { headers: { authorization: `Bearer ${bob}` } });
    assert.equal(newestFromFriend.status, 200);
    assert.deepEqual(Buffer.from(await newestFromFriend.arrayBuffer()), newestHead);
    assert.equal((await call('DELETE', '/me/avatar', undefined, alice)).status, 200);
    assert.equal((await call('GET', avatarUrl, undefined, bob)).status, 404);
    assert.equal((await call('GET', '/friends', undefined, bob)).data.friends[0].avatar_updated_at, 0);
    const achievements = { catalog: 'lce-wiiu-v1', unlocked: [1, 96] };
    assert.equal((await call('POST', '/v1/wiiu/me/achievements', achievements)).status, 401);
    assert.equal((await call('PUT', '/v1/me/achievements', achievements, alice)).status, 200);
    assert.equal((await call('POST', '/v1/wiiu/me/achievements', { ...achievements, unlocked: [0, 96] }, deviceSession.data.token)).status, 200);
    assert.equal((await call('POST', '/v1/wiiu/me/achievements', { ...achievements, unlocked: [20] }, deviceSession.data.token)).status, 400);
    const achievementProfile = `/v1/users/${deviceSession.data.user.id}/achievements`;
    const friendAchievements = await call('GET', achievementProfile, undefined, bob);
    assert.equal(friendAchievements.status, 200);
    assert.deepEqual(friendAchievements.data.unlocked.map(item => item.id).sort((a, b) => a - b), [0, 1, 96]);
    const ownAchievements = await call('GET', '/v1/me/achievements', undefined, deviceSession.data.token);
    assert.equal(ownAchievements.status, 200);
    assert.equal(ownAchievements.data.user.id, deviceSession.data.user.id);
    assert.deepEqual(ownAchievements.data, friendAchievements.data);
    assert.equal((await call('POST', '/presence', { status: 'game', activity: 'world', platform: 'wiiu' }, bob)).status, 200);
    assert.equal((await call('POST', '/presence', { status: 'website' }, bob)).data.preserved, true);
    const wiiuFriend = (await call('GET', '/friends', undefined, alice)).data.friends[0];
    assert.deepEqual([wiiuFriend.presence, wiiuFriend.platform], ['game', 'wiiu']);
    assert.equal((await call('GET', '/me', undefined, bob)).data.platform, 'wiiu');
    assert.equal((await call('POST', '/presence', { status: 'launcher', platform: 'wiiu' }, bob)).status, 200);
    assert.equal((await call('GET', '/friends', undefined, alice)).data.friends[0].presence, 'launcher');
    assert.equal((await call('POST', '/presence', { status: 'minigame', activity: 'glide', platform: 'switch' }, bob)).status, 200);
    assert.equal((await call('POST', '/presence', { status: 'website' }, bob)).data.preserved, true);
    const switchFriend = (await call('GET', '/friends', undefined, alice)).data.friends[0];
    assert.deepEqual([switchFriend.presence, switchFriend.platform], ['minigame', 'switch']);
    assert.equal((await call('DELETE', `/friends/${sent[0].id}`, undefined, alice)).status, 200);
    assert.equal((await call('GET', achievementProfile, undefined, bob)).status, 200);
    assert.equal((await call('GET', achievementProfile)).status, 401);
    assert.equal((await call('POST', '/friends/requests', { username: 'Bob' }, alice)).status, 201);
    assert.equal((await call('POST', `/v1/wiiu/friends/requests/sent/${sent[0].id}/remove`, {}, alice)).status, 200);
    assert.equal((await call('GET', '/friends', undefined, bob)).data.friends.length, 0);
    assert.equal((await call('PUT', '/servers/mine', { name: 'World', address: '127.0.0.1', port: 25570 }, alice)).status, 200);
    assert.equal((await call('GET', '/servers', undefined, bob)).data.servers[0].owner, 'Alice');
    assert.equal((await call('PUT', '/v1/me/password', { current_password: 'wrong password', new_password: 'new safe password' }, alice)).status, 401);
    assert.equal((await call('PUT', '/v1/me/password', { current_password: 'safe password 1', new_password: 'new safe password' }, alice)).status, 200);
    assert.equal((await call('GET', '/me', undefined, alice)).status, 401);
    assert.equal((await call('POST', '/sessions', { username: 'Alice', password: 'safe password 1' })).status, 401);
    const aliceAgain = (await call('POST', '/sessions', { username: 'Alice', password: 'new safe password' })).data.token;
    assert.equal((await call('DELETE', '/sessions', undefined, aliceAgain)).status, 200);
    assert.equal((await call('GET', '/me', undefined, aliceAgain)).status, 401);
    for (let attempt = 0; attempt < 10; attempt++) {
      assert.equal((await call('POST', '/v1/sessions', { username: 'Bob', password: 'incorrect password' })).status, 401);
    }
    assert.equal((await call('POST', '/v1/sessions', { username: 'Bob', password: 'safe password 2' })).status, 429);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('LCE style friend visibility and game invitations', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcereborn-privacy-'));
  const server = createApp(join(directory, 'test.db'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, path, body, token) {
    const response = await fetch(base + path, { method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  }
  try {
    const people = {};
    for (const name of ['Alice', 'Bob', 'Carol']) {
      const account = (await call('POST', '/accounts', { username: name, password: 'safe password 1' })).data;
      const session = (await call('POST', '/sessions', { username: name, password: 'safe password 1' })).data;
      people[name] = { id: account.id, token: session.token };
    }
    async function friend(a, b) {
      assert.equal((await call('POST', '/friends/requests', { username: b }, people[a].token)).status, 201);
      assert.equal((await call('POST', `/friends/requests/${people[a].id}/accept`, undefined, people[b].token)).status, 200);
    }
    await friend('Alice', 'Bob');
    await friend('Bob', 'Carol');
    const publish = visibility => call('PUT', '/servers/mine', { name: 'Alice World', address: '127.0.0.1', port: 25570, visibility, ticketed: true }, people.Alice.token);
    const visibleTo = async name => (await call('GET', '/servers', undefined, people[name].token)).data.servers.length;
    await publish('friends');
    assert.equal(await visibleTo('Bob'), 1);
    assert.equal(await visibleTo('Carol'), 0);
    await publish('friends_of_friends');
    assert.equal(await visibleTo('Carol'), 0);
    assert.equal((await call('PUT', '/servers/mine/members', { user_ids: [people.Bob.id] }, people.Alice.token)).status, 200);
    assert.equal(await visibleTo('Carol'), 1);
    await publish('invite_only');
    assert.equal(await visibleTo('Bob'), 0);
    assert.equal((await call('POST', `/servers/${people.Alice.id}/join-ticket`, undefined, people.Bob.token)).status, 404);
    assert.equal((await call('POST', '/servers/mine/invites', { username: 'Bob' }, people.Alice.token)).status, 201);
    assert.equal((await call('GET', '/game-invites', undefined, people.Bob.token)).data.invitations[0].owner, 'Alice');
    assert.equal(await visibleTo('Bob'), 1);
    assert.equal(await visibleTo('Carol'), 0);
    const revoked = (await call('POST', `/servers/${people.Alice.id}/join-ticket`, undefined, people.Bob.token)).data.ticket;
    assert.equal((await call('DELETE', `/servers/mine/invites/${people.Bob.id}`, undefined, people.Alice.token)).status, 200);
    assert.equal(await visibleTo('Bob'), 0);
    assert.equal((await call('POST', '/join-tickets/consume', { ticket: revoked }, people.Alice.token)).status, 403);
    await call('POST', '/servers/mine/invites', { username: 'Bob' }, people.Alice.token);
    const valid = (await call('POST', `/servers/${people.Alice.id}/join-ticket`, undefined, people.Bob.token)).data.ticket;
    assert.equal((await call('POST', '/join-tickets/consume', { ticket: valid }, people.Alice.token)).status, 200);
    assert.equal((await call('POST', '/join-tickets/consume', { ticket: valid }, people.Alice.token)).status, 403);
    assert.equal((await call('DELETE', `/game-invites/${people.Alice.id}`, undefined, people.Bob.token)).status, 200);
    assert.equal(await visibleTo('Bob'), 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('trusted local proxy applies login limits per forwarded client', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcereborn-proxy-'));
  const server = createApp(join(directory, 'test.db'), { trustProxy: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function post(path, body, address) {
    return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(address ? { 'x-forwarded-for': address } : {}) }, body: JSON.stringify(body) });
  }
  try {
    await post('/accounts', { username: 'ProxyUser', password: 'safe password 1' });
    for (let attempt = 0; attempt < 10; attempt++) {
      assert.equal((await post('/sessions', { username: 'ProxyUser', password: 'wrong password' }, '203.0.113.1')).status, 401);
    }
    assert.equal((await post('/sessions', { username: 'ProxyUser', password: 'safe password 1' }, '203.0.113.1')).status, 429);
    assert.equal((await post('/sessions', { username: 'ProxyUser', password: 'safe password 1' }, '203.0.113.2')).status, 201);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});
