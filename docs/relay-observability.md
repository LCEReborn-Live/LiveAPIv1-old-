# Relay and connection logs

The API writes one JSON object per line to standard output. With the included systemd service, inspect it with:

```bash
sudo journalctl -u lcereborn-live.service -f -o cat
```

`component: "relay"` records `room_created`, `room_closed`, `host_connected`, `host_disconnected`, `player_connected`, `player_disconnected`, `join_rejected`, and a `load` summary every 60 seconds. `world_published` from `component: "live-api"` maps a `room_id` to the world name and owner. `direct_ticket_consumed` means the host accepted a direct join ticket; it does not prove that the game handshake completed.

`owner_id` and `guest_id` identify accounts. `room_id` correlates all events for one room. `players` counts active relay connections in that room. `bytes_up` counts guest-to-host game bytes and `bytes_down` host-to-guest bytes; they are cumulative for the room in `load` and for a connection in `player_disconnected`. `room_stats` in each `load` line lists every open room, its port, host status, active players and byte totals. These counters measure transferred bytes, not CPU or RAM use. Use `systemctl status lcereborn-live.service` for process memory and CPU.

Example filters when `jq` is installed:

```bash
sudo journalctl -u lcereborn-live.service -f -o cat | jq -R 'fromjson? | select(.component == "relay")'
sudo journalctl -u lcereborn-live.service -f -o cat | jq -R 'fromjson? | select(.event == "load")'
```

Relay room creation and `host_connected` only mean the room is available. A real guest connection produces `player_connected` with its `guest_id`. A direct connection normally produces `direct_ticket_consumed` instead. Public direct connections that do not use a join ticket cannot be observed by this API; they connect to the host outside the relay. No tokens, join tickets or relay secrets are logged.

For a primary/standby deployment, `world_published` also records `relay_node`, `primary_available_bytes`, and `primary_standby_mode`. Standby mode begins when available RAM falls below `LIVE_RELAY_PRIMARY_MIN_AVAILABLE_MB`, is retained across API restarts, and clears only at `LIVE_RELAY_PRIMARY_RECOVER_MB`; existing rooms remain on their original node.
