#!/usr/bin/env bash
# Gets the engine running and prints its private link. Safe to run as often as you like.
# Used by GitHub Codespaces.   --install only installs what is missing.
cd "$(dirname "$0")" || exit 1
port="${PORT:-8080}"
running() { curl -fs --max-time 2 "http://127.0.0.1:$port/api/health" 2>/dev/null | grep -q skerry-engine; }

install_missing() {
  if ! command -v Xvfb >/dev/null || ! command -v pulseaudio >/dev/null \
     || ! { command -v chromium || command -v google-chrome || [ -n "$CHROMIUM_PATH" ] || [ -e /opt/pw-browsers/chromium ]; } >/dev/null; then
    echo "Installing Chromium and sound. This takes a few minutes..."
    sudo apt-get update || echo "Some package lists could not be refreshed. Carrying on."
    sudo apt-get install -y --no-install-recommends chromium chromium-sandbox xvfb pulseaudio pulseaudio-utils \
      fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji || return 1
  fi
  [ -d node_modules/ws ] && [ -d node_modules/puppeteer-core ] || npm ci --omit=dev || return 1
  [ -x bin/wireproxy ] || node get-vpn.js || echo "The VPN program could not be installed. Everything else still works."
  node get-blocklist.js || echo "The block list could not be installed. Everything else still works."
  node get-adblock.js || echo "The ad blocker could not be installed. Everything else still works."
}

if ! running; then
  install_missing || { echo "The installation failed. The reason is shown above."; exit 1; }
fi
[ "$1" = "--install" ] && exit 0

if running; then
  echo "Skerry is already running."
else
  mkdir -p data
  UV_THREADPOOL_SIZE=32 setsid nohup node server.js > data/engine.log 2>&1 < /dev/null &
  for _ in $(seq 20); do sleep 1; running && break; done
  if ! running; then
    echo "Skerry did not start. The reason:"
    cat data/engine.log
    exit 1
  fi
fi
node server.js --link
