#!/bin/bash
set -euo pipefail
archive=/tmp/lcereborn-site-redesign.tar.gz
candidate_config=/tmp/lcereborn-site-redesign-Caddyfile
site_root=/opt/lcereborn-live/site
stamp=$(date -u +%Y%m%dT%H%M%SZ)
candidate="$site_root/.candidate-$stamp"
backup="$site_root/dist.backup-$stamp"
config_backup="/etc/caddy/Caddyfile.backup-$stamp"

# Refuse publication when an online listing, either relay, or its health is uncertain.
/opt/lcereborn-node/bin/node --no-warnings --input-type=module <<'NODE'
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const env = Object.fromEntries(readFileSync('/etc/lcereborn-live.env', 'utf8').split(/\r?\n/).filter(x => /^[A-Z_]+=/.test(x)).map(x => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1).replace(/^['"]|['"]$/g, '')]; }));
const db = new DatabaseSync(env.LIVE_DB, { readOnly: true });
const active = db.prepare('SELECT count(*) AS n FROM listings WHERE updated_at > ? OR relay_room_id IS NOT NULL').get(Date.now() - 300000).n;
db.close();
const response = await fetch(env.LIVE_REMOTE_RELAY_TWO_URL.replace(/\/$/, '') + '/health', { headers: { authorization: 'Bearer ' + env.LIVE_REMOTE_RELAY_TWO_SECRET }, signal: AbortSignal.timeout(5000) });
if (!response.ok) throw Error('Standby relay health unavailable');
const standby = await response.json();
if (!Number.isSafeInteger(standby.rooms)) throw Error('Standby relay room count unavailable');
console.log(`Room guard: listings=${active}, standby rooms=${standby.rooms}`);
if (active || standby.rooms) { console.error('Publication stopped: active rooms detected.'); process.exit(2); }
NODE
if ss -H -ltn 'sport >= :30000 and sport <= :55555' | grep -q .; then
  echo 'Publication stopped: a primary relay room port is listening.' >&2
  exit 2
fi

test -r "$archive"
test -r "$candidate_config"
caddy validate --config "$candidate_config" --adapter caddyfile >/dev/null
mkdir -m 755 "$candidate"
tar -xzf "$archive" -C "$candidate"
test -f "$candidate/dist/index.html"
test -f "$candidate/dist/account.html"
test -f "$candidate/dist/authorize.html"
test -f "$candidate/dist/live-pages.css"
test -f "$candidate/dist/unistore/index.htm"
test -f "$candidate/dist/wiki/tutorials/installinganduploadingunistorecontent/index.htm"
test -f "$candidate/dist/source-lcereborn-live.zip"
chmod -R a+rX "$candidate/dist"
cp -a "$site_root/dist" "$backup"
cp -a /etc/caddy/Caddyfile "$config_backup"
echo "Backups: $backup and $config_backup"
install -m 644 "$candidate_config" /etc/caddy/Caddyfile
if ! systemctl reload caddy; then
  cp -a "$config_backup" /etc/caddy/Caddyfile
  systemctl reload caddy || true
  echo 'Caddy reload failed; restored previous configuration.' >&2
  exit 1
fi
mv "$site_root/dist" "$candidate/old-dist"
if ! mv "$candidate/dist" "$site_root/dist"; then
  mv "$candidate/old-dist" "$site_root/dist"
  cp -a "$config_backup" /etc/caddy/Caddyfile
  systemctl reload caddy || true
  echo 'Site swap failed; restored previous site and configuration.' >&2
  exit 1
fi
echo "Site published. Previous site remains at $candidate/old-dist; backup at $backup."
