// Sends regular browsing through a VPN, using a WireGuard file from any VPN company.
//
// The tunnel itself is wireproxy (https://github.com/windtf/wireproxy), a separate program
// that needs no special rights. While the VPN is switched on, guard.js connects through it
// and nowhere else, so if the tunnel fails, pages stop loading instead of showing this
// computer's address. "Connected" is only reported after a check made through the tunnel.

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IP_CHECKS = ['https://api.ipify.org/?format=json', 'https://ipinfo.io/json'];
const KEY = /^[A-Za-z0-9+/]{43}=$/;

/**
 * Reads a WireGuard file and keeps only the settings we understand. Nothing else in the
 * file reaches wireproxy, because some of its options would send traffic around the tunnel.
 */
export function readWireGuard(text) {
  const bad = (why) => new Error(`This VPN file cannot be used: ${why}`);
  const parts = [];
  for (let line of String(text).slice(0, 20_000).split(/\r?\n/)) {
    line = line.replace(/[#;].*$/, '').trim();
    if (!line) continue;
    const head = line.match(/^\[(\w+)\]$/);
    if (head) { parts.push({ kind: head[1].toLowerCase(), values: {} }); continue; }
    const [, name, value] = line.match(/^(\w+)\s*=\s*(.*)$/) || [];
    if (!name || !parts.length) throw bad('it is not a WireGuard file.');
    const { values } = parts.at(-1);
    const key = name.toLowerCase();
    values[key] = values[key] ? `${values[key]},${value}` : value;
  }
  const me = parts.filter((p) => p.kind === 'interface');
  const peers = parts.filter((p) => p.kind === 'peer');
  if (me.length !== 1 || peers.length !== 1) throw bad('it needs one [Interface] and one [Peer] part.');
  const own = me[0].values;
  const peer = peers[0].values;
  const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

  if (!KEY.test(own.privatekey || '')) throw bad('the private key is missing. Download the file again.');
  if (!KEY.test(peer.publickey || '')) throw bad('the public key is missing.');
  if (peer.presharedkey && !KEY.test(peer.presharedkey)) throw bad('the preshared key is not valid.');
  const addresses = list(own.address);
  if (!addresses.length || !addresses.every((a) => net.isIP(a.split('/')[0]) && /^[^/]+(\/\d{1,3})?$/.test(a))) throw bad('the address is missing or not valid.');
  const dns = list(own.dns).filter((d) => net.isIP(d));
  if (!dns.length) throw bad('it has no DNS server, so names of websites would be looked up outside the VPN.');
  if (!list(peer.allowedips).includes('0.0.0.0/0')) throw bad('it only covers part of the internet. AllowedIPs must include 0.0.0.0/0.');
  const [, host, port] = (peer.endpoint || '').match(/^(\[[0-9a-f:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/i) || [];
  if (!host || Number(port) < 1 || Number(port) > 65535) throw bad('the server address is missing or not valid.');
  const mtu = Number(own.mtu);

  return [
    '[Interface]', `PrivateKey = ${own.privatekey}`, `Address = ${addresses.join(', ')}`, `DNS = ${dns.join(', ')}`,
    ...(mtu >= 1280 && mtu <= 1500 ? [`MTU = ${mtu}`] : []),
    '', '[Peer]', `PublicKey = ${peer.publickey}`, ...(peer.presharedkey ? [`PresharedKey = ${peer.presharedkey}`] : []),
    `Endpoint = ${host}:${port}`, 'AllowedIPs = 0.0.0.0/0, ::/0', 'PersistentKeepalive = 25', '',
  ].join('\n');
}

function findProgram() {
  const places = [process.env.WIREPROXY_PATH, path.join(HERE, 'bin', 'wireproxy'), ...(process.env.PATH || '').split(':').map((p) => path.join(p, 'wireproxy'))];
  return places.find((p) => p && existsSync(p));
}

export class Vpn extends EventEmitter {
  /** @param {{dataDir:string, log:(m:string)=>void, checks?:string[], every?:number}} o */
  constructor({ dataDir, log, checks = IP_CHECKS, every = 60_000 }) {
    super();
    Object.assign(this, { log, checks, every });
    this.folder = path.join(dataDir, 'vpn');
    this.file = path.join(this.folder, 'wireguard.conf');
    this.flag = path.join(this.folder, 'on');
    this.enabled = existsSync(this.flag);  // stays on after a restart, so nothing slips out before it connects
    this.status = { state: this.enabled ? 'starting' : 'off' };
    this.run = 0;                          // changes whenever the tunnel is started or stopped
  }

  get ready() { return existsSync(this.file); }
  describe() { return { t: 'vpn', ...this.status, saved: this.ready }; }
  set(status) { this.status = status; this.emit('change'); }

  save(text) {
    const clean = readWireGuard(text);
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writeFileSync(`${this.file}.new`, clean, { mode: 0o600 });
    renameSync(`${this.file}.new`, this.file);
  }

  forget() { this.turnOff(); rmSync(this.folder, { recursive: true, force: true }); this.emit('change'); }

  turnOn() {
    if (!this.ready) throw new Error('Add your VPN file first.');
    writeFileSync(this.flag, '');
    this.enabled = true;
    this.emit('switch');                   // closes connections made without the VPN
    this.start();
  }

  turnOff() {
    this.halt();
    rmSync(this.flag, { force: true });
    this.enabled = false;
    this.emit('switch');
    this.set({ state: 'off' });
  }

  halt() {
    this.run++;
    clearTimeout(this.timer);
    this.child?.kill();
    this.child = null;
    this.port = 0;
  }

  async start(again = false) {
    this.halt();
    const run = this.run;
    const current = () => run === this.run;
    if (!again) this.set({ state: 'starting' });
    try {
      const program = findProgram();
      if (!program) throw new Error('The VPN program is missing. Update Skerry, then start it again.');
      const port = await freePort();
      if (!current()) return;
      const conf = path.join(this.folder, 'wireproxy.conf');
      writeFileSync(conf, `${readFileSync(this.file, 'utf8')}\n[Socks5]\nBindAddress = 127.0.0.1:${port}\n`, { mode: 0o600 });
      // It gets no environment. What it prints is thrown away, because it names the sites people visit.
      const child = spawn(program, ['-s', '-c', conf], { stdio: 'ignore', env: {} });
      this.child = child;
      child.once('error', (e) => { if (current()) this.fail(e.message); });
      child.once('exit', () => { if (current()) this.fail('The VPN program stopped.'); });
      await listening(port, current);
      if (!current()) return;
      this.port = port;
      await this.check(run);
    } catch (e) { if (current()) this.fail(e.message); }
  }

  /** Asks a website, through the tunnel, which address it sees. Then compares it with our own. */
  async check(run) {
    const current = () => run === this.run;
    clearTimeout(this.timer);
    let ip = null;
    for (const url of this.checks) {
      ip = await this.askIp(url, (host, port) => this.connect(host, port)).catch(() => null);
      if (ip || !current()) break;
    }
    if (!current()) return;
    if (!ip) this.set({ state: 'error', message: 'The VPN server does not answer. Skerry keeps trying. Pages will not load around the VPN.' });
    else if (this.status.state !== 'on' || this.status.ip !== ip) {
      const own = await Promise.any(this.checks.map((url) => this.askIp(url))).catch(() => null);
      if (!current()) return;
      if (own === ip) return this.fail('Websites still see this computer’s own address through this VPN.');
      this.set({ state: 'on', ip, compared: !!own });
    }
    this.timer = setTimeout(() => this.check(run), ip ? this.every : Math.min(this.every, 10_000));
    this.timer.unref();
  }

  async askIp(url, connect) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 8000); });
    const ip = JSON.parse(await Promise.race([fetchText(url, connect, 8000), late]).finally(() => clearTimeout(timer)));
    const found = ip.IP || ip.ip;
    if (!net.isIP(found || '')) throw new Error('no address');
    return found;
  }

  /** The tunnel is broken. Browsing stays blocked while we try again. */
  fail(message) {
    this.halt();
    const run = this.run;
    this.log(`vpn: ${message}`);
    this.set({ state: 'error', message: `${message} Pages stay blocked so your address is not shown.` });
    this.timer = setTimeout(() => { if (run === this.run) this.start(true); }, Math.min(this.every, 15_000));
    this.timer.unref();
  }

  /** Opens a connection through the tunnel. The name is looked up inside the tunnel too. */
  connect(host, port) {
    const name = host.replace(/^\[|\]$/g, '');
    if (!this.port) return Promise.reject(new Error('vpn'));
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.port, '127.0.0.1');
      const timer = setTimeout(() => socket.destroy(new Error('timeout')), 15_000);
      const stop = (e) => { clearTimeout(timer); socket.destroy(); reject(e); };
      let got = Buffer.alloc(0);
      let greeted = false;
      const read = (d) => {
        got = Buffer.concat([got, d]);
        if (!greeted) {
          if (got.length < 2) return;
          if (got[1] !== 0) return stop(new Error('vpn'));
          greeted = true;
          got = got.subarray(2);
          const family = net.isIP(name);
          const to = family === 4 ? Buffer.from([1, ...name.split('.').map(Number)])
            : family === 6 ? Buffer.concat([Buffer.from([4]), ipv6Bytes(name)])
              : Buffer.concat([Buffer.from([3, Buffer.byteLength(name)]), Buffer.from(name)]);
          socket.write(Buffer.concat([Buffer.from([5, 1, 0]), to, Buffer.from([port >> 8, port & 255])]));
        }
        if (got.length < 5) return;
        if (got[1] !== 0) return stop(new Error('unreachable'));
        const size = 6 + (got[3] === 1 ? 4 : got[3] === 4 ? 16 : got[4] + 1);
        if (got.length < size) return;
        clearTimeout(timer);
        socket.off('data', read); socket.off('error', stop); socket.off('close', closed);
        if (got.length > size) return stop(new Error('unexpected')); // websites wait for us to speak first
        socket.setNoDelay(true);
        resolve(socket);
      };
      const closed = () => stop(new Error('closed'));
      socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])));
      socket.on('data', read);
      socket.on('error', stop);
      socket.on('close', closed);
    });
  }
}

function ipv6Bytes(ip) {
  const hex = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const [left, right] = hex.split('::').map((s) => (s ? s.split(':') : []));
  const all = right ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return Buffer.from(all.map((h) => h.padStart(4, '0')).join(''), 'hex');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function listening(port, wanted) {
  for (let i = 0; i < 100 && wanted(); i++) {
    const open = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); }).once('error', () => resolve(false));
    });
    if (open) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('The VPN program did not start.');
}

/** Options for a request over a connection that is already open. Node would otherwise put the wrong port in the Host header. */
export const over = (url, socket) => (socket ? { createConnection: () => socket, headers: { Host: url.host } } : { agent: false });

/**
 * A small download. With `connect` it uses that connection and never makes one of its own.
 * Do not add an `agent` next to createConnection: Node would then ignore our connection.
 */
export async function fetchText(address, connect, ms = 5000) {
  const url = new URL(address);
  const secure = url.protocol === 'https:';
  let socket = connect && await connect(url.hostname, Number(url.port) || (secure ? 443 : 80));
  if (socket && secure) socket = tls.connect({ socket, servername: url.hostname });
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).get(url, over(url, socket), (res) => {
      if (res.statusCode !== 200) { req.destroy(); return reject(new Error(`status ${res.statusCode}`)); }
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if ((text += d).length > 200_000) req.destroy(new Error('too large')); });
      res.on('end', () => { clearTimeout(timer); socket?.destroy(); resolve(text); });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), ms);
    req.on('error', (e) => { clearTimeout(timer); socket?.destroy(); reject(e); });
  });
}
