// Skerry engine server.
//
//   1. Serves the frontend, so one address gives you the whole browser.
//   2. Runs real Chromium and streams picture + sound to the frontend over a WebSocket.
//   3. Runs a second, separate Chromium through Tor for Onion Mode, on request.
//
// Every connection must know the access token. Visitors' IP addresses are never logged,
// never stored and never passed on to websites.

import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Engine } from './engine.js';
import { Tor } from './tor.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.dirname(HERE);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};
const MAX_UPLOAD = 512 * 1024 * 1024;
const on = (v) => /^(1|true|yes)$/i.test(v || '');

export function readConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || path.join(HERE, 'data'));
  return {
    port: Number(env.PORT || 8080),
    host: env.HOST || '0.0.0.0',
    dataDir,
    token: env.ACCESS_TOKEN || '',
    allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
    noSandbox: on(env.CHROMIUM_NO_SANDBOX),
    extraArgs: (env.CHROMIUM_ARGS || '').split(/\s+/).filter(Boolean),
    allowPrivateNetwork: on(env.ALLOW_PRIVATE_NETWORK),
    torSocks: env.TOR_SOCKS || '',
    idleMinutes: Number(env.IDLE_MINUTES || 15),
  };
}

function loadToken(config) {
  if (config.token) {
    if (config.token.length < 16) throw new Error('ACCESS_TOKEN must be at least 16 characters long.');
    return config.token;
  }
  const file = path.join(config.dataDir, 'token');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  mkdirSync(config.dataDir, { recursive: true });
  const token = randomBytes(24).toString('base64url');
  writeFileSync(file, token, { mode: 0o600 });
  return token;
}

/** Only ordinary web addresses may be opened. Returns the clean URL or throws. */
export function checkUrl(input, mode, allowPrivate = false) {
  let url;
  try { url = new URL(input); } catch { throw new Error('That address is not valid.'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https addresses can be opened.');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.endsWith('.onion') && mode !== 'onion') throw new Error('.onion sites only open in Onion Mode.');
  if (!allowPrivate && isPrivateHost(host)) throw new Error('Addresses inside the engine’s own network are blocked.');
  return url.href;
}

function isPrivateHost(host) {
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return true;
  const ip = host.replace(/^\[|\]$/g, '');
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128);
  }
  if (net.isIPv6(ip)) return /^(::|f[cd]|fe[89ab])/i.test(ip);
  return false;
}

export async function createSkerry(config, hooks = {}) {
  const log = hooks.log || ((m) => console.log(m));
  mkdirSync(config.dataDir, { recursive: true });
  const token = loadToken(config);
  const system = await startDesktop(log);
  const tor = new Tor({ socks: config.torSocks, dataDir: config.dataDir, log });

  let client = null;               // the one connected frontend
  let idleTimer = null;
  const engines = { regular: null, onion: null };
  const starting = { regular: null };
  let onion = { state: 'off' };
  const tickets = new Map();       // one-time links for downloads and uploads

  const send = (message) => { if (client?.readyState === 1) client.send(JSON.stringify(message)); };
  const engineFor = (id) => Object.values(engines).find((e) => e?.tabs.has(id));
  const tabMode = (mode) => (mode === 'private' || mode === 'onion' ? mode : 'regular');

  function setOnion(next) { onion = next; send({ t: 'onion', ...onion }); }

  function connectEngine(engine, name) {
    engine.on('log', log);
    engine.on('tab', (tab) => send({ t: 'tab', tab }));
    engine.on('opened', (tab) => send({ t: 'opened', tab }));
    engine.on('closed', ({ id }) => send({ t: 'closed', id }));
    engine.on('download', (file) => send({ t: 'download', file }));
    engine.on('question', (q) => {
      if (client?.readyState === 1) send({ t: 'question', q });
      else engine.answer(q.question, null);
    });
    engine.on('frame', (jpeg, epoch) => {
      if (client?.readyState === 1) client.send(Buffer.concat([Buffer.from([1, epoch & 255]), jpeg]));
    });
    engine.on('audio', (pcm) => {
      // Drop sound rather than let it queue up on a slow connection.
      if (client?.readyState === 1 && client.bufferedAmount < 2_000_000) {
        client.send(Buffer.concat([Buffer.from([2, name === 'onion' ? 1 : 0]), pcm]));
      }
    });
    engine.on('crashed', () => {
      engines[name] = null;
      send({ t: 'reset', mode: name });
      if (name === 'onion') { tor.stop(); setOnion({ state: 'error', message: 'The Onion Mode browser stopped.' }); }
    });
  }

  const engineOptions = (kind) => ({
    kind, dataDir: config.dataDir, display: system.display, audio: system.audio,
    noSandbox: config.noSandbox, extraArgs: config.extraArgs,
  });

  function regularEngine() {
    if (engines.regular) return engines.regular;
    starting.regular ??= (async () => {
      const engine = new Engine(engineOptions('regular'));
      if (view) Object.assign(engine.view, view);
      connectEngine(engine, 'regular');
      try {
        await engine.start();
        engines.regular = engine;
        return engine;
      } catch (e) {
        await engine.stop();
        log(`Chromium failed to start: ${e.message}`);
        throw new Error(/sandbox/i.test(e.message)
          ? 'Chromium’s sandbox is not available on this host. See “Sandbox” in the README.'
          : 'Chromium could not start. Check the engine server’s log.');
      } finally { starting.regular = null; }
    })();
    return starting.regular;
  }

  // ---------- Onion Mode ----------

  let onionJob = Promise.resolve();
  const queueOnion = (fn) => (onionJob = onionJob.then(fn, fn));

  async function onionOn() {
    if (engines.onion) return;
    let engine;
    try {
      setOnion({ state: 'starting', progress: 0, detail: 'Starting Tor' });
      const socks = await tor.start((progress, detail) => setOnion({ state: 'starting', progress, detail }));
      setOnion({ state: 'verifying' });
      engine = new Engine({ ...engineOptions('onion'), socks, ...(hooks.torCheckUrl ? { torCheckUrl: hooks.torCheckUrl } : {}) });
      if (view) Object.assign(engine.view, view);
      connectEngine(engine, 'onion');
      await engine.start();            // throws unless the Tor check passes
      engines.onion = engine;
      tor.onExit(() => queueOnion(() => onionOff('Tor stopped, so Onion Mode was closed.')));
      setOnion({ state: 'connected', exitIp: engine.exitIp, since: Date.now() });
    } catch (e) {
      await engine?.stop();
      await tor.stop();
      setOnion({ state: 'error', message: e.message });
    }
  }

  async function onionOff(problem) {
    const engine = engines.onion;
    engines.onion = null;
    await engine?.stop();
    await tor.stop();
    if (engine) send({ t: 'reset', mode: 'onion' });
    setOnion(problem ? { state: 'error', message: problem } : { state: 'off' });
  }

  // ---------- messages from the frontend ----------

  let view = null;
  const num = (v, min, max, fallback = 0) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);
  const BUTTONS = { 0: 'left', 1: 'middle', 2: 'right' };

  const handlers = {
    async open({ id, mode, url }) {
      mode = tabMode(mode);
      if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id)) return;
      const clean = checkUrl(url, mode, config.allowPrivateNetwork);
      if (mode === 'onion' && !engines.onion) throw new Error('Onion Mode is not connected, so nothing was opened.');
      const engine = mode === 'onion' ? engines.onion : await regularEngine();
      await engine.open(id, mode, clean);
      if (shown.id === id) await engine.activate(id, shown.epoch);
    },
    close: ({ id }) => engineFor(id)?.close(id),
    async show({ id, epoch }) {
      shown = { id, epoch: num(epoch, 0, 1e9) };
      const target = engineFor(id);
      for (const e of Object.values(engines)) if (e && e !== target) await e.pausePicture();
      if (target) await target.activate(id, shown.epoch);
    },
    async view(m) {
      view = {
        width: Math.round(num(m.width, 200, 3840, 1280)), height: Math.round(num(m.height, 150, 2160, 720)),
        dpr: num(m.dpr, 1, 2, 1), zoom: num(m.zoom, 0.5, 3, 1),
        quality: ['low', 'medium', 'high'].includes(m.quality) ? m.quality : 'medium',
      };
      for (const e of Object.values(engines)) await e?.setView(view);
    },
    back: ({ id }) => engineFor(id)?.go(id, -1),
    forward: ({ id }) => engineFor(id)?.go(id, 1),
    reload: ({ id }) => engineFor(id)?.input(id, 'Page.reload', {}),
    stop: ({ id }) => engineFor(id)?.input(id, 'Page.stopLoading', {}),
    shown: () => { for (const e of Object.values(engines)) e?.frameShown(); },

    mouse({ id, kind, x, y, button, buttons, clicks, mods }) {
      const type = { down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved' }[kind];
      const engine = engineFor(id);
      if (!type || !engine) return;
      x = num(x, 0, 8000); y = num(y, 0, 8000);
      engine.input(id, 'Input.dispatchMouseEvent', {
        type, x, y, modifiers: num(mods, 0, 15), buttons: num(buttons, 0, 7),
        button: kind === 'move' ? 'none' : BUTTONS[button] || 'left',
        clickCount: kind === 'move' ? 0 : num(clicks, 1, 3, 1),
      });
      if (kind === 'move') engine.cursorAt(id, x, y).then((c) => c && send({ t: 'cursor', id, cursor: c }));
    },
    wheel({ id, x, y, dx, dy, mods }) {
      engineFor(id)?.input(id, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: num(x, 0, 8000), y: num(y, 0, 8000),
        deltaX: num(dx, -5000, 5000), deltaY: num(dy, -5000, 5000), modifiers: num(mods, 0, 15),
      });
    },
    key({ id, down, key, code, vk, mods, repeat }) {
      if (typeof key !== 'string' || key.length > 32) return;
      mods = num(mods, 0, 15);
      const text = key === 'Enter' ? '\r' : [...key].length === 1 && !(mods & 6) ? key : '';
      engineFor(id)?.input(id, 'Input.dispatchKeyEvent', {
        type: !down ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
        key, code: String(code || ''), windowsVirtualKeyCode: num(vk, 0, 255), modifiers: mods, autoRepeat: !!repeat,
        ...(down && text ? { text, unmodifiedText: text } : {}),
      });
    },
    text: ({ id, text }) => { engineFor(id)?.input(id, 'Input.insertText', { text: String(text).slice(0, 1_000_000) }); },

    answer({ question, value }) {
      // File answers may only come from our own upload endpoint, never from a message.
      if (tickets.get(question)) return;
      for (const e of Object.values(engines)) e?.answer(question, value ?? null);
    },
    async selection({ id, ask }) { send({ t: 'selection', ask, text: await engineFor(id)?.selection(id) || '' }); },
    async inspect({ id, ask, x, y }) { send({ t: 'inspected', ask, info: await engineFor(id)?.inspect(id, num(x, 0, 8000), num(y, 0, 8000)) || null }); },
    async find({ id, text, backwards }) { send({ t: 'found', found: await engineFor(id)?.find(id, String(text).slice(0, 200), !!backwards) || false }); },
    async suggest({ ask, engine, text }) { send({ t: 'suggestions', ask, list: await suggest(engine, String(text).slice(0, 200)) }); },

    onion: ({ on: wanted }) => { queueOnion(() => (wanted ? onionOn() : onionOff())); },
    newIdentity: () => { queueOnion(async () => { await onionOff(); await onionOn(); }); },

    async wipe() {
      const engine = engines.regular || new Engine(engineOptions('regular'));
      engines.regular = null;
      await engine.stop();
      engine.eraseFiles();
      send({ t: 'reset', mode: 'regular' });
      send({ t: 'wiped' });
    },
    ticket({ file }) {
      for (const e of Object.values(engines)) {
        const found = e?.filePath(String(file));
        if (!found) continue;
        send({ t: 'ticket', file, path: `/download/${newTicket({ download: found })}` });
        return;
      }
      throw new Error('That download is no longer on the engine.');
    },
    uploadTicket({ question }) {
      const engine = Object.values(engines).find((e) => e?.questions?.has(question));
      if (engine) send({ t: 'uploadTicket', question, path: `/upload/${newTicket({ upload: engine, question })}` });
    },
  };
  let shown = { id: null, epoch: 0 };

  function newTicket(data) {
    const id = randomBytes(24).toString('base64url');
    tickets.set(id, data);
    setTimeout(() => tickets.delete(id), 5 * 60_000).unref();
    return id;
  }

  // ---------- web server ----------

  const originAllowed = (origin, host) => {
    if (!origin || !config.allowedOrigins.length) return true; // the token is still required
    try { if (new URL(origin).host === host) return true; } catch { return false; }
    return config.allowedOrigins.includes(origin);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://x');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');

      if (pathname === '/api/health') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        return json(res, 200, { app: 'skerry-engine', version: 1 });
      }

      const download = pathname.match(/^\/download\/([\w-]+)$/);
      if (download && req.method === 'GET') {
        const file = tickets.get(download[1])?.download;
        tickets.delete(download[1]);
        if (!file || !existsSync(file.path)) return json(res, 404, { error: 'This download link has expired.' });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream', 'Content-Length': statSync(file.path).size,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
          'Cache-Control': 'no-store',
        });
        return await pipeline(createReadStream(file.path), res);
      }

      const upload = pathname.match(/^\/upload\/([\w-]+)$/);
      if (upload) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'PUT');
        res.setHeader('Access-Control-Allow-Headers', 'X-File-Name');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const ticket = tickets.get(upload[1]);
        if (req.method !== 'PUT' || !ticket?.upload) return json(res, 404, { error: 'This upload link has expired.' });
        return await receiveUpload(req, res, ticket);
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Not allowed' });
      serveFrontend(pathname, res);
    } catch {
      if (!res.headersSent) json(res, 400, { error: 'Bad request' }); else res.destroy();
    }
  });

  async function receiveUpload(req, res, ticket) {
    const name = path.basename(decodeURIComponent(String(req.headers['x-file-name'] || 'file')).replace(/[\0-\x1f\\]/g, '_')).slice(0, 180);
    if (!name || name === '.' || name === '..') return json(res, 400, { error: 'Bad file name' });
    if (Number(req.headers['content-length']) > MAX_UPLOAD) return json(res, 413, { error: 'File is too large' });
    const folder = path.join(ticket.upload.dataDir, `${ticket.upload.kind}-downloads`, `up-${randomBytes(8).toString('hex')}`);
    mkdirSync(folder, { recursive: true });
    const target = path.join(folder, name);
    let size = 0;
    await pipeline(req, async function* (source) {
      for await (const chunk of source) {
        if ((size += chunk.length) > MAX_UPLOAD) throw new Error('too large');
        yield chunk;
      }
    }, createWriteStream(target));
    (ticket.files ??= []).push(target);
    if (ticket.files.length >= num(Number(new URL(req.url, 'http://x').searchParams.get('of')), 1, 100, 1)) {
      tickets.delete(req.url.split('/').pop().split('?')[0]);
      ticket.upload.answer(ticket.question, ticket.files);
    }
    json(res, 200, { ok: true });
  }

  function serveFrontend(pathname, res) {
    const name = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).slice(1);
    // Only these files exist as far as visitors are concerned.
    if (!/^(index\.html|style\.css|script\.js|assets\/[\w.-]+)$/.test(name)) return json(res, 404, { error: 'Not found' });
    const file = path.join(FRONTEND, name);
    if (!existsSync(file) || !statSync(file).isFile()) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    createReadStream(file).pipe(res);
  }

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/engine' || !originAllowed(req.headers.origin, req.headers.host)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req, socket, head, onSocket);
  });

  let failures = 0;
  const digest = (s) => createHash('sha256').update(String(s)).digest();

  function onSocket(ws) {
    let trusted = false;
    const deadline = setTimeout(() => ws.close(4001, 'No token'), 10_000);
    ws.on('error', () => {});
    ws.on('close', () => {
      clearTimeout(deadline);
      if (client === ws) disconnected();
    });
    ws.on('message', async (raw, binary) => {
      if (binary) return;
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (!trusted) {
        clearTimeout(deadline);
        if (failures) await new Promise((r) => setTimeout(r, Math.min(5000, failures * 250))); // slows guessing
        if (m.t !== 'hello' || !timingSafeEqual(digest(m.token), digest(token))) {
          failures = Math.min(20, failures + 1);
          return ws.close(4003, 'Wrong token');
        }
        failures = 0;
        trusted = true;
        return welcome(ws);
      }
      if (ws !== client || !Object.hasOwn(handlers, m.t)) return;
      try { await handlers[m.t](m); } catch (e) { send({ t: 'error', id: m.id, message: e.message }); }
    });
  }

  function welcome(ws) {
    if (client && client !== ws) client.close(4000, 'Opened somewhere else');
    client = ws;
    clearTimeout(idleTimer);
    const tabs = Object.values(engines).flatMap((e) => (e ? [...e.tabs.values()].map((t) => e.describe(t)) : []));
    const files = Object.values(engines).flatMap((e) => (e ? [...e.files.values()] : []));
    send({ t: 'welcome', tabs, files, onion, audio: system.audio });
  }

  function disconnected() {
    client = null;
    shown = { id: null, epoch: 0 };
    for (const e of Object.values(engines)) { e?.pausePicture(); e?.cancelQuestions(); }
    idleTimer = setTimeout(async () => {
      const engine = engines.regular;
      engines.regular = null;
      await engine?.stop();
      if (engines.onion) await queueOnion(() => onionOff());
      log('No viewer for a while: browsers closed to save memory.');
    }, config.idleMinutes * 60_000);
    idleTimer.unref();
  }

  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, config.host, resolve); });
  } catch (e) {
    system.stop();
    throw e.code === 'EADDRINUSE' ? new Error(`port ${config.port} is already in use. Skerry is probably already running.`) : e;
  }

  return {
    token,
    port: server.address().port,
    async close() {
      clearTimeout(idleTimer);
      for (const ws of sockets.clients) ws.terminate();
      server.close();
      server.closeAllConnections();
      await Promise.all(Object.values(engines).map((e) => e?.stop()));
      await tor.stop();
      system.stop();
    },
  };
}

async function suggest(engine, text) {
  const q = encodeURIComponent(text);
  const url = {
    google: `https://suggestqueries.google.com/complete/search?client=firefox&q=${q}`,
    duckduckgo: `https://duckduckgo.com/ac/?type=list&q=${q}`,
    bing: `https://api.bing.com/osjson.aspx?query=${q}`,
  }[engine];
  if (!url || !text.trim()) return [];
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
    const data = await r.json();
    return (Array.isArray(data?.[1]) ? data[1] : []).filter((s) => typeof s === 'string').slice(0, 6);
  } catch { return []; }
}

/** Starts the invisible screen and the virtual sound card that Chromium needs. */
async function startDesktop(log) {
  const runtime = mkdtempSync(path.join(os.tmpdir(), 'skerry-'));
  process.env.XDG_RUNTIME_DIR = runtime;
  const children = [];

  const screen = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  children.push(screen);
  const display = await new Promise((resolve, reject) => {
    screen.once('error', () => reject(new Error('Xvfb is not installed. See the README.')));
    screen.once('exit', () => reject(new Error('Xvfb could not start.')));
    screen.stdio[3].once('data', (d) => resolve(`:${String(d).trim()}`));
  });

  const address = path.join(runtime, 'pulse.sock');
  const sound = spawn('pulseaudio', [
    '-n', '--daemonize=no', '--exit-idle-time=-1', '--disallow-exit', '--use-pid-file=no',
    `--load=module-native-protocol-unix socket=${address} auth-anonymous=1`,
    '--load=module-null-sink sink_name=skerry_unused',
  ], { stdio: 'ignore' });
  children.push(sound);
  let soundFailed = false;
  sound.once('error', () => { soundFailed = true; });
  sound.once('exit', () => { soundFailed = true; });
  for (let i = 0; i < 50 && !existsSync(address) && !soundFailed; i++) await new Promise((r) => setTimeout(r, 100));
  const audio = existsSync(address) && !soundFailed;
  if (audio) process.env.PULSE_SERVER = `unix:${address}`;
  else log('PulseAudio is not available, so there will be no sound.');

  return {
    display, audio,
    stop() { children.forEach((c) => c.kill('SIGKILL')); rmSync(runtime, { recursive: true, force: true }); },
  };
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** The address to open, with the token in the part after # (which is never sent to servers). */
function openLink(port, token) {
  const { CODESPACE_NAME: name, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: domain } = process.env;
  const base = name ? `https://${name}-${port}.${domain || 'app.github.dev'}` : `http://localhost:${port}`;
  return `${base}/#token=${encodeURIComponent(token)}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = readConfig();
  if (process.argv.includes('--link')) {
    console.log(`\n  Open your browser here:\n\n  ${openLink(config.port, loadToken(config))}\n`);
  } else {
    try {
      const app = await createSkerry(config);
      console.log(`\n  Skerry engine is running.\n\n  Open:   ${openLink(app.port, app.token)}\n  Token:  ${app.token}\n\n  Keep the token private: anyone who has it can use your browser.\n`);
      let closing = false;
      for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, async () => { if (closing) return; closing = true; await app.close(); process.exit(0); });
      }
    } catch (e) {
      console.error(`\n  Skerry engine could not start: ${e.message}\n`);
      process.exit(1);
    }
  }
}
