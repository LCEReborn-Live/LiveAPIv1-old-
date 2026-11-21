import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../site/dist/i18n.js', import.meta.url), 'utf8');

function openPage(storage) {
  const texts = ['Your world.', '  My account ', 'Sign in'].map(nodeValue => ({ nodeValue, parentElement: { tagName: 'P' } }));
  const attributes = new Map([['placeholder', 'Your username']]);
  const input = { tagName: 'INPUT', hasAttribute: key => attributes.has(key),
    getAttribute: key => attributes.get(key), setAttribute: (key, value) => attributes.set(key, value) };
  const buttons = ['en', 'ru'].map(language => ({ dataset: { language }, attributes: {},
    setAttribute(key, value) { this.attributes[key] = value; }, addEventListener(_name, handler) { this.click = handler; } }));
  const events = [];
  let ready;
  const document = { documentElement: {},
    addEventListener(_event, handler) { ready = handler; },
    createTreeWalker() { let i = 0; return { nextNode: () => texts[i++] || null }; },
    querySelectorAll: selector => selector === '[data-language]' ? buttons : [input]
  };
  const window = { dispatchEvent: event => events.push(event.type) };
  const context = vm.createContext({ document, window, NodeFilter: { SHOW_TEXT: 4 }, Event,
    navigator: { language: 'ru-RU' }, localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } });
  vm.runInContext(script, context);
  ready();
  return { document, window, texts, attributes, buttons, events };
}

test('English is default; switching translates text/attributes and persists across pages', () => {
  const saved = new Map();
  const page = openPage(saved);
  assert.equal(page.document.documentElement.lang, 'en');
  assert.equal(page.texts[0].nodeValue, 'Your world.');
  assert.equal(page.buttons[0].attributes['aria-pressed'], 'true');
  page.buttons[1].click();
  assert.equal(page.document.documentElement.lang, 'ru');
  assert.equal(page.texts[0].nodeValue, 'Твой мир.');
  assert.equal(page.texts[1].nodeValue, '  Мой аккаунт ');
  assert.equal(page.attributes.get('placeholder'), 'Твой ник');
  assert.equal(saved.get('lce-live-language'), 'ru');
  assert.equal(page.window.SiteI18n.t('В сети | В игре: {activity}', { activity: 'Tumble' }), 'В сети | В игре: Tumble');
  const second = openPage(saved);
  assert.equal(second.document.documentElement.lang, 'ru');
  second.buttons[0].click();
  assert.equal(second.texts[0].nodeValue, 'Your world.');
  assert.equal(second.attributes.get('placeholder'), 'Your username');
  assert.equal(second.window.SiteI18n.t('В сети | В игре: {activity}', { activity: 'Tumble' }), 'Online | In game: Tumble');
  assert.deepEqual(second.events, ['lce-language-change']);
});

test('account and launcher authorization ship English HTML and both language controls', () => {
  for (const file of ['account.html', 'authorize.html']) {
    const html = readFileSync(new URL(`../site/dist/${file}`, import.meta.url), 'utf8');
    assert.match(html, /<html\b[^>]*\blang="en"/);
    assert.match(html, /data-language="en"/);
    assert.match(html, /data-language="ru"/);
    assert.match(html, /src="\/i18n.js\?v=[^"]+"/);
    assert.doesNotMatch(html, /[А-Яа-яЁё]/);
  }
});
