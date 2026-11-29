(() => {
  const translations = {
    'Войти другим аккаунтом': 'Sign in with another account',
    'ПРОДОЛЖАЕМ ИГРАТЬ ВМЕСТЕ': 'LEGACY CONSOLE. BACK TOGETHER.', 'Некоторые игры — как дом.': 'Some games feel like home.',
    'Миры, которые ты помнишь. Друзья, с которыми играешь.': 'The worlds you remember. The friends you play with.', 'Legacy Console Edition снова объединяет нас.': 'Legacy Console Edition, connected again.',
    'В игре': 'In the game', 'Скачать': 'Download', 'Бесплатно и с открытым исходным кодом': 'Free and open source', 'Заглянуть в игру': 'Take a look inside',
    'ДРУЗЬЯ ПРЯМО В ИГРЕ': 'FRIENDS, RIGHT IN THE GAME', '01 / ВМЕСТЕ': '01 / TOGETHER', 'Твои друзья.': 'Your friends.', 'На расстоянии кнопки.': 'One button away.',
    'Узнай, кто в сети, отправь приглашение и присоединись к миру друга. Друзья, заявки и приглашения встроены прямо в игру.': "See who's online, send an invitation and join their world. Your friends, requests and invitations are built into the game.",
    'Продолжай играть. Live позаботится о подключении.': 'Keep playing. Live takes care of the connection.',
    'СЛЕДУЮЩИЙ РАУНД НАЧИНАЕТСЯ ЗДЕСЬ': 'THE NEXT ROUND STARTS HERE', '02 / ЕЩЁ ОДИН РАУНД': '02 / ONE MORE ROUND',
    'Три знакомых способа играть. Найди матч прямо в игре, позови друзей и сыграйте ещё один раунд.': 'Three familiar ways to play. Find a match from the game, bring your friends and go for another round.',
    'ЗНАКОМЫЙ ГОЛОС': 'A FAMILIAR VOICE', '03 / ОСТАВАЙТЕСЬ НА СВЯЗИ': '03 / STAY IN TOUCH', 'Хорошая игра.': 'Good games.', 'Ещё лучше вместе.': 'Better company.',
    'Общайтесь во время игры с помощью встроенного голосового чата. Приглашения и заявки появляются прямо в игре.': "Talk while you play with built-in voice chat. Invitations and friend requests appear in-game, so you don't have to leave the moment.",
    'КАЖДОЕ ПРИКЛЮЧЕНИЕ ВАЖНО': 'EVERY ADVENTURE COUNTS', '04 / ТВОЙ ПРОГРЕСС': '04 / YOUR PROGRESS', 'Место в': 'A place on', 'таблице лидеров.': 'the leaderboard.',
    'Сравнивай свои результаты с друзьями и другими игроками. Путешествия, постройки и сражения — часть твоей истории.': 'Compare your progress with friends and the community. Your travels, builds and battles are part of your story.',
    'Посмотреть таблицу лидеров': 'View leaderboards', 'Следующая игра начинается здесь.': 'Your next session starts here.', 'Скачай лаунчер. Войди в аккаунт. Увидимся в игре.': 'Get the launcher. Sign in. See you in the game.',
    'Скачать LCEReborn Live': 'Download LCEReborn Live', 'Установщик Windows, portable и Linux AppImage': 'Windows installer, portable & Linux AppImage',
    'Вернуться на главную': 'Back to home', 'ТВОЙ АККАУНТ': 'YOUR ACCOUNT', 'Твои друзья, твой скин и твоё место в игре.': 'Your friends, your skin, your place in the game.',
    'С возвращением': 'Welcome back', 'в игру.': 'to the game.', 'Благодарности и лицензия': 'Credits & license', 'Исходный код сайта': 'Website source', 'Сайт основан на neoLegacy': 'Website based on neoLegacy',
    'Пропустить к содержимому': 'Skip to content', 'Открыть игру': 'Explore the game', 'Игровой скриншот': 'Game screenshot',
    'НОВЫЕ СОБЫТИЯ': 'NEW ACTIVITY', 'Уведомления': 'Notifications', 'Приглашения в игру и заявки в друзья.': 'Game invites and friend requests.',
    'СТАТИСТИКА ИГРОКОВ': 'PLAYER STATS', 'Таблица лидеров': 'Leaderboards', 'Статистика': 'Board', 'Категория статистики': 'Statistics category',
    'Путешествия': 'Travel', 'Добыча': 'Mining', 'Фермерство': 'Farming', 'Сражения': 'Combat', 'Показать': 'Show', 'Фильтр таблицы': 'Leaderboard filter',
    'Мои результаты': 'My score', 'Друзья': 'Friends', 'Все игроки': 'Overall', 'Приглашает в мир: {world}': 'Invited you to {world}', 'Скрыть': 'Dismiss',
    'Новых уведомлений нет.': 'No new notifications.', 'Загружаю таблицу…': 'Loading leaderboard…', 'Пока нет результатов.': 'No scores yet.',
    'Не удалось загрузить таблицу.': 'Could not load leaderboard.',
    'Используешь portable-версию? Открой вкладку Profiles в обновлённом лаунчере и включи browser joins.': 'Using a portable copy? Open Profiles in the updated launcher and enable browser joins.',
    'Место для совместной игры': 'A place to play together', 'Главная': 'Home', 'Миры': 'Worlds', 'Мой персонаж': 'My character',
    'Вернуться в кабинет': 'Back to dashboard',
    'Создано с любовью': 'Made with love',
    'Присоединиться': 'Join', 'Продолжим в лаунчере.': 'Continue in the launcher.', 'Закрыть': 'Close', 'Открыть лаунчер': 'Open launcher',
    'Игроки не найдены': 'No players found', 'Не удалось найти игроков': 'Could not search players', 'Подсказки игроков': 'Player suggestions',
    'Нужен лаунчер версии 1.1.2 или новее.': 'Requires launcher 1.1.2 or later.',
    'Браузер может попросить открыть LCEReborn Live. Войдите там в аккаунт, чтобы присоединиться к миру друга.': "Your browser may ask to open LCEReborn Live. Sign in there to join your friend's world.",
    'Используете portable-версию? Откройте Friends в обновлённом лаунчере и нажмите Enable browser joins.': 'Using a portable copy? Open Friends in the updated launcher and select Enable browser joins.',
    'Уже играете? Для подключения вернитесь в главное меню игры.': "Already playing? Return to the game's main menu to join.",
    'ОСТАВАЙТЕСЬ НА СВЯЗИ': 'STAY IN TOUCH', 'Рабочий голосовой чат.': 'Working voice chat.', 'Общайтесь с друзьями во время игры.': 'Talk with your friends while you play.', 'Голосовой чат в игре LCEReborn Live': 'In-game voice chat in LCEReborn Live',
    '{count} в сети': '{count} online', 'Активные аккаунты на сайте, в лаунчере и игре': 'Active accounts across the website, launcher and game',
    'ВНУТРИ ИГРЫ': 'INSIDE THE GAME', 'Немного о том, что тебя ждёт.': 'A little of what awaits.', 'Настоящие моменты из LCEReborn Live.': 'Real moments from LCEReborn Live.',
    'ИГРАЙТЕ ВМЕСТЕ': 'PLAY TOGETHER', 'Найди свой следующий матч.': 'Find your next match.', 'Battle, Tumble, Glide. Ещё один раунд с друзьями.': 'Battle, Tumble, Glide. One more round with friends.',
    'ОСТАВЬ СВОЙ СЛЕД': 'MAKE YOUR MARK', 'Место в таблице лидеров.': 'A place on the board.', 'Твои приключения — в глобальных таблицах лидеров.': 'Your adventures, shared on the global leaderboards.',
    'Поиск матча в мини-играх LCEReborn Live': 'Mini-game matchmaking in LCEReborn Live', 'Глобальная таблица игроков LCEReborn Live': 'Global player leaderboards in LCEReborn Live',
    'Всё для следующей игры.': 'Made for your next session.', 'Открытый код': 'Open source',
    'ТВОЙ LIVE': 'YOUR LIVE SPACE', 'Рады тебя видеть.': 'Good to see you.',
    'ЛЕГЕНДА ПРОДОЛЖАЕТСЯ': 'THE LEGACY LIVES ON', 'Продолжи там, где остались лучшие воспоминания.': 'Pick up where the good times left off.',
    'Скачать лаунчер': 'Get the launcher', 'ВМЕСТЕ ЛУЧШЕ': 'BETTER TOGETHER', 'Твои друзья': 'Your people', 'уже здесь.': 'are here.',
    'Друзья, приглашения и мир для совместной игры.': 'Friends, invitations, and a world to share.', 'Найти друзей': 'Find your friends',
    'ВОЗВРАЩАЙСЯ В ИГРУ': 'JUMP BACK IN', 'Найти мир': 'Find a world', 'Узнай, где сейчас играют друзья.': 'See where your friends are playing.',
    'БУДЬ СОБОЙ': 'MAKE IT YOURS', 'Твой собственный стиль.': "A look that's you.", 'Твой скин. Твой плащ. Твой персонаж.': 'Your skin. Your cape. Your character.',
    'ЕЩЁ ОДИН РАУНД?': 'ONE MORE ROUND?', 'Любимые игры. Новые воспоминания.': 'Old favourites. New memories.',
    'ПОИГРАЕМ?': "LET'S PLAY", 'Все твои друзья.': 'All your friends.', 'Одно место.': 'One place.',
    'НОВОЕ ПРИКЛЮЧЕНИЕ': 'YOUR NEXT ADVENTURE', 'Всё начинается': 'It starts with', 'с приветствия.': 'a hello.',
    'Твой аккаунт. Твои миры. Всегда с тобой.': 'Your account. Your worlds. Always with you.',
    'МОЙ LIVE': 'MY LIVE SPACE', 'Друзья в сети': 'Friends online', 'Доступные миры': 'Worlds to join', 'Входящие заявки': 'Incoming requests',
    'ТВОЁ СООБЩЕСТВО': 'YOUR COMMUNITY', 'Добавить друга по имени': 'Add a friend by username', 'МОЖНО ПОДКЛЮЧАТЬСЯ': 'READY WHEN YOU ARE',
    'Открытый мир — это приглашение поиграть.': 'An open world is an invitation to play.', 'Инструменты подключения': 'Connection tools',
    'СКАЖИ ПРИВЕТ': 'SAY HELLO', 'ТВОЙ ПЕРСОНАЖ': 'YOUR CHARACTER', 'ЧАСТИЧКА ТЕБЯ': 'A LITTLE MORE YOU',
    'Лаунчер подключает автоматически. Эти инструменты предназначены для ручной настройки хоста.': 'The launcher connects you automatically. These tools are for manual hosting.',
    'Навигация': 'Navigate', 'Выбрать': 'Select', 'Вернуться в Live': 'Back to Live', 'Служба Live': 'Live service', 'Нет соединения': 'No connection',
    'LCEReborn Live — друзья и совместные миры LCEReborn в одном месте.': 'LCEReborn Live — friends and shared LCEReborn worlds in one place.',
    'LCEReborn Live — играй вместе': 'LCEReborn Live — play together',
    'LCEReborn Live — на главную': 'LCEReborn Live — home',
    'ДЛЯ LCEReborn': 'FOR LCEReborn', 'Главная навигация': 'Main navigation',
    'Возможности': 'Features', 'Подключение': 'Getting started', 'Мой аккаунт': 'My account',
    'Твой мир.': 'Your world.', 'Твои люди.': 'Your people.',
    'Собирай друзей и находи открытые миры LCEReborn. Когда прямое соединение недоступно, поможет relay.': 'Bring your friends and discover open LCEReborn worlds. When a direct connection is unavailable, relay helps you connect.',
    'Войти в Live': 'Sign in to Live', 'Как подключиться': 'How to connect',
    'Независимый сетевой проект для PC версии LCEReborn.': 'An independent online service for LCEReborn on PC.',
    'Пример списка игровых миров': 'Example world list', 'ДРУЗЬЯ': 'FRIENDS', 'Сейчас в игре': 'Playing now',
    '2 онлайн': '2 online', 'Открыт мир': 'World open', 'В сети': 'Online', 'онлайн': 'online',
    'МИР ДРУГА': "FRIEND'S WORLD", 'Новый мир': 'New world', 'Доступен для подключения': 'Ready to join',
    'Подключиться': 'Join', 'Друзья · Миры · Игры': 'Friends · Worlds · Games',
    'ВСЁ НУЖНОЕ ДЛЯ СОВМЕСТНОЙ ИГРЫ': 'EVERYTHING YOU NEED TO PLAY TOGETHER',
    'Один аккаунт для списка друзей, приглашений и миров, которые сейчас открыты.': 'One account for your friends, invitations, and worlds that are open now.',
    'Посмотреть кабинет': 'View your account', 'БЕЗ ЛИШНИХ ШАГОВ': 'JUST A FEW STEPS',
    'Открыл мир —': 'Open a world.', 'друзья увидели.': 'Your friends will see it.',
    'Когда игрок открывает мир, он становится доступен его друзьям в Live. Для подключения используется прямой адрес, а relay служит запасным маршрутом.': 'When a player opens a world, their friends can find it in Live. Players connect directly, with relay as a fallback.',
    'Добавь друзей': 'Add your friends', 'Найди игрока по нику и отправь заявку.': 'Find a player by username and send a friend request.',
    'Открой сетевую игру': 'Open an online game', 'Друзья увидят доступный мир в своём списке.': 'Your friends will see the world in their list.',
    'Подключайся': 'Join in', 'Сначала напрямую. Relay — если сеть не пропускает соединение.': 'Connect directly first. Relay helps when the network blocks a direct connection.',
    'СОЕДИНЕНИЕ': 'CONNECTION', 'Игра остаётся': 'Your game stays', 'твоей.': 'yours.',
    'Live помогает игрокам найти друг друга и договориться о маршруте соединения. Игровой мир запускается в LCEReborn.': 'Live helps players find each other and establish a connection. Your world runs in LCEReborn.',
    'Открыть аккаунт': 'Open your account', 'Прямое соединение': 'Direct connection',
    'Короткий путь между игроками, когда его позволяет сеть.': 'A direct route between players when the network allows it.',
    'Резервный маршрут, если напрямую подключиться не получилось.': 'A fallback route when a direct connection cannot be established.',
    'АККАУНТ': 'ACCOUNT', 'Друзья и миры': 'Friends and worlds', 'в одном месте.': 'in one place.',
    'Войди в аккаунт, чтобы увидеть друзей и найти игру.': 'Sign in to see your friends and find a game.',
    'С возвращением.': 'Welcome back.', 'Войди, чтобы увидеть своих друзей и игровые миры.': 'Sign in to see your friends and their worlds.',
    'Действие с аккаунтом': 'Account action', 'Вход': 'Sign in', 'Регистрация': 'Create account',
    'Имя пользователя': 'Username', 'Твой ник': 'Your username', 'Пароль': 'Password',
    'Не меньше 10 символов': 'At least 10 characters', 'Войти': 'Sign in', 'Создать аккаунт': 'Create account',
    'Аватар игрока': 'Player avatar', 'МОЙ ПРОФИЛЬ': 'MY PROFILE', 'Игрок': 'Player',
    'Друзья и серверы всегда под рукой.': 'Your friends and servers, always close by.',
    'Обновить': 'Refresh', 'Выйти': 'Sign out', 'ПЕРСОНАЛИЗАЦИЯ': 'CUSTOMIZATION', 'Скин и плащ': 'Skin and cape',
    'Загрузи PNG — покрути персонажа и посмотри, как выглядит плащ.': 'Upload a PNG, rotate your character, and preview your cape.',
    'Выбрать скин': 'Choose skin', 'Выбрать плащ': 'Choose cape', 'Сбросить скин': 'Reset skin', 'Убрать плащ': 'Remove cape',
    'Скин: PNG 64×64. Плащ: PNG 64×32. До 512 КБ каждый.': 'Skin: 64×64 PNG. Cape: 64×32 PNG. Up to 512 KB each.',
    '3D предпросмотр скина': '3D skin preview', 'Загрузи скин для предпросмотра': 'Upload a skin to preview it',
    'Друзья': 'Friends', 'Имя друга': "Friend's username", 'Добавить': 'Add', 'Заявки': 'Requests',
    'Игровые серверы': 'Game servers', 'Опубликовать прямой адрес': 'Publish a direct address',
    'Название мира': 'World name', 'Адрес хоста': 'Host address', 'Порт': 'Port', 'Опубликовать': 'Publish',
    'ЗАПАСНОЙ ПУТЬ': 'FALLBACK CONNECTION', 'Relay комната': 'Relay room',
    'Создай комнату для хостового агента. Секрет показывается только при создании.': 'Create a room for the host agent. The secret is shown only when the room is created.',
    'Название relay мира': 'Relay world name', 'Создать комнату': 'Create room',
    'Независимая сетевая служба для LCEReborn. Не связана с Nintendo, Mojang или Microsoft.': 'An independent online service for LCEReborn. Not affiliated with Nintendo, Mojang, or Microsoft.',
    'Наверх ↑': 'Back to top ↑', 'Укажите адрес API': 'Enter the API address',
    'API вернул ответ {status}': 'API returned status {status}', 'Ошибка {status}': 'Error {status}',
    'Не в сети': 'Offline', 'В сети | В игре: {activity}': 'Online | In game: {activity}',
    'В сети | В игре': 'Online | In game', 'В сети | На сайте': 'Online | On the website',
    'В сети | В лаунчере': 'Online | In launcher',
    'Не удалось загрузить 3D предпросмотр': 'Could not load the 3D preview',
    '3D предпросмотр недоступен в этом браузере': 'The 3D preview is unavailable in this browser',
    'Нужен PNG-файл размером до 512 КБ': 'Choose a PNG file up to 512 KB',
    'Размер скина должен быть 64×64 пикселя': 'The skin must be 64×64 pixels',
    'Размер плаща должен быть 64×32 пикселя': 'The cape must be 64×32 pixels', 'Сохраняю…': 'Saving…',
    'Скин сохранён': 'Skin saved', 'Плащ сохранён': 'Cape saved', 'Не удалось загрузить PNG': 'Could not upload the PNG',
    'Удалить': 'Remove', 'Друг удалён': 'Friend removed', 'Пока нет друзей. Добавь первого по имени.': 'No friends yet. Add your first friend by username.',
    'Хочет добавить тебя': 'Wants to be your friend', 'Принять': 'Accept', 'Заявка принята': 'Request accepted',
    'Отклонить': 'Decline', 'Заявка отклонена': 'Request declined', 'Заявка отправлена': 'Request sent',
    'Отменить': 'Cancel', 'Заявка отменена': 'Request cancelled', 'Новых заявок нет.': 'No pending requests.',
    'Прямой: {address}': 'Direct: {address}', 'Копировать адрес': 'Copy address', 'Адрес скопирован': 'Address copied',
    'Не удалось скопировать адрес': 'Could not copy the address', 'Серверов пока нет.': 'No servers available.',
    'Подключаемся…': 'Connecting…', 'Скин удалён': 'Skin removed', 'Плащ удалён': 'Cape removed',
    'Сервер опубликован': 'Server published', 'Relay комната создана': 'Relay room created',
    'Комната: {id}\nАдрес игроков: {address}\nКоманды на машине хоста (PowerShell):\n{command}\n\nСохраните секрет сейчас: повторно API его не покажет.': 'Room: {id}\nPlayer address: {address}\nRun on the host machine (PowerShell):\n{command}\n\nSave the secret now: the API will not show it again.',
    'Вход в лаунчер — LCE Live': 'Launcher sign-in — LCE Live', 'ВХОД В ЛАУНЧЕР': 'LAUNCHER SIGN-IN',
    'Вход на Wii U и Nintendo Switch': 'Wii U and Nintendo Switch sign-in', 'Ввести код с консоли': 'Enter console code', 'Инструкция для консолей': 'Console guide',
    'Подключи своё устройство': 'Connect your device', 'Разрешай вход, только если сам его начал.': 'Only allow access if you started this sign-in.',
    'Добро пожаловать в LCEReborn Live.': 'Welcome to LCEReborn Live.',
    'Здесь друзья, миры и мини-игры Legacy Console Edition.': 'Your hub for friends, worlds and mini-games in Legacy Console Edition.',
    'Последние новости': 'Latest News', 'Что нового': 'Release notes', 'Все релизы': 'All releases', 'Аккаунт': 'Account',
    'Открой LCE Live на Wii U или Nintendo Switch и введи код с экрана консоли.': 'Open LCE Live on Wii U or Nintendo Switch, then enter the code shown on your console.',
    'Играй в Legacy Console Edition по сети с друзьями. Заходи в их миры, общайся в голосовом чате и играй в Battle, Tumble и Glide.': 'Play Legacy Console Edition online with friends. Join their worlds, voice chat, or play Battle, Tumble and Glide.',
    'Друзья и миры': 'Friends & worlds', 'Узнай, кто в сети, отправь приглашение или зайди в мир друга.': "See who's online, send an invitation and join their world.",
    'Классические мини-игры': 'Classic mini-games',
    'Голосовой чат': 'Voice chat', 'Продолжить': 'Continue',
    'Скачать лаунчер LCEReborn Live': 'Get LCEReborn Live',
    'Разрешить доступ?': 'Allow access?', 'Сравни код с кодом в лаунчере. Разрешай вход только если сам его открыл.': 'Compare this code with the one in your launcher. Only allow access if you started this sign-in.',
    'Играет на Wii U': 'Playing on Wii U',
    'В сети на Wii U': 'Online on Wii U',
    'Играет на Nintendo Switch': 'Playing on Nintendo Switch',
    'В сети на Nintendo Switch': 'Online on Nintendo Switch',
    'Код на твоём устройстве': 'Code shown on your device',
    'Введи 12-значный код с твоего устройства.': 'Enter the 12-character code shown on your device.',
    'Доступ разрешён. Вернись к консоли.': 'Access allowed. Return to your console.',
    'Код подтверждения:': 'Confirmation code:', 'Проверяем аккаунт…': 'Checking your account…',
    'Нет аккаунта? Создайте!': 'No account? Create one!', 'Уже есть аккаунт? Войти': 'Already have an account? Sign in',
    'Разрешить': 'Allow', 'Отказать': 'Deny', 'Ошибка запроса': 'Request failed', 'Ссылка недействительна.': 'This link is invalid.',
    'Аккаунт: {username}': 'Account: {username}', 'Войди в свой аккаунт LCE Live.': 'Sign in to your LCE Live account.',
    'Доступ разрешён. Вернись в лаунчер.': 'Access allowed. Return to the launcher.', 'Доступ отклонён.': 'Access denied.'
  };
  const storageKey = 'lce-live-language';
  const reverse = new Map(Object.entries(translations).map(([ru, en]) => [en, ru]));
  let language = 'en';
  try { if (localStorage.getItem(storageKey) === 'ru') language = 'ru'; } catch {}
  const bindings = [];
  function t(source, values = {}) {
    const key = reverse.get(source) || source;
    const template = language === 'ru' ? key : (translations[key] || source);
    return template.replace(/\{(\w+)\}/g, (match, key) => Object.hasOwn(values, key) ? String(values[key]) : match);
  }
  function bind(value, write) {
    const key = value.trim();
    if (!Object.hasOwn(translations, key) && !reverse.has(key)) return;
    const prefix = value.slice(0, value.indexOf(key));
    const suffix = value.slice(value.indexOf(key) + key.length);
    bindings.push(() => write(prefix + t(key) + suffix));
  }
  function render() {
    document.documentElement.lang = language;
    for (const update of bindings) update();
    for (const button of document.querySelectorAll('[data-language]'))
      button.setAttribute('aria-pressed', String(button.dataset.language === language));
  }
  function setLanguage(next) {
    if (!['en', 'ru'].includes(next)) return;
    language = next;
    try { localStorage.setItem(storageKey, language); } catch {}
    render();
    window.dispatchEvent(new Event('lce-language-change'));
  }
  window.SiteI18n = { t, setLanguage, get language() { return language; } };
  document.documentElement.lang = language;
  document.addEventListener('DOMContentLoaded', () => {
    const walker = document.createTreeWalker(document, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (['SCRIPT', 'STYLE'].includes(node.parentElement?.tagName)) continue;
      const target = node;
      bind(target.nodeValue, value => { target.nodeValue = value; });
    }
    for (const element of document.querySelectorAll('[placeholder], [aria-label], [alt], [title], meta[name="description"]')) {
      for (const attribute of ['placeholder', 'aria-label', 'alt', 'title', ...(element.tagName === 'META' ? ['content'] : [])]) {
        if (element.hasAttribute(attribute)) bind(element.getAttribute(attribute), value => element.setAttribute(attribute, value));
      }
    }
    for (const button of document.querySelectorAll('[data-language]'))
      button.addEventListener('click', () => setLanguage(button.dataset.language));
    render();
  });
})();
