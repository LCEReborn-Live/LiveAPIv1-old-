const { chromium } = require('playwright');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.BROWSER_EXECUTABLE || undefined, headless: true
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    const origin = process.env.LCE_VERIFY_PUBLIC ? 'https://lcereborn.xyz' : 'http://lce.test';
    const authorizations = [];
    await page.route(origin + '/**', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.pathname.startsWith('/v1/')) {
        if (url.pathname === '/v1/device/authorize') authorizations.push({ token: request.headers().authorization, body: request.postDataJSON() });
        const data = url.pathname === '/v1/sessions' ? { token: 'second-session' }
          : { username: request.headers().authorization === 'Bearer first-session' ? 'FirstPlayer' : 'SecondPlayer' };
        return route.fulfill({ json: data });
      }
      if (process.env.LCE_VERIFY_PUBLIC) return route.continue();
      const file = url.pathname === '/authorize' ? 'authorize.html' : url.pathname.slice(1);
      const contentType = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css'
        : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
      try { await route.fulfill({ body: await fs.readFile(path.join(__dirname, '../site/dist', file)), contentType }); }
      catch { await route.fulfill({ status: 404, body: '' }); }
    });
    await page.addInitScript(() => {
      localStorage.setItem('lce-live-token', 'first-session');
      localStorage.setItem('lce-live-language', 'ru');
    });
    await page.goto(origin + '/authorize#A1B2C3D4E5F6');
    await page.getByText('Аккаунт: FirstPlayer', { exact: true }).waitFor();
    await page.screenshot({ path: path.join(__dirname, '../authorize-switch-desktop.png'), fullPage: true });
    await page.getByRole('button', { name: 'Войти другим аккаунтом', exact: true }).click();
    await page.locator('#username').fill('SecondPlayer');
    await page.locator('#password').fill('test password');
    await page.locator('#login-submit').click();
    await page.getByText('Аккаунт: SecondPlayer', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('lce-live-token')), 'first-session');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(__dirname, '../authorize-switch-mobile.png'), fullPage: true });
    assert.ok(await page.locator('#switch-account').evaluate(element => {
      const box = element.getBoundingClientRect();
      return box.left >= 0 && box.right <= window.innerWidth;
    }));
    await page.locator('#allow').click();
    await page.getByText('Доступ разрешён. Вернись в лаунчер.', { exact: true }).waitFor();
    assert.deepEqual(authorizations, [{ token: 'Bearer second-session', body: { user_code: 'A1B2C3D4E5F6', allow: true } }]);
    console.log('PASS: desktop/mobile account switch, original browser session retained, second account authorization');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
