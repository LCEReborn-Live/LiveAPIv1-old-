import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../site/dist/account.html', import.meta.url), 'utf8');
const app = readFileSync(new URL('../site/dist/app.js', import.meta.url), 'utf8');
const i18n = readFileSync(new URL('../site/dist/i18n.js', import.meta.url), 'utf8');

test('website keeps account management and exposes notifications and player leaderboards', () => {
  for (const id of [
    'auth-view', 'account-view', 'friend-form', 'friends-list', 'requests-list',
    'notifications-list', 'notification-count', 'leaderboard-board', 'leaderboard-filter',
    'leaderboard-list', 'leaderboard-count', 'skin-file', 'cape-file'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing website control: ${id}`);
  }
  assert.doesNotMatch(html, /id="(?:servers-list|connection-tools|server-form|relay-form)"/);
  for (const pane of ['friends', 'cosmetics', 'leaderboards'])
    assert.match(html, new RegExp(`data-account-pane="${pane}"`));
  for (const route of [
    "request('GET', '/friends')", "request('GET', '/friends/requests')",
    "request('GET', '/game-invites')", "request('GET', `/leaderboards?${params}`)"
  ]) assert.ok(app.includes(route), `missing website API access: ${route}`);
  assert.match(app, /function renderNotifications\(/);
  assert.match(app, /kind === 'leaderboards'/);
});

test('website invitations still open the launcher and use the existing join dialog', () => {
  assert.match(app, /lcereborn:\/\/join\/\$\{ownerId\}/);
  assert.match(app, /join-open-launcher/);
  assert.match(i18n, /Open Profiles in the updated launcher/);
});
