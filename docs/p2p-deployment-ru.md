# Обновление Live API и мониторинг соединений

Пакет собран из приватной ветки Live API. На сервере API нужен Node.js
22.13 или новее. Нативный `node-datachannel` поставляется в клиенте игры.

## Обновление существующего сервиса

Распакуйте приватный архив на сервере и выполните команды из каталога
`LiveAPI-p2p`. Пример использует штатный unit `lcereborn-live.service`,
каталог `/opt/lcereborn-live` и локальный API на порту 8080.

```sh
export PATH="/opt/lcereborn-node/bin:$PATH"
node --version
npm test
```

Для нового сервера используйте `sudo sh deploy/install.sh`. Для действующего
основного VPS подготовьте закрытый staging-каталог. В него входят проверенный
`src/`, `base.sha256` для текущих файлов сервера, `payload.sha256` для новых
модулей, `update-network-routing.sh` и `verify-network-routing.mjs`. Оба манифеста
содержат относительные пути `src/…`. Если на VPS есть локальные доработки,
соберите staging поверх его исходников и отдельно проверьте этот результат.

Для проверки DataChannel в staging нужен Linux-совместимый клиентский аддон
из закреплённой сборки. Серверный процесс по-прежнему работает без него.

```sh
sudo bash /path/to/staging/update-network-routing.sh /path/to/staging
```

Скрипт проверяет текущие файлы и откладывает перезапуск, пока активна комната или игра. Он сохраняет
конфигурацию, исходники и согласованную SQLite-копию, проверяет
`PRAGMA quick_check` и перезапускает systemd. После перезапуска проверяются
авторизация через HTTPS, публикация матча, обмен данными через P2P и TLS relay.
Проверочные аккаунты и комнаты удаляются. При провале проверок скрипт
возвращает предыдущие исходники и подтверждает, что прежняя версия снова
работает. SQLite остаётся на месте, чтобы не потерять изменения после копирования.

Если relay запущен на отдельном сервере, обновите там оба его модуля.
Штатный отдельный relay слушает management endpoint в приватной сети.

```sh
sudo install -m 0644 src/relay.js src/relay-node.js /opt/lcereborn-relay/src/
sudo systemctl restart lcereborn-relay-node.service
```

## Включение административного просмотра

Создайте отдельный закрытый файл с токеном. Команды сохраняют токен при
повторном запуске и добавляют файл к окружению штатного systemd unit.

```sh
sudo sh -eu <<'SH'
file=/etc/lcereborn-live-network.env
umask 077
if [ ! -e "$file" ]; then
    token=$(openssl rand -hex 32)
    printf 'LIVE_NETWORK_ADMIN_TOKEN=%s\n' "$token" > "$file"
fi
chmod 0600 "$file"
dir=/etc/systemd/system/lcereborn-live.service.d
install -d -m 0755 "$dir"
printf '[Service]\nEnvironmentFile=%s\n' "$file" > "$dir/40-network-admin.conf"
chmod 0644 "$dir/40-network-admin.conf"
SH
sudo systemctl daemon-reload
sudo systemctl restart lcereborn-live.service
```

Локальный запрос передаёт заголовок curl через stdin. Для удалённого
доступа используйте HTTPS.

```sh
sudo sed -n 's/^LIVE_NETWORK_ADMIN_TOKEN=//p' /etc/lcereborn-live-network.env |
  (IFS= read -r token && printf 'header = "Authorization: Bearer %s"\n' "$token") |
  curl --config - -fsS http://127.0.0.1:8080/v1/admin/network |
  jq '{summary, connections: [.connections[] | {
    owner_username, guest_username, route, state, freshness, purpose,
    bytes_up, bytes_down, fallback_reason, source, reported_at
  }]}'
```

Для просмотра только своего мира хозяин может использовать обычный токен
игрока на `GET /v1/servers/mine/connections`. Глобальный endpoint выключен
при пустом `LIVE_NETWORK_ADMIN_TOKEN`.

Счётчики прямых соединений поступают от хоста (`host_report`).
Счётчики relay поступают с узла пересылки (`relay_observed`).
STUN по умолчанию включён. Чтобы задать собственные серверы, добавьте
`LIVE_P2P_STUN_SERVERS=stun:имя-вашего-сервера:3478` в окружение API.
Пустое значение отключает внешние STUN-серверы.

## Диагностика маршрутов

На клиенте (или в окружении процесса dedicated server) задайте `LIVE_P2P_DEBUG=1` перед запуском. Строки `[live-network]` в stdout содержат категории ICE-кандидатов, состояние RTC, время согласования, HTTP-коды и выбранный маршрут. Сохраняйте именно эти строки; обычные логи могут содержать другие данные. На API та же переменная выводит число настроенных STUN-серверов и тайм-ауты при старте. Не публикуйте токены, SDP и полные ICE-кандидаты.

Клиент даёт прямому TCP фору 350 мс и запускает ICE параллельно, если хост поддерживает подтверждение маршрута. Сокет игры открывается после выбора маршрута. Для прежних хостов прямые маршруты проверяются последовательно. На ICE выделяется до 16 секунд из 25 секунд общего бюджета. Relay остаётся резервом. Проверяйте отдельно реальные игровые сессии за двумя NAT и обращения статуса мира. Не считайте тесты localhost доказательством обхода CGNAT.
