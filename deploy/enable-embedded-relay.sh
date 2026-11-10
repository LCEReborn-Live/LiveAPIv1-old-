#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then echo 'Run with sudo.' >&2; exit 1; fi
if ! systemctl is-active --quiet lcereborn-live.service; then echo 'API must be running.' >&2; exit 1; fi
if ! grep -qx 'LIVE_RELAY_ENABLED=0' /etc/lcereborn-live.env; then echo 'Relay configuration already exists.' >&2; exit 1; fi
if grep -Eq '^LIVE_RELAY_(BIND|PUBLIC_HOST|CONTROL_PORT|FIRST_PORT|LAST_PORT)=' /etc/lcereborn-live.env; then
  echo 'Relay settings already exist; inspect them manually.' >&2; exit 1
fi
if [ -e /etc/lcereborn-live.env.before-relay ] || [ -e /etc/systemd/system/lcereborn-live.service.d/relay.conf ] || [ -e /etc/systemd/system/lcereborn-live-cert-refresh.timer ]; then
  echo 'A relay backup or configuration already exists; nothing was changed.' >&2; exit 1
fi
cert=/var/lib/caddy/.local/share/caddy/certificates/acme-v02.api.letsencrypt.org-directory/api.kerneldev.qzz.io/api.kerneldev.qzz.io.crt
key=/var/lib/caddy/.local/share/caddy/certificates/acme-v02.api.letsencrypt.org-directory/api.kerneldev.qzz.io/api.kerneldev.qzz.io.key
test -r "$cert" && test -r "$key"
openssl x509 -in "$cert" -checkend 86400 -noout >/dev/null
cp -p /etc/lcereborn-live.env /etc/lcereborn-live.env.before-relay
completed=0
rollback() {
  if [ "$completed" -ne 1 ]; then
    cp -p /etc/lcereborn-live.env.before-relay /etc/lcereborn-live.env || true
    rm -f /etc/systemd/system/lcereborn-live.service.d/relay.conf
    systemctl disable --now lcereborn-live-cert-refresh.timer >/dev/null 2>&1 || true
    systemctl daemon-reload || true
    systemctl restart lcereborn-live.service || true
  fi
}
trap rollback EXIT
install -d -m 755 /etc/systemd/system/lcereborn-live.service.d
install -m 644 deploy/relay-credentials.conf /etc/systemd/system/lcereborn-live.service.d/relay.conf
install -m 644 deploy/lcereborn-live-cert-refresh.service /etc/systemd/system/lcereborn-live-cert-refresh.service
install -m 644 deploy/lcereborn-live-cert-refresh.timer /etc/systemd/system/lcereborn-live-cert-refresh.timer
sed -i 's/^LIVE_RELAY_ENABLED=0$/LIVE_RELAY_ENABLED=1/' /etc/lcereborn-live.env
cat >> /etc/lcereborn-live.env <<'EOF'
LIVE_RELAY_BIND=0.0.0.0
LIVE_RELAY_PUBLIC_HOST=api.kerneldev.qzz.io
LIVE_RELAY_CONTROL_PORT=8081
LIVE_RELAY_FIRST_PORT=30000
LIVE_RELAY_LAST_PORT=30009
EOF
systemctl daemon-reload
systemctl restart lcereborn-live.service
ready=0
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:8080/v1/health | grep -q '"relay":"embedded"'; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then echo 'Relay did not become ready.' >&2; exit 1; fi
systemctl enable --now lcereborn-live-cert-refresh.timer
completed=1
echo 'Encrypted embedded relay is running; external firewall rules are still required.'
