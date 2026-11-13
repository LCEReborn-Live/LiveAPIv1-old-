import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('launcher authorization can register and keeps the confirmation code', async () => {
  const ids = ['message', 'identity', 'login', 'actions', 'code', 'username', 'password', 'login-submit', 'auth-switch', 'allow', 'deny'];
  const elements = Object.fromEntries(ids.map(id => [id, { hidden: false, value: '', textContent: '', addEventListener(_type, fn) { this.handler = fn; } }]));
  const calls = [];
  const sessionStorage = { getItem: () => '', setItem: () => {} };
  const saved = new Map();
  const listeners = new Map();
  const context = vm.createContext({ document: { getElementById: id => elements[id], documentElement: {},
      addEventListener() {}, querySelectorAll: () => [] }, location: { hash: '#A1B2C3D4E5F6' },
    window: { addEventListener: (name, fn) => listeners.set(name, fn), dispatchEvent: event => listeners.get(event.type)?.() },
    Event, localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    sessionStorage, setTimeout, crypto: globalThis.crypto, fetch: async (url, options) => {
      calls.push({ url, options });
      let data = {};
      if (url.endsWith('/sessions')) data = { token: 'session' };
      if (url.endsWith('/me')) data = { username: 'NewPlayer' };
      return { ok: true, json: async () => data };
    } });
  vm.runInContext(readFileSync(new URL('../site/dist/i18n.js', import.meta.url), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('../site/dist/authorize.js', import.meta.url), 'utf8'), context);
  elements.username.value = 'NewPlayer'; elements.password.value = 'safe password';
  elements['auth-switch'].handler();
  assert.equal(elements['login-submit'].textContent, 'Create account');
  context.window.SiteI18n.setLanguage('ru');
  assert.equal(elements['login-submit'].textContent, 'Создать аккаунт');
  assert.equal(elements.code.textContent, 'A1B2C3D4E5F6');
  assert.equal(elements.username.value, 'NewPlayer');
  context.window.SiteI18n.setLanguage('en');
  assert.equal(elements['login-submit'].textContent, 'Create account');
  await elements.login.handler({ preventDefault() {} });
  assert.deepEqual(calls.map(call => call.url), ['/v1/accounts', '/v1/sessions', '/v1/me']);
  assert.equal(elements.actions.hidden, false);
  assert.equal(saved.get('lce-live-token'), 'session');
  assert.equal(elements.identity.textContent, 'Account: NewPlayer');
  await elements.allow.handler();
  const payload = JSON.parse(calls.at(-1).options.body);
  assert.equal(payload.user_code, 'A1B2C3D4E5F6');
  assert.equal(payload.allow, true);
  context.window.SiteI18n.setLanguage('ru');
  assert.equal(elements.identity.textContent, 'Доступ разрешён. Вернись в лаунчер.');
  assert.equal(elements.actions.hidden, true);
});
