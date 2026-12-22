#!/usr/bin/env bash
# Builds Skerry-Manager.exe for Windows. Needs Go 1.25 or newer.
set -e
cd "$(dirname "$0")"
rm -rf bundle && mkdir -p bundle/backend
cp -r ../index.html ../style.css ../script.js ../assets ../docker-compose.yml ../.dockerignore bundle/
cp ../backend/*.js ../backend/package.json ../backend/package-lock.json ../backend/Dockerfile bundle/backend/
rm -f bundle/backend/test.js
mkdir -p dist
version=$(date -u +%Y%m%d%H%M)
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -H=windowsgui -X main.version=$version ${EXTRA_LDFLAGS:-}" -o dist/Skerry-Manager.exe .
# version.json tells older copies about this one. whats-new.txt is shown to the user, on one line.
notes=$(tr '\n"\\' "  /" < whats-new.txt | sed 's/ *$//')
printf '{ "version": "%s", "sha256": "%s", "notes": "%s" }\n' "$version" "$(sha256sum dist/Skerry-Manager.exe | cut -d' ' -f1)" "$notes" > dist/version.json
echo "Built manager/dist/Skerry-Manager.exe"
