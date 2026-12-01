# Live API integration guide

This guide describes the current HTTP and TCP contract for an independent LCEReborn client, including Android and Linux ports. The API coordinates accounts, friends, presence, world discovery and relay access. Game packets still use the LCEReborn game protocol; an API client alone cannot play in a world.

Base URL: `https://api.lcereborn.xyz/v1`. The legacy `https://api.kerneldev.qzz.io/v1` remains supported and serves the same accounts and tokens directly, without redirects. The website is available at `https://lcereborn.xyz` and `https://live.lcereborn.xyz`. Browser sign-in storage is separate for each origin, so users sign in once on a new domain. Use HTTPS, JSON request bodies (`Content-Type: application/json`), and `Authorization: Bearer <token>` on protected endpoints. Responses are JSON except PNG downloads and the event stream. Error responses have the form `{"error":"message"}`; inspect both the HTTP status and this field. The `/v1` prefix is recommended; unprefixed paths currently work for compatibility. A browser app on another origin needs that origin added to the server's `LIVE_WEB_ORIGINS`; native apps do not use CORS.

## Sign in from a native client

Use the browser authorization flow so the client never handles the account password:

1. `POST /device/start` with `{}`. The `201` response contains `device_code`, `user_code`, `expires_in` (300 seconds) and `interval` (3 seconds).
2. Show the `user_code` in the app. The player can enter it at `https://lcereborn.xyz/authorize` on a phone or PC. Launchers with a system browser can open that page with the code in the URL fragment. The player signs in or creates an account and approves. The site calls `POST /device/authorize` with `{"user_code":"...","allow":true}` using its own account token. The legacy authorization URL remains available for existing launchers.
3. Poll `POST /device/token` with `{"device_code":"..."}` no faster than the returned interval. `202 {"status":"pending"}` means keep waiting. `201` returns `token` and `user`. `403` means denied; `410` means expired. Start a new flow after expiry.
4. Store the session token in the platform's protected storage. Reuse it on the next launch. `GET /me` validates it. `DELETE /sessions/current` revokes this device; `DELETE /sessions` revokes all devices. An authenticated request extends the session expiry. A `401` means the client must sign in again.

Direct account endpoints also exist: `POST /accounts` and `POST /sessions` accept `{"username":"Alice","password":"at least 10 bytes"}`. `POST /sessions` returns a token and `expires_at`; use browser authorization for public native clients. Usernames are 3–20 ASCII letters, numbers or underscores.

```bash
curl -sS -X POST https://api.lcereborn.xyz/v1/device/start \
  -H 'Content-Type: application/json' -d '{}'
```

## Presence, friends and live updates

Send `POST /presence` about once per minute while active, for example `{"status":"game","activity":"world"}`. Valid statuses are `website`, `launcher`, `game`, `minigame`; valid activities are `world`, `battle`, `tumble`, `glide`, `build`. Online status expires after 90 seconds without a heartbeat. `GET /me` and each entry in `GET /friends` include `id`, `username`, `online`, `presence` and `activity`. Offline users have `presence: "offline"` and an empty activity.

Wii U clients include `"platform":"wiiu"` in the presence request. `GET /me` and `GET /friends` report the current `platform` for online users. The value is empty for older clients and for offline users. The website displays **Playing on Wii U** for `game` or `minigame` presence on that platform.

| Method and path | Purpose |
| --- | --- |
| `GET /friends` | `{ "friends": [...] }` with presence and `cosmetics_updated_at` |
| `GET /friends/requests` | `{ "incoming": [{"id":1,"username":"Alice"}] }` |
| `GET /friends/requests/sent` | `{ "sent": [...] }` |
| `POST /friends/requests` | Send `{"username":"Alice"}` |
| `POST /friends/requests/{userId}/accept` | Accept an incoming request |
| `DELETE /friends/requests/{userId}` | Reject an incoming request |
| `DELETE /friends/requests/sent/{userId}` | Cancel an outgoing request |
| `DELETE /friends/{userId}` | Remove a friend |

For push-like updates, call `POST /events/ticket` with the bearer token. It returns a single-use `ticket` valid for 30 seconds. Connect to `GET /events?ticket=<ticket>` as an SSE (`text/event-stream`) stream. It starts with `event: ready`; changes arrive as `event: update` with data such as `{"kind":"refresh"}`, `{"kind":"leaderboards"}` or `{"kind":"cosmetics"}`. Treat events as invalidation signals: fetch the relevant resource again. The server sends keep-alive comments every 20 seconds. Reconnect with a **new** ticket after disconnection; up to eight connections per account are allowed. Do not put the bearer token in the stream URL.

## Discover and join worlds

`GET /servers` returns `{"servers":[...]}` filtered by the current user's access. A listing contains `owner_id`, `owner`, `name`, `visibility`, `matchmaking`, `direct_ticketed`, plus `direct` and/or `relay` endpoints. `direct` is `{ "address":"host.example", "port":25570 }` or `null`; `relay` is `{ "address":"relay.example", "port":30000, "tls":true }` or `null`. Relay listings appear only while the host's relay agent is connected. Direct listings expire five minutes after their last publication.

On joining, try `direct` first if available, then `relay`. Request `POST /servers/{owner_id}/join-ticket` before a relay connection or a `direct_ticketed` connection. The `201` response has a single-use `ticket` and `expires_at` (30 seconds). On a relay TCP/TLS socket, send one UTF-8 JSON line `{"ticket":"..."}\n` immediately after connecting, then pass through the game's byte stream. A ticketed direct host uses the same first line and must call `POST /join-tickets/consume` with `{"ticket":"..."}` under the **host account** before accepting game bytes. An unticketed public direct endpoint starts with game bytes immediately. Use proper TLS certificate validation for relay endpoints with `tls: true`; do not send the API bearer token to a game socket.

`GET /game-invites` returns `{"invitations":[{"owner_id":1,"owner":"Alice","name":"World","expires_at":"..."}]}`. `DELETE /game-invites/{ownerId}` dismisses an invitation. To invite a friend from an active world, the host calls `POST /servers/mine/invites` with `{"username":"Alice"}`; invitations expire after 24 hours.

## Publish a world

For a reachable direct host, call `PUT /servers/mine` with `{"name":"My World","address":"host.example","port":25570,"visibility":"public"}`. Repeat within five minutes to keep it listed. `visibility` is `public`, `friends`, `friends_of_friends` or `invite_only`. A non-public direct listing must set `"ticketed":true` and actually verify each join ticket. `PUT /servers/mine/members` with `{"user_ids":[2,3]}` sets up to seven other players for friends-of-friends access.

For a relay host, call `POST /relay/rooms` with `{"name":"My World","visibility":"friends"}`. The response contains `id`, `secret`, `address`, `port`, `control_port`, and `tls`. Keep `secret` on the host only. The host agent opens the relay control connection with `{"role":"host","room":"<id>","secret":"<secret>"}\n`; for each `join` message it opens a data connection with `{"role":"data","room":"<id>","secret":"<secret>","join":"<join-id>"}\n` and bridges that stream to the local game server. See [`src/relay-agent.js`](../src/relay-agent.js) for the reference implementation. Close with `DELETE /relay/rooms/{id}`. After a relay process restart, create a new room. A host can re-publish its existing room using `PUT /relay/rooms/{id}/listing` with its name, visibility and optional matchmaking data.

For mini-game matchmaking, add `"matchmaking":{"enabled":true,"mini_game_id":1,"filters":[]}` to direct publication or relay room creation. IDs 1–4 correspond to the game's mini-game identifiers; clients should use the IDs from their game build. The server accepts at most two distinct filters, each `{ "id":0|1, "value":1..32 }`. Matchmaking worlds must be public. `GET /servers` returns this metadata; the client chooses a compatible open world and joins through the normal ticket and game connection flow. There is no separate queue endpoint.

## Direct P2P signaling (version 1)

New clients can establish a reliable, ordered WebRTC data channel between the two
players. HTTPS carries only authorization and SDP/ICE signaling. It does not
carry game bytes. Existing direct TCP and relay protocols remain available;
legacy clients can ignore the optional `p2p` field in the directory.

### Register the hosting process

Send `PUT /p2p/host` under the host account:

```json
{"version":1,"name":"My World","visibility":"friends","matchmaking":{}}
```

The response is `{"version":1,"host_id":"<32 hex characters>","lease_ms":60000,
"ice_servers":["stun:stun.l.google.com:19302","stun:stun1.l.google.com:19302"],"cursor":0}`.
Refresh before the lease expires, normally every 30 seconds, including the same
`host_id` and metadata. An expired or missing registration returns `404`, allowing
the heartbeat to register again without `host_id`. A different active generation
returns `409`; an older process must not replace it. Omitting `host_id` creates a new generation and cancels the previous
generation's negotiations. Unregister with
`DELETE /p2p/host?host_id=<host_id>`; stale generations cannot delete a newer host.
Deleting the world through `DELETE /servers/mine`, or deleting its current relay
listing, also unregisters P2P.

`GET /servers` adds `"p2p":{"version":1,"host_id":"..."}` only while this lease
is fresh. A P2P-only host can be listed with both `direct` and `relay` set to
`null`, including when a relay is unavailable. Clients must therefore consider
`p2p` when deciding whether a world is joinable. Existing listing visibility is
authoritative: P2P registration cannot make an existing private world public.
Without an ordinary listing, the registered visibility and matchmaking metadata
apply. Friends and invitation checks still use the authenticated Live account.

A relay management outage sets affected `relay` endpoints to `null`; healthy
direct endpoints and fresh P2P capabilities remain discoverable. Worlds with
only an unavailable relay are omitted. A directory pass stops querying a failed
relay node after its first availability failure, so one node cannot impose a
separate timeout for every world. A fresh ticketed direct world can still issue
join tickets while its former relay node is unavailable.
Remote endpoint availability reads abort after 1.5 seconds, including a stalled
response body, leaving room within the client's five-second directory timeout.
Other remote operations, including room creation, keep their five-second limit.

Standalone P2P worlds support the same `/servers/mine/invites` and
`/servers/mine/members` endpoints. Their invitations use the current registry
name and disappear from `/game-invites` when the host lease is no longer fresh.
Refreshing the same generation preserves access grants. Starting a new
standalone generation, including recovery after expiry, clears previous world
invitations, membership and unused join tickets. Stopping that standalone host
also clears those grants. Existing ordinary listings retain their authoritative
privacy and grants when only their P2P capability is refreshed or removed.

Configure STUN URLs with comma-separated `LIVE_P2P_STUN_SERVERS`; an empty value
uses host candidates only. Tests and embedded applications can set
`createApp(..., {p2p: {iceServers: []}})`. Only `stun:` URLs are accepted; TURN is
not silently introduced as another relay path. STUN assists endpoint discovery,
but successful direct connectivity is not guaranteed for every network.

### Negotiate a connection

| Method and path | Contract |
| --- | --- |
| `POST /servers/{owner_id}/p2p` | Guest sends `{"version":1,"host_id":"..."}`. Returns `201 {"id":"<32 hex>","expires_at":"<ISO time>","ice_servers":[...]}` after current access and generation checks. |
| `GET /p2p/host/offers?host_id=...&after=0&wait=15000` | Host receives `{"offers":[{"seq":1,"id":"...","guest_id":2,"expires_at":"..."}],"cursor":1}`. |
| `POST /p2p/{id}/signals` | Participant sends `{"role":"guest","messages":[...]}` or role `host`. The response contains `ok` and the sender's accepted `cursor`. |
| `GET /p2p/{id}/signals?role=host&after=0&wait=15000` | Returns the other participant's `messages` and `cursor`. A guest polls with `role=guest`. |
| `DELETE /p2p/{id}` | Either participant cancels negotiation state. It does not terminate an already established direct data channel. |

Each direction has an independent sequence beginning at 1. Send its description
first, then trickled candidates:

```json
{
  "role": "guest",
  "messages": [
    {"seq":1,"type":"description","description_type":"offer","sdp":"v=0\r\n..."},
    {"seq":2,"type":"candidate","candidate":"candidate:...","mid":"0"}
  ]
}
```

Only the guest sends `offer`; only the host sends `answer`. Buffer any ICE
candidates emitted before the description has been submitted. Exact message
repeats are idempotent, including retries after an uncertain HTTP response.
Gaps or conflicting repeats return `409`; an invalid batch appends nothing.
After handling a response, advance `after` to its `cursor`. Reads are replayable
until the 45-second attempt expiry, so a disconnected poll does not consume a
message. A cancelled or expired attempt returns `404`. Both accounts can be the
same; `role` still determines which side is sending or receiving.

Requests use the existing 16 KiB JSON body limit. A batch contains at most 16
messages; an SDP is at most 12 KiB and a candidate at most 2 KiB. Each side may
send one description and 64 candidates. A negotiation retains at most 128 KiB,
and all negotiations together at most 4 MiB. Defaults allow 128 simultaneous
negotiations, eight per host and four per guest, plus 1,024 host registrations.
Limits can be overridden in `options.p2p` for deployment or tests. Capacity
failures return `429` or `503` and oversized messages return `400` or `413`.

Long polls wait at most 15 seconds. Use one outstanding offers poll per hosting
generation and one signals poll per participant/attempt. There are also global
and per-account outstanding-poll limits. Closing an HTTP response releases its
waiter, server shutdown drains pending polls, and permissions and session tokens
are checked again before a delayed response is delivered. SDP, ICE credentials,
and candidate addresses remain in bounded process memory and are not logged or
persisted in the database.

Keep application bytes paused until a transport is selected. Use an encrypted,
reliable, ordered data channel with backpressure. Failure during negotiation may
fall back to the existing ticketed TCP relay. The API does not support replaying
an established game's byte stream over another transport; that would need a
separate resumption protocol. Respect the game's join deadline when setting an
ICE timeout. Native directory probes should be distinguished from actual joins
so a status refresh does not create an apparent player or unnecessary ICE work.

## Connection monitoring

### Host reports

An authenticated host sends `PUT /network/connections/{connection_id}` when a
connection opens, about every 15 seconds while it is active, and once on close.
Use 24 lowercase hex characters for TCP connections and relay join IDs, or the
32-character P2P attempt ID for a direct data channel:

```json
{
  "guest_id": 2,
  "route": "direct_p2p",
  "state": "connected",
  "purpose": "game",
  "started_at": 1800000000000,
  "bytes_up": 12345,
  "bytes_down": 67890
}
```

The owner is always inferred from the session token; callers cannot supply a
different `owner_id`. `guest_id` is a known account ID or `null` when the legacy
connection does not provide one. Routes are `direct_tcp`, `direct_p2p`, and
`relay`; states are `connected` and `closed`. Timestamps are epoch milliseconds,
and byte counters are nonnegative safe integers that must not decrease.
`bytes_up` means guest-to-host; `bytes_down` means host-to-guest. Optional
`fallback_reason` is a short code matching `[a-z0-9_]{1,64}`, never a raw error,
address, token, or SDP. Optional `purpose` is `game`, `probe`, or `unknown`
(the default). Native status frames (`0xfa`) are probes; initial join frames
(`0xfe`) are games. Unknown legacy connections are not asserted to be players.

The same ID keeps its route and start time, and a closed connection cannot be
reopened. No more than 1,024 host reports are retained. Connected reports older
than 45 seconds are marked `freshness: "stale"`; closed and stale reports remain
available for five minutes. These are explicitly `source: "host_report"`:
the API can coordinate a P2P attempt, but cannot directly observe game bytes
that bypass its relay. A successfully exchanged SDP alone is not proof of a
working data channel.

### Read status

`GET /servers/mine/connections`, using an ordinary account token, returns only
that host's connections. The response contains `generated_at`, `connections`,
`relay_nodes`, and a `summary`. Summary `active` and `by_route` exclude probes;
`game`, `unknown`, and `probes` make the classification explicit. `stale` and
`closed` are counted separately. Records include `reported_at`, `freshness`,
their source, cumulative counters, and any fallback reason.
Connection records also retain `owner_id` and `guest_id` and add
`owner_username` and `guest_username` from the API's current account records.
An unknown guest has both guest fields set to `null`; an account no longer
present has a `null` username. Relay room records include `owner_username`.
These names follow the same host/operator access restrictions as the records.

The embedded relay supplies actual room and per-connection observations with
`source: "relay_observed"`. The same owner and relay join ID merge with a host
report into one connection, so it is not counted twice. Observed counters take
precedence. These records contain no connection IPs, SDP, tickets, or secrets.
A remote relay provides the same snapshot through its existing authenticated
management interface at `GET /stats`; API status reports a node as
`{"available":false}` if its snapshot cannot be obtained, retaining host reports.

For an operator-wide view, configure **a separate secret** of at least 32
characters as `LIVE_NETWORK_ADMIN_TOKEN` (or `options.networkAdminToken`). Then
request `GET /admin/network` with `Authorization: Bearer <admin secret>`. The
endpoint returns `404` when unconfigured and rejects ordinary account tokens.
It must not be exposed as a public dashboard or given to game clients. The
owner-scoped endpoint remains available without an operator secret.

For account attribution, `POST /join-tickets/consume` now additionally returns
`guest_id`. Relay control `join` messages additionally include `guest_id`,
`purpose`, and optional `fallback_reason`. New joining clients can include
`purpose` and `fallback_reason` beside `ticket` in the relay JSON handshake;
older clients and hosts can ignore the extra fields.

## Other endpoints

### Website-to-launcher joins

Compatible Windows launchers register `lcereborn://join/<owner-id>` (for example,
`lcereborn://join/42`). Show Join only when the authenticated `GET /servers`
response includes that owner with a direct or relay endpoint. A friend's presence
alone does not grant join access. The launcher rechecks this directory with its
own account, then uses the existing game bridge and join-ticket flow. Links must
not contain bearer tokens, relay secrets, IP addresses or executable arguments.
The player returns to the game's main menu before a pending join is consumed.

### Endpoint reference

| Method and path | Contract |
| --- | --- |
| `GET /health` | Public service status and `online_users`: unique accounts active in the last 90 seconds across website, launcher and game. Multiple sessions for an account count once; anonymous visitors are not counted. |
| `GET /me/cosmetics` | Skin/cape flags and update timestamp |
| `PUT /me/cosmetics/skin` | Raw `image/png`, 64×64, up to 512 KiB |
| `PUT /me/cosmetics/cape` | Raw `image/png`, 64×32, up to 512 KiB |
| `DELETE /me/cosmetics/{skin|cape}` | Remove one cosmetic |
| `GET /users/{userId}/{skin|cape}` | Public PNG, or `404` |
| `GET /leaderboards?board=traveling&filter=overall&start=1&count=15` | `board`: traveling, mining, farming, kills; `filter`: overall, friends, mine; count 1–50; response has `board`, `filter`, `total`, `rows` |
| `POST /leaderboards/{board}` | `{"values":[...]}`; traveling needs 4 values, mining 7, farming 6, kills 7. Values are nonnegative 32-bit integers; server keeps per-column maxima |

## Integration notes

The API does not define the game's binary packet protocol, voice packet format, player authentication inside the game connection, NAT traversal, or Android/Linux platform audio and rendering code. Those must be implemented in the port. A native client should separate its Live API session from its game socket, retry transient `5xx`/network failures with backoff, and only retry a join with a fresh ticket. HTTP `404` on a previously visible world usually means it closed, expired, or is no longer accessible. `429` means slow down. Tokens, relay secrets and join tickets must not appear in logs or URLs (the SSE ticket is the one specified exception).
