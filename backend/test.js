// Run with: npm test
// Uses a small local website, so no internet connection is needed.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { startDesktop } from './session.js';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { over } from './vpn.js';
import { Friends } from './friends.js';
import { Accounts, readIdentity } from './google.js';
import { Saved } from './saved.js';
import { Movies } from './movies.js';
import { Engine, findAdBlocker } from './engine.js';
import { BlockList } from './blocklist.js';
import { isPrivateAddress, publicNetwork, startGuard } from './guard.js';
import { createSession } from './session.js';
import { fetchText, readWireGuard } from './vpn.js';
import { checkUrl, createSkerry, readConfig } from './server.js';

const PAGE = `<!doctype html><title>Home page</title><style>*{margin:0}a,input,select,button{position:absolute;left:0;width:200px;height:30px}</style>
<a href="/two" style="top:0">two</a><a href="/two" target="_blank" style="top:40px">popup</a>
<input id=i style="top:80px"><select id=s style="top:120px" onchange="document.title='picked '+value"><option>a<option>b</select>
<button style="top:160px" onclick="document.title='said '+prompt('Name?')">ask</button>
<button style="top:200px" onclick="const c=new AudioContext(),o=c.createOscillator();o.connect(c.destination);o.start()">beep</button>
<a href="/file" style="top:240px">file</a><input type=file style="top:280px" onchange="document.title='file '+files[0].name">`;

let site, base, app, ws, dir;
const seen = [];
const trackerSaw = [];
const waiting = [];
const send = (t, m = {}) => ws.send(JSON.stringify({ t, ...m }));
function until(match, ms = 5000) {
  const hit = seen.find(match);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve, reject) => {
    const w = { match, resolve };
    waiting.push(w);
    setTimeout(() => reject(new Error(`timed out waiting for ${match}`)), ms).unref();
  });
}
const forget = () => { seen.length = 0; };
const click = (id, x, y) => { for (const kind of ['move', 'down', 'up']) send('mouse', { id, kind, x, y, button: 0, clicks: 1 }); };
const guests = new Map();
const connect = (token, inbox) => new Promise((resolve) => {
  const s = new WebSocket(`ws://127.0.0.1:${app.port}/engine`);
  if (inbox) guests.set(s, inbox);
  s.on('open', () => { s.send(JSON.stringify({ t: 'hello', token })); });
  s.on('message', (d, binary) => {
    const m = binary ? { t: d[0] === 1 ? 'frame' : 'audio', epoch: d[1], data: d.subarray(2) } : JSON.parse(d);
    if (m.t === 'welcome') resolve({ s, welcome: m });
    if (m.t === 'frame') s.send('{"t":"shown"}');
    if (guests.has(s)) return void guests.get(s).push(m);
    seen.push(m);
    for (const w of [...waiting]) if (w.match(m)) { waiting.splice(waiting.indexOf(w), 1); w.resolve(m); }
  });
  s.on('close', (code) => resolve({ code }));
});

before(async () => {
  site = http.createServer((req, res) => {
    if (req.url === '/file') { res.setHeader('Content-Disposition', 'attachment; filename="hello.txt"'); return res.end('hello'); }
    if (req.url.startsWith('/tracker')) { trackerSaw.push(req.headers.cookie || 'none'); res.setHeader('Set-Cookie', 'track=1; Max-Age=999'); res.setHeader('Content-Type', 'text/html'); return res.end('t'); }
    if (req.url.startsWith('/embeds')) { const t = decodeURIComponent(req.url.split('?')[1]); res.setHeader('Content-Type', 'text/html'); return res.end(`<iframe id=f src="${t}"></iframe><script>let n=0;f.onload=()=>{if(++n===1)f.src="${t}?2";else document.title='embeds done'}</script>`); }
    if (req.url === '/pagead/js/adsbygoogle.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end('window.adRan = 1'); }
    if (req.url === '/ads') { res.setHeader('Content-Type', 'text/html'); return res.end('<title>ads</title><script src="http://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script>'); }
    if (req.url.startsWith('/cookie')) { const had = req.headers.cookie || 'none'; res.setHeader('Set-Cookie', 'a=1; Max-Age=999'); res.setHeader('Content-Type', 'text/html'); return res.end(`<title>${req.url} ${had}</title>`); }
    res.setHeader('Content-Type', 'text/html');
    res.end(req.url === '/two' ? '<title>Page two</title>two' : PAGE);
  }).listen(0, '127.0.0.1');
  await new Promise((r) => site.once('listening', r));
  base = `http://127.0.0.1:${site.address().port}`;
  dir = mkdtempSync(path.join(os.tmpdir(), 'skerry-test-'));
  // Left behind by a Skerry in an older container. Every test below fails if it stops Chromium from starting.
  mkdirSync(path.join(dir, 'regular-profile'), { recursive: true });
  symlinkSync('0a1b2c3d4e5f-42', path.join(dir, 'regular-profile', 'SingletonLock'));
  app = await createSkerry(
    { ...readConfig(), port: 0, host: '127.0.0.1', dataDir: dir, token: '', allowPrivateNetwork: true },
    { log: () => {} },
  );
  ({ s: ws } = await connect(app.token));
  send('view', { width: 800, height: 600, dpr: 1, zoom: 1, quality: 'medium' });
}, { timeout: 30000 });

after(async () => { await app?.close(); site?.close(); site?.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });

test('unsafe addresses are refused', () => {
  for (const bad of ['file:///etc/passwd', 'chrome://settings', 'javascript:1', 'http://localhost/', 'http://127.1/', 'http://169.254.169.254/', 'http://[::1]/', 'http://10.0.0.1/']) {
    assert.throws(() => checkUrl(bad), bad);
  }
  assert.throws(() => checkUrl('http://abc.onion/'), /does not open/);
  assert.equal(checkUrl('http://example.com/'), 'http://example.com/');
});

test('a wrong token is rejected', async () => assert.equal((await connect('nope')).code, 4003));

test('only frontend files are served', async () => {
  const get = async (p) => (await fetch(`http://127.0.0.1:${app.port}${p}`)).status;
  assert.equal(await get('/backend/server.js'), 404);
  assert.equal(await get('/assets/..%2fbackend%2fpackage.json'), 404);
  assert.equal(await get('/api/health'), 200);
});

test('pages load, links work, and back and forward work', async () => {
  send('show', { id: 'a', epoch: 1 });
  send('open', { id: 'a', mode: 'regular', url: base });
  await until((m) => m.tab?.title === 'Home page' && !m.tab.loading);
  const frame = await until((m) => m.t === 'frame');
  assert.equal(frame.data[0], 0xff);
  forget(); click('a', 20, 15);
  await until((m) => m.tab?.title === 'Page two' && m.tab.canBack);
  forget(); send('back', { id: 'a' });
  await until((m) => m.tab?.title === 'Home page' && m.tab.canForward && !m.tab.canBack && !m.tab.loading);
  await new Promise((r) => setTimeout(r, 300));   // the page is drawn, so the next test can click on it
});

test('typing, copying, dropdowns, prompts and popups work', async () => {
  click('a', 20, 95);
  for (const key of 'Hi!') { send('key', { id: 'a', down: true, key }); send('key', { id: 'a', down: false, key }); }
  send('key', { id: 'a', down: true, key: 'a', code: 'KeyA', vk: 65, mods: 2 });
  await new Promise((r) => setTimeout(r, 300));
  send('selection', { id: 'a', ask: 1 });
  assert.equal((await until((m) => m.t === 'selection')).text, 'Hi!');

  click('a', 20, 135);
  const list = (await until((m) => m.q?.type === 'select')).q;
  assert.deepEqual(list.options.map((o) => o.label), ['a', 'b']);
  send('answer', { question: list.question, value: 1 });
  await until((m) => m.tab?.title === 'picked b');

  click('a', 20, 175);
  const ask = (await until((m) => m.q?.type === 'dialog')).q;
  assert.equal(ask.message, 'Name?');
  send('answer', { question: ask.question, value: { accept: true, text: 'Sam' } });
  await until((m) => m.tab?.title === 'said Sam');

  click('a', 20, 55);
  const popup = (await until((m) => m.t === 'opened')).tab;
  assert.equal(popup.opener, 'a');
  await until((m) => m.tab?.id === popup.id && m.tab.title === 'Page two');
  send('close', { id: popup.id });
});

test('sound reaches the frontend', async () => {
  click('a', 20, 215);
  const audio = await until((m) => m.t === 'audio');
  assert.ok(audio.data.some((b) => b !== 0));
});

test('downloads and uploads work', async () => {
  click('a', 20, 255);
  const { file } = await until((m) => m.file?.state === 'completed');
  assert.equal(file.name, 'hello.txt');
  send('ticket', { file: file.id });
  const { path: link } = await until((m) => m.t === 'ticket');
  const url = `http://127.0.0.1:${app.port}${link}`;
  assert.equal(await (await fetch(url)).text(), 'hello');
  assert.equal((await fetch(url)).status, 404, 'links work once');

  click('a', 20, 295);
  const { q } = await until((m) => m.q?.type === 'files');
  send('uploadTicket', { question: q.question });
  const up = await until((m) => m.t === 'uploadTicket');
  const r = await fetch(`http://127.0.0.1:${app.port}${up.path}?of=1`, { method: 'PUT', body: 'x', headers: { 'X-File-Name': 'cat.txt' } });
  assert.equal(r.status, 200);
  await until((m) => m.tab?.title === 'file cat.txt');
});

test('private tabs do not share cookies with regular tabs', async () => {
  let n = 0;
  // A new address each time, so an old title can never be mistaken for the new one.
  const visit = async (id, mode) => {
    const page = `/cookie${++n}`;
    send('open', { id, mode, url: base + page });
    const { tab } = await until((m) => m.tab?.id === id && m.tab.title.startsWith(`${page} `));
    return tab.title.replace(page, 'cookie');
  };
  assert.equal(await visit('a', 'regular'), 'cookie none');
  assert.equal(await visit('a', 'regular'), 'cookie a=1');
  assert.equal(await visit('p', 'private'), 'cookie none');
  send('close', { id: 'p' });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await visit('p2', 'private'), 'cookie none');
});

test('clearing site data removes cookies', async () => {
  forget(); send('wipe');
  await until((m) => m.t === 'wiped');
  forget(); send('open', { id: 'n', mode: 'regular', url: `${base}/cookie` });
  assert.equal((await until((m) => m.tab?.id === 'n' && m.tab.title.startsWith('/cookie'))).tab.title, '/cookie none');
});

test('cookies that follow people between websites are blocked', async () => {
  // localhost and 127.0.0.1 count as two different websites.
  const other = base.replace('127.0.0.1', 'localhost');
  forget(); send('open', { id: 'k', mode: 'regular', url: `${base}/embeds?${encodeURIComponent(`${other}/tracker`)}` });
  await until((m) => m.tab?.id === 'k' && m.tab.title === 'embeds done');
  assert.deepEqual(trackerSaw, ['none', 'none']);
});

test('friends get a separate browser, and the owner can remove them', async () => {
  forget(); send('invite', { name: 'Ana' });
  const { token } = await until((m) => m.t === 'invited');
  assert.equal(readdirSync(dir).some((f) => f.startsWith('people') && f.endsWith('.json') && readFileSync(path.join(dir, f), 'utf8').includes(token)), false, 'the token itself is not stored');
  send('open', { id: 'mine', mode: 'regular', url: `${base}/cookie-owner` });
  await until((m) => m.tab?.id === 'mine' && m.tab.title.startsWith('/cookie-owner'));

  const inbox = [];
  const say = (t, m = {}) => ana.s.send(JSON.stringify({ t, ...m }));
  const hears = async (match) => { for (let i = 0; i < 100; i++) { const hit = inbox.find(match); if (hit) return hit; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`the guest never got ${match}`); };
  const ana = await connect(token, inbox);
  assert.equal(ana.welcome.owner, false);
  assert.deepEqual(ana.welcome.tabs, [], 'the owner’s tabs are not visible');
  assert.equal(ws.readyState, 1, 'the owner stays connected');
  say('open', { id: 'g', mode: 'regular', url: `${base}/cookie-guest` });
  assert.equal((await hears((m) => m.tab?.id === 'g' && m.tab.title.startsWith('/cookie-guest'))).tab.title, '/cookie-guest none');

  // A guest cannot touch the owner's tabs, invite people or remove people.
  say('invite', { name: 'Eve' }); say('people'); say('close', { id: 'mine' }); say('selection', { id: 'mine', ask: 7 });
  assert.equal((await hears((m) => m.ask === 7)).text, '');
  assert.equal(inbox.some((m) => m.t === 'invited' || m.t === 'people'), false);

  // A guest cannot make the engine hand over one of its own files.
  say('open', { id: 'g', mode: 'regular', url: base });
  await hears((m) => m.tab?.title === 'Home page' && !m.tab.loading);
  for (const kind of ['move', 'down', 'up']) say('mouse', { id: 'g', kind, x: 20, y: 295, button: 0, clicks: 1 });
  const { q } = await hears((m) => m.q?.type === 'files');
  say('answer', { question: q.question, value: [path.join(dir, 'token')] });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(inbox.some((m) => m.tab?.title.startsWith('file ')), false);

  forget(); send('people');
  const { list } = await until((m) => m.t === 'people');
  assert.deepEqual(list.map((p) => [p.name, p.online]), [['Ana', true]]);
  const left = new Promise((r) => ana.s.once('close', r));
  send('uninvite', { person: list[0].id });
  assert.equal(await left, 4003);
  assert.equal((await connect(token, [])).code, 4003);
  send('selection', { id: 'mine', ask: 8 });
  await until((m) => m.ask === 8);
});

test('private addresses are blocked however they are reached', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fd00::1', 'fe80::1']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['140.82.112.3', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
  const guard = await startGuard();
  const [host, port] = guard.address.split(':');
  const target = site.address().port;
  for (const name of ['127.0.0.1', 'localhost']) {
    assert.equal(await new Promise((r) => http.get({ host, port, path: `http://${name}:${target}/two` }, (res) => { res.resume(); r(res.statusCode); })), 502);
    assert.equal(await new Promise((r) => http.request({ host, port, method: 'CONNECT', path: `${name}:${target}` }).on('connect', (res, socket) => { socket.destroy(); r(res.statusCode); }).end()), 502);
  }
  guard.stop();
});

test('logins are cleared when someone is away, and not while they are here', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'skerry-away-'));
  const make = () => createSession({ dataDir: folder, config: { ...readConfig({}), noSandbox: true }, hooks: { awayMinute: 100 }, guard: '', newTicket: () => '', log() {} });
  const fake = () => { const got = []; return { readyState: 1, bufferedAmount: 0, got, close() {}, send(d) { if (typeof d === 'string') got.push(JSON.parse(d)); } }; };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const mark = path.join(folder, 'regular-profile', 'login');
  const signIn = () => { mkdirSync(path.dirname(mark), { recursive: true }); writeFileSync(mark, 'x'); };
  let s = make();
  let c = fake();
  try {
    signIn();
    await s.attach(c, {});
    await wait(1700);
    assert.equal(existsSync(mark), true, 'off until chosen');
    await s.handle(c, { t: 'autoClear', minutes: 7 });
    assert.match(c.got.at(-1).message, /auto-clear/);
    await s.handle(c, { t: 'autoClear', minutes: 15 });             // 1.5 seconds in this test
    for (let i = 0; i < 5; i++) { await wait(500); await s.handle(c, { t: 'here' }); }
    assert.equal(existsSync(mark), true, 'kept while they are here');
    await wait(2200);                                              // connected, but in the background
    assert.equal(existsSync(mark), false);
    assert.equal(c.got.some((m) => m.t === 'cleared'), true);

    signIn(); await s.handle(c, { t: 'here' }); s.detach(c);
    await wait(2200);
    assert.equal(existsSync(mark), false, 'cleared after closing Skerry');
    c = fake(); await s.attach(c, {});
    const hello = c.got.find((m) => m.t === 'welcome');
    assert.deepEqual([hello.autoClear, hello.cleared], [15, true]);

    signIn(); await s.handle(c, { t: 'here' }); await s.close();     // the engine is switched off meanwhile
    await wait(1700);
    assert.equal(existsSync(mark), true);
    s = make(); c = fake(); await s.attach(c, {});
    assert.equal(existsSync(mark), false, 'cleared before they can use it again');
    assert.equal(c.got.find((m) => m.t === 'welcome').cleared, true);
  } finally { await s.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('the owner can replace their token, and a guest cannot', async () => {
  const old = app.token;
  forget(); send('invite', { name: 'Kim' });
  const { token: kim } = await until((m) => m.t === 'invited');
  const inbox = [];
  const guest = await connect(kim, inbox);
  assert.equal(guest.welcome.canRenew, false);
  guest.s.send(JSON.stringify({ t: 'renewToken' }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(app.token, old);
  forget(); send('renewToken');
  const { token } = await until((m) => m.t === 'renewed');
  assert.notEqual(token, old);
  assert.equal(readFileSync(path.join(dir, 'token'), 'utf8'), token, 'kept for the next start');
  assert.equal((await connect(old, [])).code, 4003, 'the old one is refused');
  assert.equal(ws.readyState, 1, 'this device stays connected');
  assert.equal(guest.s.readyState, 1, 'friends stay connected');
  const again = await fetch(`http://127.0.0.1:${app.port}/api/admin/status`, { headers: { Authorization: `Bearer ${app.token}` } });
  assert.equal(again.status, 200);
  forget(); send('people');
  const { list } = await until((m) => m.t === 'people');
  send('uninvite', { person: list.find((p) => p.name === 'Kim').id });
  await until((m) => m.t === 'people' && !m.list.some((p) => p.name === 'Kim'));
});

test('only safe settings are taken from a VPN file', () => {
  const key = `${'A'.repeat(43)}=`;
  const good = `[Interface]\nPrivateKey = ${key}\nAddress = 10.2.0.2/32\nDNS = 10.2.0.1\nPostUp = rm -rf /\n[Peer] # one\nPublicKey = ${key}\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 192.0.2.5:51820\nTunnelDomains = x\n`;
  const clean = readWireGuard(good);
  assert.match(clean, /Endpoint = 192\.0\.2\.5:51820/);
  assert.doesNotMatch(clean, /PostUp|TunnelDomains/);
  for (const [from, to, why] of [
    ['DNS = 10.2.0.1', '', /DNS/], ['0.0.0.0/0, ', '', /part of the internet/], [`PrivateKey = ${key}`, 'PrivateKey = $HOME', /private key/],
    ['192.0.2.5:51820', '$(id):1', /server address/], ['[Peer]', '[Socks5]', /\[Peer\]/], ['10.2.0.2/32', 'nope', /address/],
  ]) assert.throws(() => readWireGuard(good.replace(from, to)), why);
  assert.throws(() => readWireGuard('hello'), /not a WireGuard file/);
});

test('small downloads only use the connection they are given', async () => {
  const { port } = site.address();
  const asked = [];
  // 192.0.2.1 does not exist, so this only works through the given connection.
  const text = await fetchText('http://192.0.2.1/two', async (host, p) => { asked.push([host, p]); return net.connect(port, '127.0.0.1'); }, 2000);
  assert.match(text, /Page two/);
  assert.deepEqual(asked, [['192.0.2.1', 80]]);
  await assert.rejects(fetchText(`${base}/two`, () => Promise.reject(new Error('vpn')), 2000), /vpn/);
});

test('with the VPN on but not connected, nothing goes around it', async () => {
  const vpn = Object.assign(new EventEmitter(), { enabled: false, status: { state: 'error' }, connect: () => Promise.reject(new Error('down')) });
  const guard = await startGuard(vpn);
  try {
    vpn.enabled = true;
    for (const host of ['example.com', '1.1.1.1']) await assert.rejects(guard.connect(host, 80), /down/);
    await assert.rejects(guard.connect('192.168.1.1', 80), /private/);
    const text = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: guard.address.split(':')[1], path: 'http://example.com/' }, (r) => { let t = ''; r.on('data', (d) => { t += d; }).on('end', () => resolve(t)); }));
    assert.match(text, /VPN is not connected/);
  } finally { guard.stop(); }
});

test('the manager API needs the owner’s token and shows who is on', async () => {
  const call = (action, token, body) => fetch(`http://127.0.0.1:${app.port}/api/admin/${action}`, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal((await call('status', 'wrong')).status, 401);
  const invited = await (await call('invite', app.token, { name: 'Bo' })).json();
  assert.equal((await call('status', invited.token)).status, 401, 'guests cannot use it');
  const bo = await connect(invited.token, []);
  const status = await (await call('status', app.token)).json();
  assert.equal(status.owner.online, true);
  const [person] = status.people;
  assert.deepEqual([person.name, person.online], ['Bo', true]);
  assert.equal(JSON.stringify(status).includes(invited.token), false);
  assert.equal((await call('invite', app.token, { name: ' ' })).status, 400);
  assert.deepEqual((await (await call('uninvite', app.token, { person: person.id })).json()).list, []);
  bo.s.terminate();
});

test('the ad blocker works in regular and private tabs and can be turned off', { skip: !findAdBlocker() && 'not installed' }, async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'skerry-ads-'));
  const { display, stop } = await startDesktop(() => {});
  const make = (adBlock) => new Engine({ kind: 'regular', dataDir: folder, display, audio: false, env: {}, noSandbox: process.env.CHROMIUM_NO_SANDBOX === '1', adBlock,
    extraArgs: ['--host-resolver-rules=MAP * 127.0.0.1:' + site.address().port] });
  const adRan = async (engine, mode) => {
    const id = `ad-${mode}-${Math.random().toString(36).slice(2)}`;
    const tab = await engine.open(id, mode, 'http://example.com/ads');
    for (let i = 0; i < 50 && await tab.page.title().catch(() => '') !== 'ads'; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(await tab.page.title(), 'ads');
    const ran = await tab.page.evaluate(() => !!window.adRan);
    await engine.close(id);
    return ran;
  };
  let engine = make(true);
  try {
    await engine.start();
    assert.equal(await adRan(engine, 'regular'), false);
    assert.equal(await adRan(engine, 'private'), false);
    await engine.stop();
    engine = make(false);              // the same profile, now with the blocker off
    await engine.start();
    assert.equal(await adRan(engine, 'regular'), true);
    await engine.setAdBlock(true);
    assert.equal(await adRan(engine, 'regular'), false);
    await engine.setAdBlock(false);
    assert.equal(await adRan(engine, 'private'), true);
  } finally { await engine.stop(); stop(); rmSync(folder, { recursive: true, force: true }); }
});

test('movies arrive in parts, play in pieces and stay private to the owner', async () => {
  const at = `http://127.0.0.1:${app.port}`;
  const ask = async (t, m) => { forget(); send(t, m); return until((x) => x.t === (t === 'movieAdd' ? 'movieAdded' : 'movies')); };
  assert.match((await ask('movieAdd', { ref: 'a', name: 'virus.exe', size: 5 })).error, /not a movie/);
  assert.match((await ask('movieAdd', { ref: 'a', name: 'big.mp4', size: 1e15 })).error, /space/);
  const { id } = await ask('movieAdd', { ref: 'a', name: 'My.Holiday.mp4', size: 10 });
  const { path: folder, list } = await ask('movies');
  assert.deepEqual([list.length, list[0].name, list[0].have], [1, 'My Holiday', 0]);
  const url = `${at}${folder}${id}`;
  const put = (n, body) => fetch(`${url}?at=${n}`, { method: 'PUT', body });
  assert.equal((await put(0, '01234')).status, 200);
  const late = await put(0, '01234');            // the same part twice does no harm
  assert.deepEqual([late.status, await late.json()], [409, { have: 5 }]);
  assert.equal((await ask('movieAdd', { ref: 'b', name: 'My.Holiday.mp4', size: 10 })).id, id, 'carries on');
  assert.equal((await put(5, '567890')).status, 413);
  assert.equal((await put(5, '56789')).status, 200);
  const piece = async (range) => { const r = await fetch(url, { headers: { range } }); return [r.status, r.headers.get('content-range'), await r.text()]; };
  assert.deepEqual(await piece('bytes=2-4'), [206, 'bytes 2-4/10', '234']);
  assert.deepEqual(await piece('bytes=7-'), [206, 'bytes 7-9/10', '789']);
  assert.deepEqual(await piece('bytes=-2'), [206, 'bytes 8-9/10', '89']);
  assert.equal((await piece('bytes=50-'))[0], 416);
  assert.equal((await fetch(`${url}.jpg`, { method: 'PUT', body: '<script>' })).status, 400);
  for (const bad of [`/movies/wrong/${id}`, `${folder}movies.json`, `${folder}../token`, `${folder}ffff`]) assert.equal((await fetch(at + bad)).status, 404, bad);
  assert.equal(new Movies(dir).list.length, 1, 'still there after a restart');
  const inbox = [];
  forget(); send('invite', { name: 'Movie friend' });
  const { token } = await until((m) => m.t === 'invited');
  const guest = await connect(token, inbox);
  guest.s.send(JSON.stringify({ t: 'movies' }));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!inbox.some((m) => m.t === 'movies'));
  guest.s.close();
  assert.equal((await ask('movieRemove', { id })).list.length, 0);
  assert.equal((await fetch(url)).status, 404);
  assert.ok(!existsSync(path.join(dir, 'movies', id)));
});

test('the engine keeps no list of visited sites on its computer', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'skerry-history-'));
  const { display, stop } = await startDesktop(() => {});
  const old = path.join(folder, 'regular-profile', 'Default');
  mkdirSync(old, { recursive: true });
  writeFileSync(path.join(old, 'History-journal'), 'left by an earlier version');
  const engine = new Engine({ kind: 'regular', dataDir: folder, display, audio: false, env: {}, noSandbox: process.env.CHROMIUM_NO_SANDBOX === '1' });
  try {
    await engine.start();
    const tab = await engine.open('h1', 'regular', `${base}/two`);
    for (let i = 0; i < 50 && await tab.page.title().catch(() => '') !== 'Page two'; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(await tab.page.title(), 'Page two');
    await new Promise((r) => setTimeout(r, 1500));
    await engine.stop();
    for (const name of readdirSync(old).filter((n) => /^(History|Top Sites|Favicons)/.test(n))) {
      const text = readFileSync(path.join(old, name)).toString('latin1');
      assert.ok(!text.includes(new URL(base).host) && !text.includes('Page two') && !text.includes('earlier version'), name);
    }
  } finally { await engine.stop(); stop(); rmSync(folder, { recursive: true, force: true }); }
});

test('the block list covers whole websites and cannot be switched off', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'skerry-block-'));
  const list = new BlockList(folder, new Set(['adult.example', 'pics.shared.example']));
  const has = (...names) => names.map((n) => list.has(n));
  assert.deepEqual(has('adult.example', 'WWW.Adult.Example.', 'a.b.adult.example', 'pics.shared.example', 'any.xxx'), [true, true, true, true, true]);
  assert.deepEqual(has('shared.example', 'notadult.example', 'example', 'essex.example'), [false, false, false, false]);
  // Changes come from a file only. Switches saved by an earlier version no longer count.
  writeFileSync(path.join(folder, 'blocklist.json'), JSON.stringify({ on: false, safeSearch: false, sites: ['games.example'], allowed: ['ok.adult.example'] }));
  const own = new BlockList(folder, new Set(['adult.example']));
  assert.deepEqual(['m.games.example', 'ok.adult.example', 'adult.example'].map((n) => own.has(n)), [true, false, true]);
  assert.equal(own.route('www.bing.com'), 'strict.bing.com');

  // The proxy refuses it for plain and encrypted connections, before looking anything up.
  const guard = await startGuard(null, list);
  const [host, port] = guard.address.split(':');
  const first = (text) => new Promise((resolve) => { const s = net.connect(port, host, () => s.write(text)); s.once('data', (d) => { resolve(String(d)); s.destroy(); }); });
  assert.match(await first('GET http://adult.example/ HTTP/1.1\r\nHost: adult.example\r\n\r\n'), /^HTTP\/1.1 403/);
  assert.match(await first('CONNECT adult.example:443 HTTP/1.1\r\nHost: adult.example\r\n\r\n'), /^HTTP\/1.1 502/);
  guard.stop();

  forget(); send('blocklist', { on: false });     // not even the owner can switch it off
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!seen.some((m) => m.t === 'blocklist'));
  rmSync(folder, { recursive: true, force: true });
});

test('switching tabs quickly never breaks the picture', async () => {
  forget();
  for (const id of ['q1', 'q2']) send('open', { id, mode: 'regular', url: `${base}/two` });
  await until((m) => m.tab?.id === 'q2' && m.tab.title === 'Page two');
  forget();
  for (let i = 0; i < 12; i++) {
    send('show', { id: i % 3 ? 'q1' : 'q2', epoch: 100 + i });
    send('view', { width: 800 + i, height: 600, dpr: 1, zoom: 1, quality: 'medium' });
  }
  await until((m) => m.t === 'frame' && m.epoch === 111);
  assert.deepEqual(seen.filter((m) => m.t === 'error'), []);
  send('close', { id: 'q1' }); send('close', { id: 'q2' });
});

test('search engines are reached through their SafeSearch servers', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'skerry-safe-'));
  const list = new BlockList(folder, new Set());
  for (const n of ['google.com', 'www.google.com', 'www.google.co.uk', 'www.google.com.au', 'WWW.Google.de.', 'www.google.cat']) assert.equal(list.route(n), 'forcesafesearch.google.com', n);
  assert.deepEqual(['www.bing.com', 'bing.com', 'duckduckgo.com'].map((n) => list.route(n)), ['strict.bing.com', 'strict.bing.com', 'safe.duckduckgo.com']);
  for (const n of ['mail.google.com', 'accounts.google.com', 'www.youtube.com', 'google.example.com', 'notgoogle.com', 'api.bing.com', 'links.duckduckgo.com']) assert.equal(list.route(n), n);
  const went = [];
  const vpn = Object.assign(new EventEmitter(), { enabled: true, status: { state: 'on' }, async connect(host, port) { went.push(`${host}:${port}`); throw new Error('test'); } });
  const guard = await startGuard(vpn, list);
  const [host, port] = guard.address.split(':');
  const visit = (name) => new Promise((resolve) => { const s = net.connect(port, host, () => s.write(`CONNECT ${name}:443 HTTP/1.1\r\nHost: ${name}\r\n\r\n`)); s.once('data', () => { s.destroy(); resolve(); }); });
  await visit('www.google.com');
  await visit('www.bing.com');
  await visit('www.wikipedia.org');
  guard.stop();
  assert.deepEqual(went, ['forcesafesearch.google.com:443', 'strict.bing.com:443', 'www.wikipedia.org:443']);
  rmSync(folder, { recursive: true, force: true });
});

test('names are looked up once and a silent address does not hold up a page', async () => {
  const answering = net.createServer((s) => s.on('error', () => {})).listen(0, '127.0.0.1');
  await new Promise((r) => answering.once('listening', r));
  const { port } = answering.address();
  const asked = [], dialled = [];
  const network = publicNetwork({
    lookup: async (name, { family }) => {
      asked.push(`${name} ${family}`);
      await new Promise((r) => setTimeout(r, 30));
      if (name === 'six.example' && family === 4) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      if (name === 'gone.example') throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return { 'slow.example': [{ address: '192.0.2.1' }, { address: '192.0.2.2' }], 'home.example': [{ address: '192.168.1.1' }] }[name] || [{ address: '192.0.2.2' }];
    },
    dial: (address) => {
      dialled.push(address);
      return address === '192.0.2.1' ? new net.Socket() : net.connect(port, '127.0.0.1');   // the first never answers
    },
  });
  const sockets = await Promise.all(Array.from({ length: 40 }, () => network.connect('many.example', 443)));
  assert.equal(asked.length, 1, 'one lookup for forty connections');
  const began = Date.now();
  sockets.push(await network.connect('slow.example', 443));
  assert.ok(Date.now() - began < 2000, 'moved on quickly');
  assert.deepEqual(dialled.slice(-2), ['192.0.2.1', '192.0.2.2']);
  sockets.push(await network.connect('six.example', 443));
  assert.deepEqual(asked.slice(-2), ['six.example 4', 'six.example 6']);
  await assert.rejects(network.connect('home.example', 443), /private/);
  await assert.rejects(network.connect('home.example', 443), /private/);
  const before = asked.length;
  await assert.rejects(network.connect('gone.example', 443));
  await assert.rejects(network.connect('gone.example', 443));
  assert.equal(asked.length, before + 4, 'failures are not remembered');
  const speed = network.speed();
  assert.ok(speed.lookup >= 25 && speed.connect !== null);
  sockets.forEach((s) => s.destroy());
  answering.close();
});

test('a second name lookup helps when the first gives no answer, and only then', async () => {
  const server = net.createServer((s) => s.on('error', () => {})).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const fail = (code) => Promise.reject(Object.assign(new Error(code), { code }));
  let normal = 0; const asked = [];
  const network = publicNetwork({
    lookup: (name) => { normal++; return name === 'none.example' ? fail('ENOTFOUND') : name === 'hangs.example' ? new Promise(() => {}) : fail('EAI_AGAIN'); },
    second: async (name) => { asked.push(name); return [{ address: name === 'home.example' ? '10.0.0.1' : '192.0.2.2' }]; },
    dial: () => net.connect(server.address().port, '127.0.0.1'),
  });
  await assert.rejects(network.connect('none.example', 443));
  assert.deepEqual(asked, [], 'a clear no is respected');
  const sockets = [await network.connect('hangs.example', 443)];
  const before = normal;
  sockets.push(await network.connect('again.example', 443));
  assert.equal(normal, before, 'the silent lookup is skipped for a while');
  await assert.rejects(network.connect('home.example', 443), /private/);
  sockets.forEach((s) => s.destroy());
  server.close();
});

test('bookmarks and settings are kept per person, and only in a safe form', () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'skerry-saved-'));
  const saved = new Saved(folder);
  assert.equal(saved.put('bookmarks', [{ url: 'https://a.example/', title: 'A', extra: 1 }, { url: 'javascript:alert(1)', title: 'bad' }, null]), 1);
  assert.equal(saved.put('prefs', { theme: 'dark', clock: 'yes', engineUrl: 'https://evil.example', shortcuts: [{ url: 'https://b.example/', title: 'B' }, { url: 'data:x' }] }), 1);
  assert.equal(saved.put('prefs', { theme: 'light' }), 2);
  saved.put('photo', 'data:image/png;base64,AAAA"); color: red');
  const again = new Saved(folder).describe();
  assert.equal(again.id, saved.id);
  assert.deepEqual(again.items.bookmarks.value, [{ url: 'https://a.example/', title: 'A', icon: '' }]);
  assert.deepEqual(again.items.prefs, { rev: 2, value: { theme: 'light' } });
  assert.equal(again.items.photo.value, '');
  for (const key of ['history', '__proto__', 'constructor']) assert.throws(() => saved.put(key, []));
  saved.forget();
  assert.deepEqual(new Saved(folder).describe().items, {});
  rmSync(folder, { recursive: true });
});

test('Google accounts: only checked answers count, and each belongs to one person', () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'skerry-google-'));
  const id = '123456-abc.apps.googleusercontent.com';
  const card = (o) => `x.${Buffer.from(JSON.stringify({ aud: id, iss: 'https://accounts.google.com', exp: Date.now() / 1000 + 60, sub: '1', email: 'a@example.com', ...o })).toString('base64url')}.x`;
  assert.deepEqual(readIdentity(card({}), id), { sub: '1', email: 'a@example.com' });
  for (const bad of [{ aud: 'other' }, { iss: 'https://evil.example' }, { iss: 'https://accounts.google.com.evil.example' }, { exp: 1 }, { sub: '' }]) assert.throws(() => readIdentity(card(bad), id));
  const a = new Accounts(folder, 'key one');
  assert.throws(() => a.setUp({ id: 'nope', secret: 'GOCSPX-1234567890' }));
  a.setUp({ id, secret: 'GOCSPX-1234567890' });
  assert.throws(() => a.require(true), /own Google account/);
  a.link('owner', { sub: '1', email: '' }); a.require(true); a.link('friend', { sub: '2', email: '' });
  assert.throws(() => a.link('friend', { sub: '3' }), /different Google/);
  assert.throws(() => a.link('other', { sub: '1' }), /someone else/);
  const mine = a.addDevice('owner'), theirs = a.addDevice('friend');
  assert.equal(a.find(mine), 'owner'); assert.equal(a.find('x'), null); assert.equal(a.find(undefined), null);
  assert.ok(!readFileSync(path.join(folder, 'accounts.json'), 'utf8').includes(mine));
  assert.equal(new Accounts(folder, 'key one').find(mine), 'owner');
  const later = new Accounts(folder, 'key two');
  assert.equal(later.find(mine), null, 'a new key signs the owner out everywhere');
  assert.equal(later.find(theirs), 'friend');
  later.remove('friend'); assert.equal(later.find(theirs), null); assert.equal(later.personOf({ sub: '2' }), null);
  assert.ok(!JSON.stringify(later.describe()).includes('GOCSPX'));
  rmSync(folder, { recursive: true });
});

test('requests over a connection of our own name the right host', () => {
  const url = new URL('https://oauth2.googleapis.com/token');
  const req = https.request(url, over(url, new PassThrough()));
  assert.equal(req.getHeader('host'), 'oauth2.googleapis.com');     // Google answers 404 to anything else
  req.on('error', () => {});
  req.destroy();
});

test('friends: both must agree, and nobody else can chat or watch', () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'skerry-friends-'));
  const members = [{ id: 'owner', name: 'Owner' }, { id: 'a1', name: 'Ann' }, { id: 'b2', name: 'Bob' }];
  const f = new Friends(folder, () => members);
  const got = {};
  for (const { id } of members) { got[id] = []; f.joined(id, { readyState: 1, bufferedAmount: 0, send: (m) => got[id].push(Buffer.isBuffer(m) ? m : JSON.parse(m)) }); }
  const last = (id, t) => got[id].filter((m) => m.t === t).at(-1);
  const pictures = (id) => got[id].filter(Buffer.isBuffer).length;
  assert.throws(() => f.handle('a1', { t: 'chatSend', id: 'b2', text: 'hi' }), /not friends/);
  assert.throws(() => f.handle('a1', { t: 'chatOpen', id: '../../token' }));
  f.handle('a1', { t: 'friendAdd', id: 'b2' });
  assert.throws(() => f.handle('a1', { t: 'shareStart', id: 'b2' }), /not friends/);
  f.handle('b2', { t: 'friendAdd', id: 'a1' });
  f.handle('a1', { t: 'chatSend', id: 'b2', text: ' hi\0 ' });
  assert.equal(last('b2', 'chatItem').item.text, 'hi');
  assert.equal(new Friends(folder, () => members).describe('b2').list.find((p) => p.id === 'a1').unread, 1);
  assert.equal(last('owner', 'chatItem'), undefined);

  const packet = (whole, at) => { const b = Buffer.alloc(20); b[0] = 3; b[1] = whole ? 1 : 0; b.writeUInt32LE(at, 2); return b; };
  f.handle('a1', { t: 'shareStart', id: 'b2' });
  assert.throws(() => f.handle('owner', { t: 'shareWatch', id: 'a1' }), /stopped sharing/);
  f.handle('b2', { t: 'shareWatch', id: 'a1' });
  f.relay('a1', packet(false, 1));
  assert.equal(pictures('b2'), 0, 'starts with a whole picture');
  f.relay('a1', packet(true, 2));
  f.relay('a1', packet(false, 3));
  f.relay('b2', packet(true, 4));                   // not sharing
  assert.equal(pictures('b2'), 2);
  assert.equal(pictures('a1') + pictures('owner'), 0);
  f.handle('b2', { t: 'friendRemove', id: 'a1' });
  assert.ok(last('b2', 'shareOver') && last('a1', 'shareEnd'));
  f.relay('a1', packet(true, 5));
  assert.equal(pictures('b2'), 2);
  assert.equal(readdirSync(path.join(folder, 'chats')).length, 0);
  rmSync(folder, { recursive: true });
});
