#!/bin/sh
set -e

if [ -n "$TS_AUTHKEY" ]; then
  echo "[Tailscale] Starting userspace tailscaled..."
  tailscaled --tun=userspace-networking --socks5-server=127.0.0.1:1055 --state=/tmp/tailscaled.state --socket=/tmp/tailscaled.sock >/tmp/tailscaled.log 2>&1 &

  i=0
  while [ ! -S /tmp/tailscaled.sock ] && [ $i -lt 30 ]; do
    sleep 0.5
    i=$((i + 1))
  done

  if [ -S /tmp/tailscaled.sock ]; then
    echo "[Tailscale] Connecting to tailnet..."
    tailscale --socket=/tmp/tailscaled.sock up --authkey="${TS_AUTHKEY}" --hostname="${TS_HOSTNAME:-pokeidle-render}" --accept-dns=false || echo "[Tailscale] Warning: tailscale up failed, check TS_AUTHKEY"
    export TS_SOCKS5_PROXY="127.0.0.1:1055"
  else
    echo "[Tailscale] Error: tailscaled socket did not appear in time"
  fi
fi

exec node index.js
