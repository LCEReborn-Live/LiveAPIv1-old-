const $ = id => document.getElementById(id);
const t = (source, values) => window.SiteI18n.t(source, values);
const authView = $('auth-view');
const accountView = $('account-view');
const authMessage = $('auth-message');
const accountMessage = $('account-message');
const localHost = ['localhost', '127.0.0.1'].includes(location.hostname);
const sameOriginApi = localHost || ['api.kerneldev.qzz.io', 'lcereborn.xyz', 'live.lcereborn.xyz', 'api.lcereborn.xyz'].includes(location.hostname);
const apiBase = sameOriginApi ? location.origin : 'https://api.kerneldev.qzz.io';
const tokenKey = 'lce-live-token';
let token = localStorage.getItem(tokenKey) || sessionStorage.getItem(tokenKey) || '';
if (token) localStorage.setItem(tokenKey, token);
sessionStorage.removeItem(tokenKey);
const isAccountPage = location.pathname === '/account';
if (isAccountPage) {
  document.body.classList.add('account-page');
  if (!token) location.replace('/#dashboard');
}
let authMode = 'login';
let presenceTimer = null;
let liveEvents = null;
let liveEventsReconnect = null;
let dashboardRefreshTimer = null;
let dashboardNeedsCosmetics = false;
let dashboardNeedsLeaderboards = false;
let leaderboardGeneration = 0;
let skinViewer = null;
let lastRelayRoom = null;
let onlineUsers = null;
let friendSearchTimer = null;
let friendSearchController = null;
let friendSearchSequence = 0;
if ('BroadcastChannel' in window) {
  const channel = new BroadcastChannel('lce-live-auth');
  channel.onmessage = event => {
    if (event.data?.type === 'request-session' && token && typeof event.data.nonce === 'string')
      channel.postMessage({ type: 'session', nonce: event.data.nonce, token });
  };
}

function setMessage(element, message, error = false) {
  element.textContent = message;
  element.classList.toggle('error', error);
}

function renderDashboardLabels() {
  const labels = {
    'notifications-kicker': 'НОВЫЕ СОБЫТИЯ',
    'notifications-title': 'Уведомления',
    'notifications-description': 'Приглашения в игру и заявки в друзья.',
    'leaderboard-kicker': 'СТАТИСТИКА ИГРОКОВ',
    'leaderboard-title': 'Таблица лидеров',
    'leaderboard-board-label': 'Статистика',
    'leaderboard-filter-label': 'Показать',
    'join-portable-help': 'Используешь portable-версию? Открой вкладку Profiles в обновлённом лаунчере и включи browser joins.'
  };
  for (const [id, source] of Object.entries(labels)) $(id).textContent = t(source);
  $('leaderboard-board').setAttribute('aria-label', t('Категория статистики'));
  $('leaderboard-filter').setAttribute('aria-label', t('Фильтр таблицы'));
  const boardLabels = ['Путешествия', 'Добыча', 'Фермерство', 'Сражения'];
  [...$('leaderboard-board').options].forEach((option, index) => { option.textContent = t(boardLabels[index]); });
  const filterLabels = ['Мои результаты', 'Друзья', 'Все игроки'];
  [...$('leaderboard-filter').options].forEach((option, index) => { option.textContent = t(filterLabels[index]); });
}
window.addEventListener('lce-language-change', () => {
  renderDashboardLabels();
  if (token && isAccountPage) void loadDashboard(false, true);
});
document.addEventListener('DOMContentLoaded', renderDashboardLabels, { once: true });

function apiUrl(path) {
  if (!apiBase) throw new Error(t('Укажите адрес API'));
  return new URL(`/v1${path}`, apiBase).href;
}

async function request(method, path, body) {
  const response = await fetch(apiUrl(path), {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let data;
  try { data = await response.json(); } catch { throw new Error(t('API вернул ответ {status}', { status: response.status })); }
  if (!response.ok) {
    if (response.status === 401 && path !== '/sessions') signOut(false);
    throw new Error(data.error || t('Ошибка {status}', { status: response.status }));
  }
  return data;
}

function renderOnlineUsers() {
  $('online-users').hidden = onlineUsers === null;
  $('online-users').textContent = onlineUsers === null ? '' : t('{count} в сети', { count: onlineUsers });
}

async function checkConnection() {
  try {
    const response = await fetch(apiUrl('/health'), { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error();
    const health = await response.json();
    onlineUsers = Number.isSafeInteger(health.online_users) && health.online_users >= 0 ? health.online_users : null;
    renderOnlineUsers();
    document.querySelector('.relay-panel').hidden = health.relay === 'disabled';
    $('service-state').textContent = t('Служба Live');
    $('service-state').parentElement.classList.add('is-online');
    $('service-state').parentElement.classList.remove('is-offline');
  } catch {
    onlineUsers = null;
    renderOnlineUsers();
    document.querySelector('.relay-panel').hidden = true;
    $('service-state').textContent = t('Нет соединения');
    $('service-state').parentElement.classList.remove('is-online');
    $('service-state').parentElement.classList.add('is-offline');
  }
}

function setAuthMode(mode) {
  authMode = mode;
  $('tab-login').classList.toggle('active', mode === 'login');
  $('tab-register').classList.toggle('active', mode === 'register');
  $('tab-login').setAttribute('aria-selected', mode === 'login');
  $('tab-register').setAttribute('aria-selected', mode === 'register');
  $('password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('auth-submit').firstChild.textContent = t(mode === 'login' ? 'Войти' : 'Создать аккаунт') + ' ';
  setMessage(authMessage, '');
}

function updateAccountNavigation() {
  const link = document.querySelector('.header-account');
  link.href = token ? '/account' : '#dashboard';
  link.lastElementChild.textContent = t(token ? 'Вернуться в кабинет' : 'Мой аккаунт');
  $('dashboard').hidden = !isAccountPage && Boolean(token);
  document.querySelector('.social-tile').href = token ? '/account#friends' : '#dashboard';
}

function signOut(clearRemote = true) {
  const old = token;
  token = '';
  localStorage.removeItem('lce-live-token');
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
  if (liveEvents) liveEvents.close();
  liveEvents = null;
  if (liveEventsReconnect) clearTimeout(liveEventsReconnect);
  liveEventsReconnect = null;
  if (dashboardRefreshTimer) clearTimeout(dashboardRefreshTimer);
  dashboardRefreshTimer = null;
  dashboardNeedsCosmetics = false;
  dashboardNeedsLeaderboards = false;
  leaderboardGeneration++;
  accountView.hidden = true;
  authView.hidden = false;
  updateAccountNavigation();
  if (clearRemote && old) {
    fetch(apiUrl('/sessions/current'), { method: 'DELETE', keepalive: true, headers: { authorization: `Bearer ${old}` } }).catch(() => {});
  }
  if (isAccountPage) location.replace('/#dashboard');
}

function startPresence() {
  if (presenceTimer) return;
  const update = () => { if (token) void request('POST', '/presence', { status: 'website' }).catch(() => {}); };
  update();
  presenceTimer = setInterval(update, 60 * 1000);
}

function scheduleRealtimeRefresh(refreshCosmetics = false, refreshLeaderboards = false) {
  dashboardNeedsCosmetics ||= refreshCosmetics;
  dashboardNeedsLeaderboards ||= refreshLeaderboards;
  if (dashboardRefreshTimer) clearTimeout(dashboardRefreshTimer);
  dashboardRefreshTimer = setTimeout(() => {
    const includeCosmetics = dashboardNeedsCosmetics;
    const includeLeaderboards = dashboardNeedsLeaderboards;
    dashboardRefreshTimer = null;
    dashboardNeedsCosmetics = false;
    dashboardNeedsLeaderboards = false;
    void loadDashboard(includeCosmetics, includeLeaderboards);
  }, 250);
}

async function connectLiveEvents() {
  if (!token || liveEvents || liveEventsReconnect) return;
  const session = token;
  try {
    const { ticket } = await request('POST', '/events/ticket');
    if (!token || token !== session) return;
    const url = new URL(apiUrl('/events'));
    url.searchParams.set('ticket', ticket);
    const stream = new EventSource(url.href);
    liveEvents = stream;
    stream.addEventListener('update', event => {
      let kind = '';
      try { kind = JSON.parse(event.data).kind || ''; } catch {}
      scheduleRealtimeRefresh(kind === 'cosmetics', kind === 'leaderboards');
    });
    stream.onerror = () => {
      stream.close();
      if (liveEvents === stream) liveEvents = null;
      if (token && !liveEventsReconnect) {
        liveEventsReconnect = setTimeout(() => {
          liveEventsReconnect = null;
          void connectLiveEvents();
        }, 3000);
      }
    };
  } catch {
    if (token === session && !liveEventsReconnect) {
      liveEventsReconnect = setTimeout(() => {
        liveEventsReconnect = null;
        void connectLiveEvents();
      }, 5000);
    }
  }
}

function empty(container, text) {
  const item = document.createElement('div');
  item.className = 'empty';
  item.textContent = text;
  container.replaceChildren(item);
}

function row(title, subtitle, actions = [], avatarUrl = null) {
  const item = document.createElement('div');
  item.className = 'item';
  const words = document.createElement('div');
  words.className = 'item-words';
  const strong = document.createElement('strong');
  strong.textContent = title;
  const small = document.createElement('small');
  small.textContent = subtitle;
  words.append(strong, small);
  const buttons = document.createElement('div');
  buttons.className = 'item-actions';
  for (const action of actions) {
    const button = document.createElement(action.href ? 'a' : 'button');
    if (action.href) { button.href = action.href; button.className = 'join-action'; }
    else button.type = 'button';
    button.textContent = action.label;
    button.addEventListener('click', action.run);
    buttons.append(button);
  }
  if (avatarUrl) {
    const avatar = new Image();
    avatar.className = 'item-avatar';
    avatar.alt = '';
    avatar.hidden = true;
    renderSkinFace(avatarUrl, avatar);
    item.append(avatar);
    const fallback = document.createElement('span');
    fallback.className = 'item-avatar avatar-placeholder';
    fallback.setAttribute('aria-hidden', 'true');
    fallback.textContent = title.slice(0, 1).toUpperCase();
    item.append(fallback);
  }
  item.append(words, buttons);
  return item;
}

function liveJoinAction(ownerId) {
  if (!Number.isSafeInteger(ownerId) || ownerId < 1) return null;
  const href = `lcereborn://join/${ownerId}`;
  return { label: t('Присоединиться'), href, run: () => {
    $('join-open-launcher').href = href;
    const dialog = $('join-dialog');
    if (!dialog.open) dialog.showModal();
  } };
}

// Original LCE icons downloaded from Minecraft Wiki and supplied by the user:
// Battle_Icon_LCE1.png, MG02_Mode_00_LCE1.png, Glide_Icon_LCE1.png.
const minigameIcons = {
  glide: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAGXRFWHRTb2Z0d2FyZQBBZG9iZSBJbWFnZVJlYWR5ccllPAAAAi1JREFUeNrsmr1OAkEUhR2WXXBBIRKlw8SY8AaoFAQfhcLWisTKysqEysKGcisLEhOIr2BpTWKBHUhiASo/rqxWyhl0cAJizJ7bHWbD7H7MvZyZvcLzvCU/hyAAAiAAAiAAAiCAj8jn90F73gh0NLoCut2+/1OCy8u2GNemacF4OGyDrtUuQQeWfB4E4HcAQfkDwzBAd7tPkOO9Xg/GHccBnU6nQWcymZlucHR1Drp/e4cXHJ5K9/cMw7YdEVwBBEAAP68B3W4HcqpUKsF4MpmcaULDCEFOBoN4C4PBk5aveD47Au22H/CCk7L8fYIrgAAI4PsaMC1arZZyXPYBE5sPISStN/9EjnMFEAABLLQGzOoD5PMH3fOY4PraXGsEU4AAWAMW6wO+qAr0AUwBAvCRD5jMeb0aQB/AFCCA360BsVgcdujFYlF5RpjL5eZcE9QR3t4E/Xh9A3r1pAw6EuF7AaYAAejUANd90fIB9Xpday8ghCdpvUNB+d3gVF/gvnIFEAABaNSA4XA403mAbpimiTne7ylzXtfryz1NXAEEQAD4Nyyf0+/s7oI2AobsE5R7g/e9A2jHcUShUPgkHkDmth0BHY/HQDcaDZivc3yg9P6p1BYYC/n5KpULroCFAhj/9VkD/kMN2Mtm8YIJb+0qN/CWhT1A3gi9eEDqQ7Qs7O0NhUJoVKQeomazqZw/kdhQ9iBVq+wVJgACUNUAAiAAAiAAAiAAAvBNvAkwAGbvzdczK1e/AAAAAElFTkSuQmCC',
  battle: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAGXRFWHRTb2Z0d2FyZQBBZG9iZSBJbWFnZVJlYWR5ccllPAAAAhNJREFUeNrsmz1IAmEYx+/KQaUICiQiOAM/OFxqCJeIA8+h5qC1hiAInNvbGsWmoFqDlpYaRBA3a6jt0IKQgkooyCKDoGt+HvQ9XryzC//P9vj6+eP5/+59D1RN07QViSoWi6ri4xoz0lK/Z0gZ8AKAQQcQ4A8UCgXSJ5NJ0mezWdtPTuCZj5/skfWv2wbp77d3MQEAAAACB/DM12o1vg/4UyfIZj4Y0zABAAAA3Uu1bdsp00IndNgnuHp26DXzNytbpH8rV1VMAAAAQHcH8Oq3E7zOPCYAAABAzgFeO+Hiu6X0M/OYAAAAADkHhBIzwicsaDHFTSc87mxKZX7quSX8/pZlYR8AAADgogNGF+fJ+nvl0lMn8H0Cz3wmkyF9qVSCAxABAPDwLMCdENlYJevN/WNXnaDrOulzuRzp8/m8VOYxAQAAAKQCXn8A39t3uEcodAImAAAAwF/7gF73Bbyiw0HhutvXfUwAAABAbw5YTkfIC7TJEFk/sihT7oTwwanwPJ9KpYSZNxKfpG88tUl/Vm3iLAAAAOCiA3jmjblxsn54/kCvy40PlZ3nbVHm+T08Xvw6r2sj5P3Wl6bJ88tXr1JOQAQAYNAdEIxHhRJY039oxq5fhJnnxR3glHHZ4k4wZifo962HMQEAAAASDnA6z7frd77+3yB3jtP9BEQAAOCAqNQNgf/mAEwAAACAsH4FGACbmQOEfEw3fAAAAABJRU5ErkJggg==',
  tumble: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAACXBIWXMAAAsTAAALEwEAmpwYAAA4GmlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPD94cGFja2V0IGJlZ2luPSLvu78iIGlkPSJXNU0wTXBDZWhpSHpyZVN6TlRjemtjOWQiPz4KPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iQWRvYmUgWE1QIENvcmUgNS42LWMxMTEgNzkuMTU4MzI1LCAyMDE1LzA5LzEwLTAxOjEwOjIwICAgICAgICAiPgogICA8cmRmOlJERiB4bWxuczpyZGY9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkvMDIvMjItcmRmLXN5bnRheC1ucyMiPgogICAgICA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIgogICAgICAgICAgICB4bWxuczp4bXA9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8iCiAgICAgICAgICAgIHhtbG5zOmRjPSJodHRwOi8vcHVybC5vcmcvZGMvZWxlbWVudHMvMS4xLyIKICAgICAgICAgICAgeG1sbnM6cGhvdG9zaG9wPSJodHRwOi8vbnMuYWRvYmUuY29tL3Bob3Rvc2hvcC8xLjAvIgogICAgICAgICAgICB4bWxuczp4bXBNTT0iaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wL21tLyIKICAgICAgICAgICAgeG1sbnM6c3RFdnQ9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZUV2ZW50IyIKICAgICAgICAgICAgeG1sbnM6dGlmZj0iaHR0cDovL25zLmFkb2JlLmNvbS90aWZmLzEuMC8iCiAgICAgICAgICAgIHhtbG5zOmV4aWY9Imh0dHA6Ly9ucy5hZG9iZS5jb20vZXhpZi8xLjAvIj4KICAgICAgICAgPHhtcDpDcmVhdG9yVG9vbD5BZG9iZSBQaG90b3Nob3AgQ0MgMjAxNSAoV2luZG93cyk8L3htcDpDcmVhdG9yVG9vbD4KICAgICAgICAgPHhtcDpDcmVhdGVEYXRlPjIwMTYtMDgtMTZUMTQ6NDU6MDgrMDE6MDA8L3htcDpDcmVhdGVEYXRlPgogICAgICAgICA8eG1wOk1vZGlmeURhdGU+MjAxNi0xMS0yM1QxNzowNDo1MFo8L3htcDpNb2RpZnlEYXRlPgogICAgICAgICA8eG1wOk1ldGFkYXRhRGF0ZT4yMDE2LTExLTIzVDE3OjA0OjUwWjwveG1wOk1ldGFkYXRhRGF0ZT4KICAgICAgICAgPGRjOmZvcm1hdD5pbWFnZS9wbmc8L2RjOmZvcm1hdD4KICAgICAgICAgPHBob3Rvc2hvcDpDb2xvck1vZGU+MzwvcGhvdG9zaG9wOkNvbG9yTW9kZT4KICAgICAgICAgPHhtcE1NOkluc3RhbmNlSUQ+eG1wLmlpZDo5ZTUzNWMxMi05YmM3LTZkNDktOGRhOS1mODRiYTJlYWIwYjg8L3htcE1NOkluc3RhbmNlSUQ+CiAgICAgICAgIDx4bXBNTTpEb2N1bWVudElEPnhtcC5kaWQ6OWU1MzVjMTItOWJjNy02ZDQ5LThkYTktZjg0YmEyZWFiMGI4PC94bXBNTTpEb2N1bWVudElEPgogICAgICAgICA8eG1wTU06T3JpZ2luYWxEb2N1bWVudElEPnhtcC5kaWQ6OWU1MzVjMTItOWJjNy02ZDQ5LThkYTktZjg0YmEyZWFiMGI4PC94bXBNTTpPcmlnaW5hbERvY3VtZW50SUQ+CiAgICAgICAgIDx4bXBNTTpIaXN0b3J5PgogICAgICAgICAgICA8cmRmOlNlcT4KICAgICAgICAgICAgICAgPHJkZjpsaSByZGY6cGFyc2VUeXBlPSJSZXNvdXJjZSI+CiAgICAgICAgICAgICAgICAgIDxzdEV2dDphY3Rpb24+Y3JlYXRlZDwvc3RFdnQ6YWN0aW9uPgogICAgICAgICAgICAgICAgICA8c3RFdnQ6aW5zdGFuY2VJRD54bXAuaWlkOjllNTM1YzEyLTliYzctNmQ0OS04ZGE5LWY4NGJhMmVhYjBiODwvc3RFdnQ6aW5zdGFuY2VJRD4KICAgICAgICAgICAgICAgICAgPHN0RXZ0OndoZW4+MjAxNi0wOC0xNlQxNDo0NTowOCswMTowMDwvc3RFdnQ6d2hlbj4KICAgICAgICAgICAgICAgICAgPHN0RXZ0OnNvZnR3YXJlQWdlbnQ+QWRvYmUgUGhvdG9zaG9wIENDIDIwMTUgKFdpbmRvd3MpPC9zdEV2dDpzb2Z0d2FyZUFnZW50PgogICAgICAgICAgICAgICA8L3JkZjpsaT4KICAgICAgICAgICAgPC9yZGY6U2VxPgogICAgICAgICA8L3htcE1NOkhpc3Rvcnk+CiAgICAgICAgIDx0aWZmOk9yaWVudGF0aW9uPjE8L3RpZmY6T3JpZW50YXRpb24+CiAgICAgICAgIDx0aWZmOlhSZXNvbHV0aW9uPjcyMDAwMC8xMDAwMDwvdGlmZjpYUmVzb2x1dGlvbj4KICAgICAgICAgPHRpZmY6WVJlc29sdXRpb24+NzIwMDAwLzEwMDAwPC90aWZmOllSZXNvbHV0aW9uPgogICAgICAgICA8dGlmZjpSZXNvbHV0aW9uVW5pdD4yPC90aWZmOlJlc29sdXRpb25Vbml0PgogICAgICAgICA8ZXhpZjpDb2xvclNwYWNlPjY1NTM1PC9leGlmOkNvbG9yU3BhY2U+CiAgICAgICAgIDxleGlmOlBpeGVsWERpbWVuc2lvbj42NDwvZXhpZjpQaXhlbFhEaW1lbnNpb24+CiAgICAgICAgIDxleGlmOlBpeGVsWURpbWVuc2lvbj42NDwvZXhpZjpQaXhlbFlEaW1lbnNpb24+CiAgICAgIDwvcmRmOkRlc2NyaXB0aW9uPgogICA8L3JkZjpSREY+CjwveDp4bXBtZXRhPgogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgIAo8P3hwYWNrZXQgZW5kPSJ3Ij8+c9kFAQAAACBjSFJNAAB6JQAAgIMAAPn/AACA6QAAdTAAAOpgAAA6mAAAF2+SX8VGAAADGElEQVR42uxbTWsTURSdyeTTpoW2NKkixBQjiKCti0gXRl0Esa6EIrh0LbhzIZqdghuX3Qn9A93aLrIwZKMWpLoQCYoaWjVJ/UInZjIzmed2zi288RmDi7lvdzPvzbycvHPuuTeJPnGmqPlHMTYhNIWx6fzQtf87hOJ82G9EC/lgAMIOQJRyvlKpwIRSqSS9QblchvXb1y+PVBM+3X8AzyusrUjnm4+3pOuZAgxA2DWAvkA5X6/XIc5msxBXq9WRakIQ5603TYjd3a8QpxcX+AQwAAyAggbQQTnfbrel84fVhGE5H52Z4hPAADAACrVxUD+AcrrRaEg14d6NZYjf3r47lA+Yu3NLkPtJOZ88nIP49fI17gcwBRgABQ2geXfyyk2pJhzNpSG+euEgxLUtzNOdh+tSTchcXILnnV1Ajq9u7EA89qwm5XxhbUWXXWcKMACsAUWlBdQn0O8FDrx7KVQ0gY4gzn/MH6MaImR5nk8AA8AAyDXg0nn0zq4wsP62cUGv50JsW32IPduB2Oz2Ma/PT0s3VHv+BeL0WAK9ezwG1+PJBMSpFLY4knHSANEHfAIYAAbAR4mehV4+EkHSGCStJqPIcT36C+Ju34Q4P2tIOU59QrO1T7rhHtGYR09aSm94/nSBTwADwAD4KFxenENEjBiZgRgNXA/ivo1GIW2YSvX8nlqA+IRmq0etP4iSRyoBIXC/HvmMv5H3xxRgAMLuAzwXvbzmDQjjMI97KAF/w3ld5gNWN3aC+gkCb0Y0QfPIflEkYoJPAAPAAPgpdO5khtQCyHmdaEBMx/o+N5uSev3pmf3AUdtBL//z++egPQoVn+AOPHieM0DSO8TXMAUYgLD7ACEwb37odAXW81ifB+X5XP6IjgRGDUm42FPcfPEe4uMF0jP0XJ1ojJJP2N7FfkVmKsm/D2AAGABfmhcC8+TSqYySt3/VNP/p/wOKJw5h/8HBWsXQiI/oWkrfRa4/7bAGMAAMgM8H0BcoR6gmjHqMj0+id7cxjztWl6ywpJy3XU/nE8AAMAB/7gP4BDAADECoxu8BAPCGLby6ESiyAAAAAElFTkSuQmCC'
};

function showFriendActivity(card, friend) {
  if (!friend.online || friend.presence !== 'minigame' || !Object.hasOwn(minigameIcons, friend.activity)) return;
  const status = card.querySelector('small');
  const label = document.createElement('span');
  label.textContent = status.textContent;
  const icon = new Image(24, 24);
  icon.className = 'presence-activity-icon';
  icon.src = minigameIcons[friend.activity];
  icon.alt = '';
  icon.setAttribute('aria-hidden', 'true');
  icon.onerror = () => { icon.hidden = true; };
  status.classList.add('presence-status');
  status.replaceChildren(icon, label);
}

function friendPresence(friend) {
  if (!friend.online) return t('Не в сети');
  const activities = { battle: 'Battle', tumble: 'Tumble', glide: 'Glide', build: 'Build' };
  if (friend.presence === 'minigame' && activities[friend.activity]) return t('В сети | В игре: {activity}', { activity: activities[friend.activity] });
  if (friend.presence === 'game') return t('В сети | В игре');
  if (friend.presence === 'website') return t('В сети | На сайте');
  return t('В сети | В лаунчере');
}

function skinUrl(userId, kind, version = 0) {
  const url = new URL(`/v1/users/${userId}/${kind}`, apiBase);
  if (version) url.searchParams.set('v', String(version));
  return url.href;
}

function renderSkinFace(url, imageElement) {
  const source = new Image();
  source.crossOrigin = 'anonymous';
  source.onload = () => {
    const face = document.createElement('canvas');
    face.width = 8;
    face.height = 8;
    const context = face.getContext('2d');
    context.imageSmoothingEnabled = false;
    context.drawImage(source, 8, 8, 8, 8, 0, 0, 8, 8);
    context.drawImage(source, 40, 8, 8, 8, 0, 0, 8, 8);
    imageElement.src = face.toDataURL('image/png');
    imageElement.hidden = false;
  };
  source.src = url;
}

function hideFriendSuggestions() {
  const list = $('friend-suggestions');
  if (!list) return;
  list.hidden = true;
  $('friend-name')?.setAttribute('aria-expanded', 'false');
}

function showFriendSuggestionMessage(message) {
  const list = $('friend-suggestions');
  const note = document.createElement('div');
  note.className = 'friend-suggestion-note';
  note.textContent = message;
  list.replaceChildren(note);
  list.hidden = false;
  $('friend-name').setAttribute('aria-expanded', 'true');
}

function renderFriendSuggestions(users) {
  const list = $('friend-suggestions');
  if (!users.length) {
    showFriendSuggestionMessage(t('Игроки не найдены'));
    return;
  }
  list.replaceChildren(...users.slice(0, 3).map(user => {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'friend-suggestion';
    option.setAttribute('role', 'option');
    option.setAttribute('aria-label', user.username);
    option.addEventListener('pointerdown', event => event.preventDefault());
    option.addEventListener('click', () => {
      $('friend-name').value = user.username;
      hideFriendSuggestions();
      $('friend-form').querySelector('button[type="submit"]').focus();
    });

    const avatarWrap = document.createElement('span');
    avatarWrap.className = 'friend-suggestion-avatar';
    const initials = document.createElement('span');
    initials.className = 'friend-suggestion-initial';
    initials.textContent = user.username.slice(0, 1).toUpperCase();
    const avatar = new Image();
    avatar.alt = '';
    avatar.hidden = true;
    avatar.addEventListener('load', () => initials.hidden = true);
    renderSkinFace(skinUrl(user.id, 'skin', user.cosmetics_updated_at || 0), avatar);
    avatarWrap.append(avatar, initials);

    const name = document.createElement('span');
    name.className = 'friend-suggestion-name';
    name.textContent = user.username;
    const addIcon = document.createElement('span');
    addIcon.className = 'friend-suggestion-icon';
    addIcon.setAttribute('aria-hidden', 'true');
    addIcon.innerHTML = '<svg class="icon"><use href="#icon-plus"/></svg>';
    option.append(avatarWrap, name, addIcon);
    return option;
  }));
  list.hidden = false;
  $('friend-name').setAttribute('aria-expanded', 'true');
}

async function searchFriendNames(prefix) {
  const sequence = ++friendSearchSequence;
  friendSearchController?.abort();
  friendSearchController = new AbortController();
  try {
    const url = new URL(apiUrl('/users/search'));
    url.searchParams.set('q', prefix);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` }, signal: friendSearchController.signal
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || t('Не удалось найти игроков'));
    if (sequence === friendSearchSequence && $('friend-name').value.trim() === prefix)
      renderFriendSuggestions(data.users || []);
  } catch (error) {
    if (error.name !== 'AbortError' && sequence === friendSearchSequence)
      showFriendSuggestionMessage(t('Не удалось найти игроков'));
  }
}

async function showCosmetics(user, cosmetics) {
  const imageUrl = skinUrl(user.id, 'skin', cosmetics.updated_at);
  const profileAvatar = $('profile-avatar');
  profileAvatar.hidden = true;
  if (cosmetics.skin) renderSkinFace(imageUrl, profileAvatar);
  const emptyPreview = $('skin-preview-empty');
  const previewWrap = $('skin-preview').parentElement;
  if (!window.skinview3d) {
    setMessage($('cosmetics-message'), t('Не удалось загрузить 3D предпросмотр'), true);
    return;
  }
  try {
    if (!skinViewer) {
      skinViewer = new skinview3d.SkinViewer({ canvas: $('skin-preview'), width: 260, height: 270 });
      skinViewer.autoRotate = true;
      skinViewer.animation = new skinview3d.WalkingAnimation();
    }
    if (cosmetics.skin) {
      await skinViewer.loadSkin(imageUrl);
      previewWrap.classList.add('has-skin');
      emptyPreview.hidden = true;
    } else {
      await skinViewer.loadSkin(null);
      previewWrap.classList.remove('has-skin');
      emptyPreview.hidden = false;
    }
    await skinViewer.loadCape(cosmetics.cape ? skinUrl(user.id, 'cape', cosmetics.updated_at) : null);
  } catch {
    setMessage($('cosmetics-message'), t('3D предпросмотр недоступен в этом браузере'), true);
  }
}

async function uploadCosmetic(kind, file) {
  const message = $('cosmetics-message');
  const maxBytes = 512 * 1024;
  const expected = kind === 'skin' ? [64, 64] : [64, 32];
  if (!file || file.type !== 'image/png' || file.size > maxBytes) {
    setMessage(message, t('Нужен PNG-файл размером до 512 КБ'), true);
    return;
  }
  const image = new Image();
  const localUrl = URL.createObjectURL(file);
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = localUrl;
    });
    if (image.naturalWidth !== expected[0] || image.naturalHeight !== expected[1]) {
      throw new Error(kind === 'skin' ? t('Размер скина должен быть 64×64 пикселя') : t('Размер плаща должен быть 64×32 пикселя'));
    }
    setMessage(message, t('Сохраняю…'));
    const response = await fetch(apiUrl(`/me/cosmetics/${kind}`), {
      method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'image/png' }, body: file
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || t('Ошибка {status}', { status: response.status }));
    const [me, cosmetics] = await Promise.all([request('GET', '/me'), request('GET', '/me/cosmetics')]);
    await showCosmetics(me, cosmetics);
    setMessage(message, kind === 'skin' ? t('Скин сохранён') : t('Плащ сохранён'));
  } catch (error) {
    setMessage(message, error.message || t('Не удалось загрузить PNG'), true);
  } finally {
    URL.revokeObjectURL(localUrl);
  }
}

async function action(method, path, body, success) {
  try {
    await request(method, path, body);
    setMessage(accountMessage, success);
    await loadDashboard(false, false);
  } catch (error) { setMessage(accountMessage, error.message, true); }
}

function renderNotifications(incoming, invitations) {
  const list = $('notifications-list');
  const notifications = [
    ...incoming.incoming.map(person => row(person.username, t('Хочет добавить тебя'), [
      { label: t('Принять'), run: () => action('POST', `/friends/requests/${person.id}/accept`, null, t('Заявка принята')) },
      { label: t('Отклонить'), run: () => action('DELETE', `/friends/requests/${person.id}`, null, t('Заявка отклонена')) }
    ], skinUrl(person.id, 'skin'))),
    ...invitations.invitations.map(invite => {
      const ownerId = Number(invite.owner_id);
      const join = liveJoinAction(ownerId);
      return row(invite.owner, t('Приглашает в мир: {world}', { world: invite.name }), [
        ...(join ? [join] : []),
        { label: t('Скрыть'), run: () => action('DELETE', `/game-invites/${ownerId}`, null, t('Приглашение скрыто')) }
      ], skinUrl(ownerId, 'skin'));
    })
  ];
  list.replaceChildren(...notifications);
  if (!notifications.length) empty(list, t('Новых уведомлений нет.'));
  $('notification-count').textContent = String(notifications.length);
}

async function loadLeaderboard() {
  if (!token || !isAccountPage) return;
  const generation = ++leaderboardGeneration;
  const board = $('leaderboard-board').value;
  const filter = $('leaderboard-filter').value;
  const list = $('leaderboard-list');
  setMessage($('leaderboard-message'), t('Загружаю таблицу…'));
  try {
    const params = new URLSearchParams({ board, filter, start: '1', count: '15' });
    const result = await request('GET', `/leaderboards?${params}`);
    if (generation !== leaderboardGeneration || !token) return;
    $('leaderboard-count').textContent = String(result.total || 0);
    const entries = result.rows.map(entry => row(
      `#${entry.rank} ${entry.username}`,
      Array.isArray(entry.values) ? entry.values.map(value => Number(value).toLocaleString()).join(' · ') : '',
      [], skinUrl(entry.user_id, 'skin')
    ));
    list.replaceChildren(...entries);
    if (!entries.length) empty(list, t('Пока нет результатов.'));
    setMessage($('leaderboard-message'), '');
  } catch (error) {
    if (generation !== leaderboardGeneration) return;
    $('leaderboard-count').textContent = '0';
    empty(list, t('Не удалось загрузить таблицу.'));
    setMessage($('leaderboard-message'), error.message, true);
  }
}

async function loadDashboard(refreshCosmetics = true, refreshLeaderboards = true) {
  if (!token) return;
  try {
    if (!isAccountPage) {
      await request('GET', '/me');
      updateAccountNavigation();
      startPresence();
      return;
    }
    const [me, friends, incoming, sent, catalog, invitations, cosmetics] = await Promise.all([
      request('GET', '/me'), request('GET', '/friends'), request('GET', '/friends/requests'),
      request('GET', '/friends/requests/sent'), request('GET', '/servers'), request('GET', '/game-invites'),
      refreshCosmetics ? request('GET', '/me/cosmetics') : Promise.resolve(null)
    ]);
    $('account-name').textContent = me.username;
    $('profile-initial').textContent = me.username.slice(0, 1).toUpperCase();
    if (refreshCosmetics) await showCosmetics(me, cosmetics);
    authView.hidden = true;
    accountView.hidden = false;
    startPresence();
    void connectLiveEvents();
    renderNotifications(incoming, invitations);
    if (refreshLeaderboards) void loadLeaderboard();
    $('friend-count').textContent = friends.friends.length;
    $('server-count').textContent = catalog.servers.length;
    const onlineCount = friends.friends.filter(friend => friend.online).length;
    $('online-friend-count').textContent = onlineCount;
    $('summary-world-count').textContent = catalog.servers.length;
    $('summary-request-count').textContent = incoming.incoming.length;
    $('nav-friend-count').textContent = onlineCount;
    $('nav-friend-count').hidden = onlineCount === 0;
    $('nav-request-count').textContent = incoming.incoming.length;
    $('nav-request-count').hidden = incoming.incoming.length === 0;
    const friendList = $('friends-list');
    const sortedFriends = [...friends.friends].sort((a, b) => Number(b.online) - Number(a.online) || a.username.localeCompare(b.username));
    friendList.replaceChildren(...sortedFriends.map(friend => {
      const actions = [
        { label: t('Удалить'), run: () => action('DELETE', `/friends/${friend.id}`, null, t('Друг удалён')) }
      ];
      const world = catalog.servers.find(server => server.owner_id === friend.id && (server.direct || server.relay));
      const join = friend.online && world && friend.id !== me.id ? liveJoinAction(friend.id) : null;
      if (join) actions.unshift(join);
      const card = row(friend.username, `${friend.online ? '● ' : ''}${friendPresence(friend)}`, actions,
        skinUrl(friend.id, 'skin', friend.cosmetics_updated_at || 0));
      card.classList.add('friend-card', friend.online ? 'is-online' : 'is-offline');
      showFriendActivity(card, friend);
      return card;
    }));
    if (!friends.friends.length) empty(friendList, t('Пока нет друзей. Добавь первого по имени.'));
    const requestList = $('requests-list');
    requestList.replaceChildren(
      ...incoming.incoming.map(person => row(person.username, t('Хочет добавить тебя'), [
        { label: t('Принять'), run: () => action('POST', `/friends/requests/${person.id}/accept`, null, t('Заявка принята')) },
        { label: t('Отклонить'), run: () => action('DELETE', `/friends/requests/${person.id}`, null, t('Заявка отклонена')) }
      ], skinUrl(person.id, 'skin'))),
      ...sent.sent.map(person => row(person.username, t('Заявка отправлена'), [
        { label: t('Отменить'), run: () => action('DELETE', `/friends/requests/sent/${person.id}`, null, t('Заявка отменена')) }
      ], skinUrl(person.id, 'skin')))
    );
    if (!incoming.incoming.length && !sent.sent.length) empty(requestList, t('Новых заявок нет.'));
    const serverList = $('servers-list');
    serverList.replaceChildren(...catalog.servers.map(server => {
      const direct = server.direct ? `${server.direct.address}:${server.direct.port}` : null;
      const relay = server.relay ? `${server.relay.address}:${server.relay.port}` : null;
      return row(server.name, `${server.owner} · ${direct ? t('Прямой: {address}', { address: direct }) : ''}${direct && relay ? ' · ' : ''}${relay ? `Relay: ${relay}` : ''}`,
        [...(server.owner_id !== me.id && (server.direct || server.relay) && liveJoinAction(server.owner_id) ? [liveJoinAction(server.owner_id)] : []),
        { label: t('Копировать адрес'), run: async () => {
          try { await navigator.clipboard.writeText(direct || relay || ''); setMessage(accountMessage, t('Адрес скопирован')); }
          catch { setMessage(accountMessage, t('Не удалось скопировать адрес'), true); }
        } }]);
    }));
    if (!catalog.servers.length) empty(serverList, t('Серверов пока нет.'));
  } catch (error) { setMessage(accountMessage, error.message, true); }
}

$('tab-login').addEventListener('click', () => setAuthMode('login'));
$('tab-register').addEventListener('click', () => setAuthMode('register'));
$('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  const username = $('username').value.trim();
  const password = $('password').value;
  setMessage(authMessage, t('Подключаемся…'));
  try {
    if (authMode === 'register') await request('POST', '/accounts', { username, password });
    const session = await request('POST', '/sessions', { username, password });
    token = session.token;
    localStorage.setItem('lce-live-token', token);
    $('password').value = '';
    setMessage(authMessage, '');
    location.assign('/account');
  } catch (error) { setMessage(authMessage, error.message, true); }
});
$('join-close').addEventListener('click', () => $('join-dialog').close());
$('join-dialog').addEventListener('click', event => {
  if (event.target === $('join-dialog')) {
    const box = event.target.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) event.target.close();
  }
});
$('logout').addEventListener('click', () => signOut());
$('refresh-data').addEventListener('click', () => void loadDashboard());
$('leaderboard-board').addEventListener('change', () => void loadLeaderboard());
$('leaderboard-filter').addEventListener('change', () => void loadLeaderboard());
$('skin-file').addEventListener('change', event => {
  const file = event.target.files?.[0];
  if (file) void uploadCosmetic('skin', file);
  event.target.value = '';
});
$('cape-file').addEventListener('change', event => {
  const file = event.target.files?.[0];
  if (file) void uploadCosmetic('cape', file);
  event.target.value = '';
});
async function removeCosmetic(kind) {
  try {
    await request('DELETE', `/me/cosmetics/${kind}`);
    const [me, cosmetics] = await Promise.all([request('GET', '/me'), request('GET', '/me/cosmetics')]);
    await showCosmetics(me, cosmetics);
    setMessage($('cosmetics-message'), kind === 'skin' ? t('Скин удалён') : t('Плащ удалён'));
  } catch (error) { setMessage($('cosmetics-message'), error.message, true); }
}
$('skin-remove').addEventListener('click', () => void removeCosmetic('skin'));
$('cape-remove').addEventListener('click', () => void removeCosmetic('cape'));
$('friend-form').addEventListener('submit', event => {
  event.preventDefault();
  const username = $('friend-name').value.trim();
  if (friendSearchTimer) clearTimeout(friendSearchTimer);
  friendSearchController?.abort();
  hideFriendSuggestions();
  $('friend-name').value = '';
  void action('POST', '/friends/requests', { username }, t('Заявка отправлена'));
});
$('friend-name').addEventListener('input', event => {
  if (friendSearchTimer) clearTimeout(friendSearchTimer);
  friendSearchController?.abort();
  const prefix = event.target.value.trim();
  if (prefix.length < 2 || !/^[A-Za-z0-9_]+$/.test(prefix) || !token) {
    hideFriendSuggestions();
    return;
  }
  friendSearchTimer = setTimeout(() => void searchFriendNames(prefix), 250);
});
$('friend-name').addEventListener('keydown', event => {
  if (event.key === 'Escape') hideFriendSuggestions();
  if (event.key === 'ArrowDown' && !$('friend-suggestions').hidden) {
    event.preventDefault();
    $('friend-suggestions').querySelector('.friend-suggestion')?.focus();
  }
});
$('friend-suggestions').addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    hideFriendSuggestions();
    $('friend-name').focus();
    return;
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const options = [...$('friend-suggestions').querySelectorAll('.friend-suggestion')];
  const index = options.indexOf(document.activeElement);
  const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
  event.preventDefault();
  if (next >= 0 && next < options.length) options[next].focus();
  else if (event.key === 'ArrowUp' && index === 0) $('friend-name').focus();
});
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('#friend-form, #friend-suggestions')) hideFriendSuggestions();
});
$('server-form').addEventListener('submit', event => {
  event.preventDefault();
  void action('PUT', '/servers/mine', {
    name: $('server-name').value.trim(), address: $('server-address').value.trim(), port: Number($('server-port').value)
  }, t('Сервер опубликован'));
});
$('relay-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const room = await request('POST', '/relay/rooms', { name: $('relay-name').value.trim() });
    lastRelayRoom = room;
    renderRelayResult();
    $('relay-result').hidden = false;
    setMessage(accountMessage, t('Relay комната создана'));
    await loadDashboard();
  } catch (error) { setMessage(accountMessage, error.message, true); }
});

function renderRelayResult() {
  if (!lastRelayRoom) return;
  const room = lastRelayRoom;
  const tlsSetup = room.tls ? '$env:LIVE_RELAY_TLS = "1"\n' : '';
  const command = `${tlsSetup}node src/relay-agent.js ${room.id} ${room.secret} ${room.address} ${room.control_port} 25570`;
  $('relay-result').textContent = t('Комната: {id}\nАдрес игроков: {address}\nКоманды на машине хоста (PowerShell):\n{command}\n\nСохраните секрет сейчас: повторно API его не покажет.', {
    id: room.id, address: `${room.address}:${room.port}`, command
  });
}

window.addEventListener('lce-language-change', () => {
  renderOnlineUsers();
  updateAccountNavigation();
  setAuthMode(authMode);
  setMessage(accountMessage, '');
  setMessage($('cosmetics-message'), '');
  renderRelayResult();
  $('service-state').textContent = t($('service-state').parentElement.classList.contains('is-online') ? 'Служба Live' : 'Нет соединения');
  if (token) void loadDashboard(false);
});

function markNavigation() {
  const selected = isAccountPage ? location.hash.slice(1) || 'friends' : 'home';
  for (const link of document.querySelectorAll('[data-nav]')) {
    const active = link.dataset.nav === selected;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (location.hash === '#connection-tools') $('connection-tools').open = true;
}
window.addEventListener('hashchange', markNavigation);
markNavigation();
updateAccountNavigation();
void checkConnection();
setInterval(() => void checkConnection(), 15000);
if (token) void loadDashboard();

