#!/bin/sh
set -eu
PATH="/opt/lcereborn-node/bin:$PATH"
export PATH

if [ "$(id -u)" -ne 0 ]; then
  echo 'Run this installer with sudo.' >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 || ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)'; then
  echo 'Install Node.js 22.13 or newer before continuing.' >&2
  exit 1
fi
if [ -e /opt/lcereborn-live ] || [ -e /etc/lcereborn-live.env ] || [ -e /etc/systemd/system/lcereborn-live.service ]; then
  echo 'An LCEReborn Live installation already exists. Nothing was changed.' >&2
  exit 1
fi
if [ ! -f src/server.js ] || [ ! -f site/dist/index.html ] || [ ! -f deploy/lcereborn-live.service ]; then
  echo 'Run from the extracted LCEReborn Live package directory.' >&2
  exit 1
fi

install -d -m 755 /opt/lcereborn-live
cp -R src site package.json /opt/lcereborn-live/
install -m 600 deploy/lcereborn-live.env.example /etc/lcereborn-live.env
install -m 644 deploy/lcereborn-live.service /etc/systemd/system/lcereborn-live.service
systemctl daemon-reload
systemctl enable --now lcereborn-live.service
systemctl --no-pager --full status lcereborn-live.service
