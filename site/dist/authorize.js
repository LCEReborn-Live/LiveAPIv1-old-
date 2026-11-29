const t = (source, values) => window.SiteI18n.t(source, values);
let code = location.hash.slice(1).toUpperCase();
const codeForm = document.getElementById('device-code-form');
const codeInput = document.getElementById('device-code-input');
const message = document.getElementById('message');
const identity = document.getElementById('identity');
const login = document.getElementById('login');
const actions = document.getElementById('actions');
const switchAccount = document.getElementById('switch-account');
let alternateAccount = false;
let accountRevision = 0;
let completed = false;
let submitting = false;
let register = false;
let token = localStorage.getItem('lce-live-token') || sessionStorage.getItem('lce-live-token') || '';
let identityText = 'Проверяем аккаунт…';
let identityValues = {};
document.getElementById('code').textContent = code || '—';

function renderAuthorization() {
  switchAccount.textContent = t('Войти другим аккаунтом');
  identity.textContent = t(identityText, identityValues);
  document.getElementById('login-submit').textContent = t(register ? 'Создать аккаунт' : 'Войти');
  document.getElementById('auth-switch').textContent = t(register ? 'Уже есть аккаунт? Войти' : 'Нет аккаунта? Создайте!');
  document.getElementById('password').autocomplete = register ? 'new-password' : 'current-password';
}

function setIdentity(source, values = {}) {
  identityText = source;
  identityValues = values;
  renderAuthorization();
}

async function api(method, path, body) {
  const response = await fetch(`/v1${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || t('Ошибка запроса'));
  return data;
}
codeForm.addEventListener('submit', event => {
  event.preventDefault();
  const entered = codeInput.value.trim().toUpperCase();
  if (!/^[A-F0-9]{12}$/.test(entered)) {
    message.textContent = t('Enter the 12-character code shown on your device.');
    return;
  }
  code = entered;
  document.getElementById('code').textContent = code;
  message.textContent = '';
  void showAccount();
});

async function showAccount() {
  if (completed || submitting) return;
  const revision = ++accountRevision;
  actions.hidden = true;
  codeForm.hidden = Boolean(code);
  if (!code) {
    setIdentity('Enter the 12-character code shown on your device.');
    return;
  }
  if (!/^[A-F0-9]{12}$/.test(code)) { setIdentity('Ссылка недействительна.'); return; }
  if (token) {
    try {
      const user = await api('GET', '/me');
      if (revision !== accountRevision || completed) return;
      setIdentity('Аккаунт: {username}', { username: user.username });
      login.hidden = true;
      actions.hidden = false;
      return;
    } catch { if (revision !== accountRevision) return; token = ''; }
  }
  setIdentity('Войди в свой аккаунт LCE Live.');
  login.hidden = false;
}
login.addEventListener('submit', async event => {
  event.preventDefault();
  if (submitting || completed) return;
  submitting = true;
  document.getElementById('login-submit').disabled = true;
  try {
    if (register) await api('POST', '/accounts', { username: document.getElementById('username').value.trim(), password: document.getElementById('password').value });
    const result = await api('POST', '/sessions', { username: document.getElementById('username').value.trim(), password: document.getElementById('password').value });
    token = result.token;
    // A second launcher account must not replace the browser's main session.
    if (!alternateAccount) localStorage.setItem('lce-live-token', token);
    document.getElementById('password').value = '';
    message.textContent = '';
    submitting = false;
    await showAccount();
  } catch (error) { message.textContent = error.message; }
  finally { submitting = false; document.getElementById('login-submit').disabled = false; }
});
switchAccount.addEventListener('click', () => {
  if (submitting || completed) return;
  alternateAccount = true;
  ++accountRevision;
  token = '';
  register = false;
  actions.hidden = true;
  login.hidden = false;
  document.getElementById('username').value = '';
  document.getElementById('password').value = '';
  message.textContent = '';
  setIdentity('Войди в свой аккаунт LCE Live.');
  document.getElementById('username').focus();
});
document.getElementById('auth-switch').addEventListener('click', () => {
  register = !register;
  renderAuthorization();
  message.textContent = '';
});
for (const [id, allow] of [['allow', true], ['deny', false]]) document.getElementById(id).addEventListener('click', async () => {
  if (submitting || completed || !token || actions.hidden) return;
  submitting = true;
  for (const button of ['allow', 'deny', 'switch-account']) document.getElementById(button).disabled = true;
  try {
    await api('POST', '/device/authorize', { user_code: code, allow });
    actions.hidden = true;
    completed = true;
    ++accountRevision;
    setIdentity(allow ? (location.hash ? 'Доступ разрешён. Вернись в лаунчер.' : 'Access allowed. Return to your console.') : 'Доступ отклонён.');
  } catch (error) { message.textContent = error.message; }
  finally {
    submitting = false;
    for (const button of ['allow', 'deny', 'switch-account']) document.getElementById(button).disabled = false;
  }
});
window.addEventListener('lce-language-change', renderAuthorization);
if (!token && 'BroadcastChannel' in window) {
  const channel = new BroadcastChannel('lce-live-auth');
  const nonce = crypto.randomUUID();
  channel.onmessage = event => {
    if (event.data?.type === 'session' && event.data.nonce === nonce && !token && !alternateAccount && !submitting && !completed) {
      token = event.data.token;
      channel.close();
      void showAccount();
    }
  };
  channel.postMessage({ type: 'request-session', nonce });
  setTimeout(() => { channel.close(); void showAccount(); }, 800);
} else void showAccount();
