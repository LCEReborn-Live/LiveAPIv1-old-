import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

for (const manual of [false, true]) test(`switch account preserves browser session and ${manual ? 'typed' : 'linked'} code`, async () => {
  const ids = ['device-code-form', 'device-code-input', 'message', 'identity', 'login', 'actions', 'code', 'username', 'password', 'login-submit', 'auth-switch', 'switch-account', 'allow', 'deny'];
  const elements = Object.fromEntries(ids.map(id => [id, {
    hidden: true, value: '', textContent: '', focus() { this.focused = true; },
    addEventListener(_type, fn) { this.handler = fn; }
  }]));
  const saved = new Map([['lce-live-token', 'first-session']]);
  const calls = [], listeners = new Map();
  let failLogin = true;
  const context = vm.createContext({
    document: { getElementById: id => elements[id], documentElement: {}, addEventListener() {}, querySelectorAll: () => [] },
    location: { hash: manual ? '' : '#A1B2C3D4E5F6' },
    window: { addEventListener: (name, fn) => listeners.set(name, fn), dispatchEvent: event => listeners.get(event.type)?.() },
    Event, localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    sessionStorage: { getItem: () => '' },
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/sessions') && failLogin) return { ok: false, json: async () => ({ error: 'Wrong password' }) };
      const username = options.headers.authorization === 'Bearer first-session' ? 'FirstPlayer' : 'SecondPlayer';
      return { ok: true, json: async () => url.endsWith('/sessions') ? { token: 'second-session' } : { username } };
    }
  });
  vm.runInContext(readFileSync(new URL('../site/dist/i18n.js', import.meta.url), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('../site/dist/authorize.js', import.meta.url), 'utf8'), context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  if (manual) {
    elements['device-code-input'].value = 'A1B2C3D4E5F6';
    elements['device-code-form'].handler({ preventDefault() {} });
  }
  await settle();
  assert.equal(elements.identity.textContent, 'Account: FirstPlayer');
  context.window.SiteI18n.setLanguage('ru');
  assert.equal(elements['switch-account'].textContent, 'Войти другим аккаунтом');
  elements['switch-account'].handler();
  assert.equal(elements.actions.hidden, true);
  assert.equal(elements.login.hidden, false);
  assert.equal(elements.username.focused, true);
  assert.equal(elements.code.textContent, 'A1B2C3D4E5F6');
  elements.username.value = 'SecondPlayer'; elements.password.value = 'wrong password';
  await elements.login.handler({ preventDefault() {} });
  assert.equal(elements.message.textContent, 'Wrong password');
  assert.equal(elements.actions.hidden, true);
  assert.equal(saved.get('lce-live-token'), 'first-session');
  failLogin = false;
  await elements.login.handler({ preventDefault() {} });
  assert.equal(elements.identity.textContent, 'Аккаунт: SecondPlayer');
  assert.equal(elements.password.value, '');
  assert.equal(saved.get('lce-live-token'), 'first-session');
  await Promise.all([elements.allow.handler(), elements.allow.handler()]);
  const authorizations = calls.filter(call => call.url.endsWith('/device/authorize'));
  assert.equal(authorizations.length, 1);
  assert.equal(authorizations[0].options.headers.authorization, 'Bearer second-session');
  assert.deepEqual(JSON.parse(authorizations[0].options.body), { user_code: 'A1B2C3D4E5F6', allow: true });
  assert.ok(!calls.some(call => call.options.method === 'DELETE'));
  assert.equal(elements.actions.hidden, true);
});
