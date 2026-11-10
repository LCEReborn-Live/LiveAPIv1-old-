#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo 'Run this installer with sudo.' >&2
  exit 1
fi
if [ "$(uname -m)" != x86_64 ]; then
  echo 'This installer is for x86_64 Linux only.' >&2
  exit 1
fi
if [ -e /opt/lcereborn-node ]; then
  echo '/opt/lcereborn-node already exists; nothing was changed.' >&2
  exit 1
fi
tmpdir=$(mktemp -d)
trap 'rm -rf -- "$tmpdir"' EXIT HUP INT TERM
archive="$tmpdir/node.tar.xz"
curl -fL --retry 2 -o "$archive" 'https://nodejs.org/dist/v24.22.2/node-v24.22.2-linux-x64.tar.xz'
printf '%s  %s\n' '48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75' "$archive" | sha256sum -c -
install -d -m 755 /opt/lcereborn-node
tar -xJf "$archive" -C /opt/lcereborn-node --strip-components=1
/opt/lcereborn-node/bin/node --version
