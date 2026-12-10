#!/usr/bin/env bash
# LEGACY: installs the original VM + Cloudflare quick-tunnel setup. Production now runs on AWS behind Caddy; see docs/DEPLOY.md.
# Installs and starts both services on this VM (needs sudo). Prints the public URL.
set -euo pipefail
cd "$(dirname "$0")"
sudo cp pfcb.service pfcb-tunnel.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pfcb.service pfcb-tunnel.service
echo "waiting for tunnel URL..."
for _ in $(seq 1 30); do
  url=$(sudo journalctl -u pfcb-tunnel.service --no-pager -n 100 | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1 || true)
  [ -n "$url" ] && break
  sleep 2
done
echo "public URL: ${url:-<not found, see: sudo journalctl -u pfcb-tunnel>}"
