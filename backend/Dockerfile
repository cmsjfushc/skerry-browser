# Build from the project folder:  docker build -f backend/Dockerfile -t skerry .
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium chromium-sandbox xvfb pulseaudio pulseaudio-utils tini ca-certificates git \
      fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev
COPY backend/get-*.js ./
RUN node get-vpn.js && node get-adblock.js && node get-blocklist.js
COPY backend/*.js ./
COPY index.html style.css script.js /app/
COPY assets /app/assets

RUN mkdir /data && chown node:node /data
USER node
# Name lookups and files share these threads. The usual 4 let slow lookups hold up everything.
ENV DATA_DIR=/data PORT=8080 UV_THREADPOOL_SIZE=32
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["tini", "--"]
CMD ["node", "server.js"]
