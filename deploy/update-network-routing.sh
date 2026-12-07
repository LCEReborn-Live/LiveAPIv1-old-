#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

stage=$(realpath -- "$1")
live=/opt/lcereborn-live
unit=lcereborn-live.service
environment=/etc/lcereborn-live.env
admin_environment=/etc/lcereborn-live-network.env
node=/opt/lcereborn-node/bin/node

[[ $(id -u) == 0 ]]
exec 9>/run/lock/lcereborn-live-deploy.lock
flock -n 9
(cd "$live" && sha256sum --quiet -c "$stage/base.sha256")
(cd "$stage" && sha256sum --quiet -c payload.sha256)
test -f "$stage/verify-network-routing.mjs"
"$node" --check "$stage/verify-network-routing.mjs"
for source in "$stage"/src/*.js; do "$node" --check "$source"; done

probe() {
  "$node" --env-file="$environment" --env-file="$admin_environment" --input-type=module - "$1" <<'JS'
const phase = process.argv[2];
const base = 'http://127.0.0.1:' + (process.env.LIVE_PORT || '8080');
const get = (path, options) => fetch(base + path, { signal: AbortSignal.timeout(4500), ...options });
try {
  const health = await get('/v1/health');
  if (!health.ok || !(await health.json()).ok) throw new Error();
  if ((await get('/authorize', { method: 'HEAD' })).status !== 200) throw new Error();
  if ((await get('/account', { method: 'HEAD' })).status !== 200) throw new Error();
  if ((await get('/v1/me')).status !== 401 || (await get('/v1/p2p/host/offers')).status !== 401) throw new Error();
  const status = await get('/v1/admin/network', { headers: { authorization: 'Bearer ' + process.env.LIVE_NETWORK_ADMIN_TOKEN } });
  if (!status.ok) throw new Error();
  const data = await status.json();
  if (!data.summary?.by_route || !data.relay_nodes?.some(node => node.node === 'primary' && node.available))
    throw new Error();
  if (phase === 'before' && (data.summary.active || data.relay_nodes.some(node => node.rooms?.length))) {
    console.error('Active relay rooms or game sessions. Restart deferred.');
    process.exit(2);
  }
  console.log(JSON.stringify({ phase, health: health.status, authorization: 401, admin: status.status,
    available_relay_nodes: data.relay_nodes.filter(node => node.available).length }));
} catch {
  console.error('Live API smoke check failed (' + phase + ').');
  process.exit(1);
}
JS
}

wait_healthy() {
  for ((i=0; i<12; i++)); do
    if systemctl is-active --quiet "$unit" && probe "$1"; then return 0; fi
    sleep 2
  done
  return 1
}

probe before
backup=$(mktemp -d /opt/lcereborn-live/backups/network-routing.XXXXXX)
echo "Backup: $backup"
mkdir "$backup/config" "$backup/next"
cp -a --parents "$environment" "$admin_environment" /etc/caddy \
  "/etc/systemd/system/$unit" "/etc/systemd/system/$unit.d" "$live/package.json" "$backup/config"
cp -a "$live"/src/. "$backup/next/"
cp -a "$stage"/src/. "$backup/next/"
chown -R root:root "$backup/next"
find "$backup/next" -type d -exec chmod 0755 {} +
find "$backup/next" -type f -exec chmod 0644 {} +

"$node" --no-warnings --env-file="$environment" --input-type=module - "$backup/live.db" <<'JS'
import { DatabaseSync, backup } from 'node:sqlite';
const source = new DatabaseSync(process.env.LIVE_DB, { readOnly: true });
try { await backup(source, process.argv[2]); }
finally { source.close(); }
const copy = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  if (copy.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('SQLite backup check failed');
  const tables = ['users', 'sessions', 'friend_requests', 'friendships', 'user_achievements', 'relay_state'];
  for (const name of tables) copy.prepare('SELECT count(*) FROM ' + name).get();
  console.log('SQLite backup passed quick_check and contains accounts, sessions, friends, achievements and relay state.');
} finally { copy.close(); }
JS
chmod 0600 "$backup/live.db"
probe before

rollback() {
  local code=$?
  trap - EXIT
  if (( code == 0 )); then return; fi
  set +e
  echo 'New API did not pass verification. Restoring the previous sources.' >&2
  systemctl stop "$unit"
  if [[ -d "$backup/src" ]]; then
    if [[ -d "$live/src" ]]; then mv -- "$live/src" "$backup/failed-src"; fi
    mv -- "$backup/src" "$live/src"
  fi
  if systemctl start "$unit" && wait_healthy rollback; then
    echo 'Previous version restarted and passed the smoke check.' >&2
  else
    echo 'Previous version health check failed.' >&2
  fi
  exit "$code"
}

trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
systemctl stop "$unit"
mv -- "$live/src" "$backup/src"
mv -- "$backup/next" "$live/src"
systemctl start "$unit"
wait_healthy after
curl -fsS --max-time 10 https://api.lcereborn.xyz/v1/health >/dev/null
timeout --signal=TERM 75s "$node" --env-file="$environment" "$stage/verify-network-routing.mjs"
trap - EXIT INT TERM
echo 'Production deployment passed the health checks.'
