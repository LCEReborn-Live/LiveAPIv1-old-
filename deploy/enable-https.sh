#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo 'Run this script with sudo.' >&2
  exit 1
fi
if ! systemctl is-active --quiet lcereborn-live.service; then
  echo 'Start and verify the LCEReborn Live API first.' >&2
  exit 1
fi
if ! grep -qx 'LIVE_HOST=127.0.0.1' /etc/lcereborn-live.env; then
  echo 'The API must listen only on 127.0.0.1 before enabling this proxy.' >&2
  exit 1
fi
if command -v caddy >/dev/null 2>&1 || [ -e /etc/caddy/Caddyfile ]; then
  echo 'Caddy already exists; inspect its configuration before changing it.' >&2
  exit 1
fi
if ss -H -ltn '( sport = :80 or sport = :443 )' | grep -q .; then
  echo 'TCP port 80 or 443 is already in use; nothing was changed.' >&2
  exit 1
fi
if ! getent ahostsv4 api.kerneldev.qzz.io | awk '{print $1}' | grep -qx '158.178.145.216'; then
  echo 'The API domain does not resolve to the expected public IPv4 address.' >&2
  exit 1
fi

apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
caddy validate --config deploy/Caddyfile --adapter caddyfile
cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before-lcereborn-live
install -m 644 deploy/Caddyfile /etc/caddy/Caddyfile
if grep -q '^LIVE_TRUST_PROXY=' /etc/lcereborn-live.env; then
  sed -i 's/^LIVE_TRUST_PROXY=.*/LIVE_TRUST_PROXY=1/' /etc/lcereborn-live.env
else
  printf '\nLIVE_TRUST_PROXY=1\n' >> /etc/lcereborn-live.env
fi
systemctl restart lcereborn-live.service
systemctl reload caddy.service
echo 'Caddy is configured. Verify https://api.kerneldev.qzz.io/v1/health after ports 80 and 443 are reachable.'
