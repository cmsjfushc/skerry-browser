#!/usr/bin/env bash
# Builds Skerry-Manager.exe for Windows. Needs Go 1.25 or newer.
set -e
cd "$(dirname "$0")"
rm -rf bundle && mkdir -p bundle/backend
cp -r ../index.html ../style.css ../script.js ../assets ../docker-compose.yml ../.dockerignore bundle/
cp ../backend/*.js ../backend/package.json ../backend/package-lock.json ../backend/Dockerfile bundle/backend/
rm -f bundle/backend/test.js
mkdir -p dist
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -H=windowsgui" -o dist/Skerry-Manager.exe .
echo "Built manager/dist/Skerry-Manager.exe"
