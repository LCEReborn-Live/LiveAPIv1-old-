# Public service limits

HTTP budgets use a fixed window of `LIVE_RATE_WINDOW_MS` (default 60000 ms). Each category has an independent IP budget and, for authenticated requests, an account budget. Defaults per window:

| Request category | IP | Account |
| --- | ---: | ---: |
| Registration | 5 | — |
| Sign-in and device authorization | 30 | — |
| Create relay room | 20 | 6 |
| Issue or consume join tickets | 180 | 90 |
| Other writes, including invitations and presence | 300 | 150 |
| Reads, including friend and world lists | 900 | 450 |

The exact environment variable names are in [`../deploy/lcereborn-live.env.example`](../deploy/lcereborn-live.env.example). `LIVE_RATE_MAX_KEYS` defaults to 20000 and bounds in-memory limiter state. HTTP 429 includes `Retry-After` in seconds. `/health` is excluded so monitoring continues to work. Event streams have their existing ticket and connection limits.

Set `LIVE_TRUST_PROXY=1` only when the API is reachable exclusively through a trusted reverse proxy that sets the client IP headers. Otherwise leave it at `0` so clients cannot choose their own rate-limit identity. Limits are per API process; if running multiple replicas, use a shared limiter or proxy-level protection as well.

Global relay defaults: 32 rooms, 256 sockets including TLS handshakes, 64 pending joins and 16777216 inbound bytes per second with a two-second burst. Configure `LIVE_RELAY_MAX_ROOMS`, `LIVE_RELAY_MAX_CONNECTIONS`, `LIVE_RELAY_MAX_PENDING_JOINS` and `LIVE_RELAY_MAX_BYTES_PER_SECOND`. Excess room creation gets HTTP 503; excess socket traffic or connections are closed and recorded in relay logs. These limits do not change game packets or the direct connection path. Existing per-room player and handshake limits still apply.
