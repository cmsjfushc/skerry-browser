// Skerry engine server.
//
//   1. Serves the frontend, so one address gives you the whole browser.
//   2. Runs real Chromium and streams picture + sound to the frontend over a WebSocket.
//   3. Gives everyone the owner invites a separate browser of their own.
//
// Every connection must know the access token. Visitors' IP addresses are never logged,
// never stored and never passed on to websites.

import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { BlockList } from './blocklist.js';
import { Friends } from './friends.js';
import { Accounts } from './google.js';
import { startGuard } from './guard.js';
import { Movies } from './movies.js';
import { OWNER, People } from './people.js';
import { createSession } from './session.js';
import { Vpn } from './vpn.js';

export { checkUrl } from './guard.js';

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
    idleMinutes: Number(env.IDLE_MINUTES || 15),
    maxPeople: Number(env.MAX_PEOPLE || 3),
  };
}

function saveToken(config, token) {
  const file = path.join(config.dataDir, 'token');
  writeFileSync(`${file}.new`, token, { mode: 0o600 });
  renameSync(`${file}.new`, file);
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
  saveToken(config, token);
  return token;
}

export async function createSkerry(config, hooks = {}) {
  const log = hooks.log || ((m) => console.log(m));
  mkdirSync(config.dataDir, { recursive: true });
  let token = loadToken(config);
  const people = new People(config.dataDir, token);
  // Skipped only if you allow private addresses or bring your own proxy.
  const ownProxy = config.extraArgs.some((a) => a.startsWith('--proxy-server'));
  const vpn = config.allowPrivateNetwork || ownProxy ? null : new Vpn({ dataDir: config.dataDir, log, ...hooks.vpn });
  const blockList = new BlockList(config.dataDir, hooks.adultSites);
  const guard = vpn && await startGuard(vpn, blockList);
  const accounts = new Accounts(config.dataDir, token, { connect: guard?.connect, ...hooks.google });
  const friends = new Friends(config.dataDir, () => [OWNER, ...people.guests].filter(({ id }) => accounts.has(id)).map(({ id, name }) => ({ id, name })));
  const movies = new Movies(config.dataDir);
  const tickets = new Map();       // one-time links for downloads and uploads
  const sessions = new Map();      // person id -> that person's own browser
  vpn?.on('change', () => { for (const session of sessions.values()) session.send(vpn.describe()); });
  if (vpn?.enabled) vpn.start();

  function newTicket(data) {
    const id = randomBytes(24).toString('base64url');
    tickets.set(id, data);
    setTimeout(() => tickets.delete(id), 5 * 60_000).unref();
    return id;
  }

  const folderOf = (person) => (person.owner ? config.dataDir : path.join(config.dataDir, 'people', person.id));
  function sessionOf(person) {
    if (!sessions.has(person.id)) {
      sessions.set(person.id, createSession({
        dataDir: folderOf(person), person: person.id, config, hooks, guard: guard?.address || '', connect: guard?.connect, vpn, blockList, newTicket, log,
      }));
    }
    return sessions.get(person.id);
  }

  /** Each running browser needs a lot of memory, so only a few may run at once. */
  async function makeRoom(person) {
    if (person.owner || sessionOf(person).running) return true;
    const running = [...sessions.values()].filter((x) => x.running);
    if (running.length < config.maxPeople) return true;
    const unused = running.find((x) => !x.connected);
    if (!unused) return false;
    await unused.rest();
    return true;
  }

  const listPeople = () => ({ t: 'people', list: people.guests.map(({ id, name }) => ({ id, name, email: accounts.email(id), online: !!sessions.get(id)?.connected })) });
  const ownerOnly = {
    people: () => listPeople(),
    vpn({ file, on: wanted, forget }) {
      if (!vpn) throw new Error('The VPN cannot be combined with ALLOW_PRIVATE_NETWORK or your own proxy.');
      if (forget) vpn.forget();
      else {
        if (file) vpn.save(file);
        if (wanted === false) vpn.turnOff(); else vpn.turnOn();
      }
      return [];
    },
    google: () => accounts.describe(),
    googleSetUp(m) { accounts.setUp(m); return accounts.describe(); },
    googleRequire({ on: wanted }) { accounts.require(wanted); return accounts.describe(); },
    googleForget() { accounts.forget(); friends.refresh(); return accounts.describe(); },
    googleCancel(m, ws) { ws.googleTurn = (ws.googleTurn || 0) + 1; return []; },
    async googleLink(m, ws) {
      const identity = await googleSignIn(ws);
      if (!identity) return [];
      const first = !accounts.ready;
      try { accounts.link(OWNER.id, identity); } catch (e) { return { t: 'googleError', message: e.message }; }
      if (first) accounts.require(true);
      friends.refresh();
      return [{ t: 'googleDone' }, accounts.describe()];
    },
    movies: () => movies.describe(),
    movieAdd({ ref, name, size }) {
      try { const { id } = movies.add({ name, size }); return [movies.describe(), { t: 'movieAdded', ref, id }]; } catch (e) { return { t: 'movieAdded', ref, error: e.message }; }
    },
    movieRename({ id, name }) { movies.rename(id, name); return movies.describe(); },
    movieRemove({ id }) { movies.remove(id); return movies.describe(); },
    renewToken() {
      if (config.token) throw new Error('This token is set by Skerry Manager or the ACCESS_TOKEN setting. Change it there.');
      const next = randomBytes(24).toString('base64url');
      saveToken(config, next);           // first, so a failed write leaves the old token working
      token = next;
      people.renewOwner(token);
      accounts.ownerChanged(token);
      movies.newKey();
      return [{ t: 'renewed', token }, movies.describe()];
    },
    invite: ({ name }) => { const { token: secret, name: clean } = people.add(name); return [{ t: 'invited', name: clean, token: secret }, listPeople()]; },
    async uninvite({ person }) {
      if (!people.remove(String(person))) return listPeople();
      accounts.remove(person);
      friends.forget(person);
      const session = sessions.get(person);
      sessions.delete(person);
      await session?.close(4003);
      rmSync(path.join(config.dataDir, 'people', person), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return listPeople();
    },
  };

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
        return json(res, 200, { app: 'skerry-engine', version: 1, google: accounts.ready });
      }
      if (pathname.startsWith('/api/admin/')) return await admin(pathname.slice(11), req, res);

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

      if (pathname.startsWith('/movies/')) return await movies.serve(pathname, req, res, json);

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

  // Used by Skerry Manager. Needs the owner's token. Never says what anyone is browsing.
  async function admin(action, req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (failures) await new Promise((r) => setTimeout(r, Math.min(5000, failures * 250)));
    if (!token || people.find(token) !== OWNER) {
      failures = Math.min(20, failures + 1);
      return json(res, 401, { error: 'Wrong access token.' });
    }
    failures = 0;
    if (action === 'status' && req.method === 'GET') {
      const online = (id) => !!sessions.get(id)?.connected;
      const memory = os.totalmem();
      return json(res, 200, {
        upSeconds: Math.round(process.uptime()), max: config.maxPeople, owner: { online: online(OWNER.id) },
        people: listPeople().list, browsers: [...sessions.values()].filter((x) => x.browsing).length,
        memory: { used: memory - os.freemem(), total: memory },
        processor: Math.round(100 * os.loadavg()[0] / os.cpus().length),   // percent, over the last minute
        problem: guard ? await Promise.race([guard.problem(), new Promise((r) => setTimeout(r, 1500, null))]) : null,
        network: guard?.speed() || null,                                  // typical times in ms, no addresses
      });
    }
    if (req.method !== 'POST' || !['invite', 'uninvite'].includes(action)) return json(res, 404, { error: 'Not found' });
    let body = '';
    for await (const chunk of req) if ((body += chunk).length > 10_000) return json(res, 413, { error: 'Too large' });
    try {
      const [first] = [await ownerOnly[action](JSON.parse(body))].flat();
      return json(res, 200, first);
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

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
    if (ticket.files.length >= (Number(new URL(req.url, 'http://x').searchParams.get('of')) || 1)) {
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

  /** Runs one sign-in. Problems are shown in the sign-in window, so the answer is then null. */
  async function googleSignIn(ws) {
    const turn = ws.googleTurn = (ws.googleTurn || 0) + 1;        // starting again, or cancelling, ends the one before
    const tell = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
    const wanted = () => ws.readyState === 1 && ws.googleTurn === turn;
    try { return await accounts.signIn(tell, wanted); } catch (e) { if (wanted()) tell({ t: 'googleError', message: e.message }); return null; }
  }

  /** For someone who still has to sign in. person is known when they came with an invite link. */
  async function admit(ws, person) {
    const identity = await googleSignIn(ws);
    if (!identity || ws.readyState !== 1) return;
    try {
      if (person && people.has(person.id)) accounts.link(person.id, identity);
      const id = person ? person.id : accounts.personOf(identity);
      if (!id || !people.has(id)) throw new Error('This Google account has not been invited. Ask for an invite link and open that first.');
      ws.send(JSON.stringify({ t: 'googleDone', token: accounts.addDevice(id) }));
    } catch (e) { ws.send(JSON.stringify({ t: 'googleError', message: e.message })); }
  }

  function onSocket(ws) {
    let visitor = null;            // waiting to sign in with Google
    let person = null;
    let session = null;
    const deadline = setTimeout(() => ws.close(4001, 'No token'), 10_000);
    ws.on('error', () => {});
    ws.on('close', () => { clearTimeout(deadline); if (person) friends.left(person.id, ws); session?.detach(ws); });
    ws.on('message', async (raw, binary) => {
      if (binary) { if (session) friends.relay(person.id, raw); return; }
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m !== 'object') return;
      try {
        if (session) {
          if (person.owner && Object.hasOwn(ownerOnly, m.t)) {
            for (const reply of [await ownerOnly[m.t](m, ws)].flat()) if (ws.readyState === 1) ws.send(JSON.stringify(reply));
            return;
          }
          if (friends.has(m.t)) return friends.live.get(person.id) === ws ? friends.handle(person.id, m) : undefined;
          return await session.handle(ws, m);
        }
        clearTimeout(deadline);
        if (m.t === 'googleCancel') { ws.googleTurn = (ws.googleTurn || 0) + 1; return; }
        if (visitor) { if (m.t === 'googleStart') await admit(ws, visitor.person); return; }
        if (m.t === 'hello' && m.google === true && !m.token && accounts.ready) {
          visitor = { person: null };
          setTimeout(() => { if (!session) ws.close(4001, 'Not signed in'); }, 40 * 60_000).unref();
          return await admit(ws, null);
        }
        if (failures) await new Promise((r) => setTimeout(r, Math.min(5000, failures * 250))); // slows guessing
        const byKey = m.t === 'hello' ? people.find(m.token) : null;
        const found = byKey || (m.t === 'hello' ? people.get(accounts.find(m.token)) : null);
        if (!found) {
          failures = Math.min(20, failures + 1);
          return ws.close(4003, 'Wrong token');
        }
        failures = 0;
        if (byKey && !byKey.owner && accounts.required) {      // an invite link alone is not enough
          visitor = { person: byKey };
          setTimeout(() => { if (!session) ws.close(4001, 'Not signed in'); }, 40 * 60_000).unref();
          return ws.send(JSON.stringify({ t: 'googleNeeded', name: byKey.name }));
        }
        if (!await makeRoom(found)) return ws.close(4008, 'Full');
        if (ws.readyState !== 1 || session) return;
        person = found;
        session = sessionOf(found);
        await session.attach(ws, { owner: found.owner, name: found.owner ? '' : found.name, canRenew: found.owner && !config.token });
        if (ws.readyState === 1) friends.joined(found.id, ws);
      } catch (e) { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'error', message: e.message })); }
    });
  }

  try {
    await sessionOf(OWNER).desktop();          // reports missing programs straight away
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, config.host, resolve); });
  } catch (e) {
    await sessionOf(OWNER).close();
    vpn?.halt();
    guard?.stop();
    throw e.code === 'EADDRINUSE' ? new Error(`port ${config.port} is already in use. Skerry is probably already running.`) : e;
  }

  return {
    get token() { return token; },
    port: server.address().port,
    async close() {
      for (const ws of sockets.clients) ws.terminate();
      server.close();
      server.closeAllConnections();
      await Promise.all([...sessions.values()].map((x) => x.close()));
      vpn?.halt();
    guard?.stop();
    },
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
