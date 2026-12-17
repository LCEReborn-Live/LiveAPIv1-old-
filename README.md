<div align="center">

# LCEReborn Live API (old)

**The account, friends, presence, worlds, and relay service for LCEReborn Live.**

[Live website](https://lcereborn.xyz) · [Game client](https://github.com/LCEReborn-Live/LCEReborn)

</div>

## Overview

LCEReborn Live is a community multiplayer service for the PC version of LCEReborn. This repository contains the Node.js API, the static website served by the API, and deployment examples.

The service provides account and device authorization, friends, online presence and game activity, published worlds, mini-game matchmaking metadata, leaderboards, and relay room coordination. Matchmaking clients can discover compatible open Battle, Tumble, Glide, and Build sessions from the world directory. The built-in relay is optional; it is disabled by default and can be enabled for deployments that have the required ports and TLS certificates configured.

This is an independent service. It does not emulate Nintendo Network or use Nintendo accounts.

## Project layout

| Path | Contents |
| --- | --- |
| `src/` | HTTP API, presence, game bridge, NAT helpers, and relay implementation |
| `site/dist/` | Website and account authorization pages served by the API |
| `test/` | Automated test suite and test-only fixtures |
| `deploy/` | Example systemd, Caddy, environment, and installation files |
| `docs/` | Network research notes |

## Requirements

- Node.js 22.13 or newer
- Linux for the included systemd deployment examples
- No third-party npm packages are required by the API

## Run locally

```bash
npm start
```

The API listens on `127.0.0.1:8080` by default. Open `http://127.0.0.1:8080` to view the site. The local SQLite database is created at `data/live.db`.

Set `LIVE_HOST=0.0.0.0` to accept connections from other machines. For public use, put the service behind HTTPS and configure the allowed browser origins with `LIVE_WEB_ORIGINS`.

## Configuration

Copy `deploy/lcereborn-live.env.example` as a starting point for deployment configuration. Common settings:

| Variable | Default | Purpose |
| --- | --- | --- |
| `LIVE_HOST` | `127.0.0.1` | API bind address |
| `LIVE_PORT` | `8080` | API port |
| `LIVE_DB` | `data/live.db` | SQLite database path |
| `LIVE_WEB_ORIGINS` | empty | Comma-separated browser origins allowed by CORS |
| `LIVE_TRUST_PROXY` | `0` | Trust forwarded client IP headers when behind a configured proxy |
| `LIVE_NETWORK_ADMIN_TOKEN` | empty (disabled) | Independent secret of at least 32 characters for `GET /v1/admin/network` |
| `LIVE_P2P_STUN_SERVERS` | Google STUN endpoints | Comma-separated `stun:` URLs used for direct ICE; empty disables external STUN |
| `LIVE_RELAY_ENABLED` | `0` | Enable the optional TCP relay |
| `LIVE_RELAY_PUBLIC_HOST` | API host | Public relay hostname or address |
| `LIVE_RELAY_CONTROL_PORT` | `8081` | Relay control port |
| `LIVE_RELAY_FIRST_PORT` / `LIVE_RELAY_LAST_PORT` | `30000` / `30099` | Relay game-port range |
| `LIVE_RELAY_PRIMARY_MIN_AVAILABLE_MB` | `100` | Send newly created relay rooms to the standby node below this primary-server memory reserve |
| `LIVE_RELAY_PRIMARY_RECOVER_MB` | `200` | Return new rooms to the primary only after this amount of memory is available |

A public relay must have TLS certificate and key paths configured. Do not expose an insecure relay to the public internet.

An optional standby node is configured with `LIVE_REMOTE_RELAY_TWO_URL`, `LIVE_REMOTE_RELAY_TWO_SECRET`, and `LIVE_REMOTE_RELAY_TWO_NAME`. It should expose its management API only through a private network or loopback SSH tunnel. Existing rooms are never moved between nodes: the memory policy selects a node only when a new room is created.

The API applies separate per-IP and per-account request budgets. Exceeding one returns HTTP 429 with `Retry-After`. Relay room capacity returns HTTP 503; excess relay sockets are closed. All budgets are configurable in [`deploy/lcereborn-live.env.example`](deploy/lcereborn-live.env.example). See [security limits](docs/security-limits.md) for defaults and operational notes.

## API

Authenticated endpoints use `Authorization: Bearer <token>`. New clients should use the `/v1` prefix; unprefixed routes remain available for compatibility.

The API includes endpoints for health checks, account sessions and browser device authorization, profiles and presence, friend requests, published worlds, leaderboards, and relay rooms. World publication accepts optional `matchmaking` metadata (`enabled`, `mini_game_id`, and filter IDs/values); `GET /v1/servers` includes it for compatible clients. See the [client API integration guide](docs/client-api.md) for Android, Linux and other native ports, including request shapes and the relay handshake.

## Deployment

The `deploy/` directory contains examples for running the service under systemd and placing Caddy in front of it. Review and edit the example files for your host before installing them. Keep production environment files, database files, and TLS private keys outside the repository.

For room, connection and traffic diagnostics, see [relay and connection logs](docs/relay-observability.md).

The PC bridge can negotiate a direct ICE/DTLS/SCTP connection before falling back
to the existing relay. Signaling and permission checks use the API; direct game
traffic does not. Hosts can inspect `GET /v1/servers/mine/connections` with their
normal session token. Operators can enable `GET /v1/admin/network` with the
separate `LIVE_NETWORK_ADMIN_TOKEN` secret. Both views distinguish `direct_tcp`,
`direct_p2p`, and `relay`, show per-connection byte counts and freshness, and
exclude directory probes from active player totals. Direct measurements are
labeled `host_report`; relay measurements are labeled `relay_observed`.
See [the protocol and monitoring reference](docs/client-api.md) for the full
response format and deployment considerations.

## Tests

```bash
npm test
```

## Русская версия

### О проекте

LCEReborn Live — независимый сетевой сервис для PC-версии LCEReborn. Репозиторий содержит API на Node.js, статический сайт, который раздаёт API, и примеры файлов для развёртывания.

Сервис включает учётные записи и авторизацию лаунчера через браузер, друзей, присутствие и игровую активность, публикацию миров, таблицы лидеров и координацию relay-комнат. Встроенный relay отключён по умолчанию. Это отдельный сервис: он не эмулирует Nintendo Network и не использует аккаунты Nintendo.

### Запуск

Нужен Node.js 22.13 или новее. Запустите `npm start`; по умолчанию API доступен на `http://127.0.0.1:8080`, а сайт открывается по тому же адресу. Локальная база SQLite создаётся в `data/live.db`.

Для локальной сети задайте `LIVE_HOST=0.0.0.0`. Для публичного доступа настройте HTTPS-прокси и `LIVE_WEB_ORIGINS`. Примеры конфигурации systemd, Caddy и переменных окружения находятся в `deploy/`. Не добавляйте в Git production-базу, реальные файлы окружения или приватные TLS-ключи.

Запуск тестов: `npm test`.

## Contributors

- [@kkerneldev](https://github.com/kkerneldev)

