#!/usr/bin/env bash
# Starts the engine in the background (used by GitHub Codespaces).
cd "$(dirname "$0")" || exit 1
mkdir -p data
setsid nohup node server.js > data/engine.log 2>&1 < /dev/null &
sleep 3
cat data/engine.log
