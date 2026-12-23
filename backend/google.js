// Sign in with Google, using Google's way for devices without a keyboard: Skerry shows a short
// code and the person types it in at google.com/device. It needs no fixed web address, and
// Skerry never sees a password. Only the account's number and email address are asked for.

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import { over } from './vpn.js';

const URLS = { code: 'https://oauth2.googleapis.com/device/code', token: 'https://oauth2.googleapis.com/token' };
const digest = (s) => createHash('sha256').update(String(s)).digest('hex');
const DAYS = 24 * 3600_000;
const KEEP = 180 * DAYS;           // how long a device stays signed in

async function post(address, form, connect) {
  const url = new URL(address);
  const secure = url.protocol === 'https:';
  const body = new URLSearchParams(form).toString();
  let socket = connect && await connect(url.hostname, Number(url.port) || (secure ? 443 : 80));
  if (socket && secure) socket = tls.connect({ socket, servername: url.hostname });
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(url, {
      ...over(url, socket), method: 'POST',
      headers: { ...over(url, socket).headers, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if ((text += d).length > 100_000) req.destroy(new Error('too large')); });
      res.on('end', () => { clearTimeout(timer); socket?.destroy(); try { resolve(JSON.parse(text)); } catch (e) { reject(e); } });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), 15_000);
    req.on('error', (e) => { clearTimeout(timer); socket?.destroy(); reject(e); });
    req.end(body);
  });
}

/** The token comes straight from Google over https, so only its contents need checking. */
export function readIdentity(token, clientId) {
  let data;
  try { data = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString()); } catch { data = null; }
  const good = data && data.aud === clientId && /^(https:\/\/)?accounts\.google\.com$/.test(data.iss) && data.exp * 1000 > Date.now()
    && typeof data.sub === 'string' && data.sub;
  if (!good) throw new Error('Google gave an answer Skerry cannot use. Try again.');
  return { sub: data.sub, email: typeof data.email === 'string' ? data.email.slice(0, 200) : '' };
}

export class Accounts {
  /** @param {string} ownerToken  when this changes, the owner is signed out everywhere */
  constructor(dataDir, ownerToken, { connect, urls = URLS, second = 1000 } = {}) {
    Object.assign(this, { file: path.join(dataDir, 'accounts.json'), connect, urls, second, busy: 0, recent: [] });
    this.data = { client: null, required: false, owner: '', links: {}, devices: [] };
    try { Object.assign(this.data, JSON.parse(readFileSync(this.file, 'utf8'))); } catch { /* not set up */ }
    if (this.data.devices.length && this.data.owner !== digest(ownerToken)) this.ownerChanged(ownerToken);
    this.data.owner = digest(ownerToken);
  }

  save(change) {
    const data = { ...this.data, ...change };
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.new`, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(`${this.file}.new`, this.file);
    this.data = data;
  }

  /** True once the owner has signed in, which proves that the setup works. */
  get ready() { return !!this.data.client && !!this.data.links.owner; }
  get required() { return this.ready && this.data.required; }
  has(person) { return !!this.data.client && !!this.data.links[person]; }
  email(person) { return this.data.links[person]?.email || ''; }
  describe() { return { t: 'google', setUp: !!this.data.client, ready: this.ready, required: this.required, email: this.email('owner') }; }

  setUp({ id, secret }) {
    id = String(id || '').trim();
    secret = String(secret || '').trim();
    if (!/^[\w.-]{10,200}\.apps\.googleusercontent\.com$/.test(id)) throw new Error('That is not a client ID. It ends in .apps.googleusercontent.com');
    if (!/^[\w-]{10,200}$/.test(secret)) throw new Error('That is not a client secret. It usually starts with GOCSPX-');
    this.save({ client: { id, secret }, required: false });
  }
  require(on) {
    if (on && !this.ready) throw new Error('Sign in with your own Google account first.');
    this.save({ required: !!on });
  }
  forget() { this.save({ client: null, required: false, links: {}, devices: [] }); }

  // ---------- who is who ----------

  /** The person a signed-in device belongs to, or null. */
  find(token) {
    if (typeof token !== 'string' || !this.data.client) return null;
    const hash = digest(token);
    const device = this.data.devices.find((d) => d.hash === hash);
    return device && device.added > Date.now() - KEEP ? device.person : null;
  }
  personOf(identity) { return Object.keys(this.data.links).find((p) => this.data.links[p].sub === identity.sub) || null; }
  link(person, identity) {
    const mine = this.data.links[person];
    if (mine && mine.sub !== identity.sub) throw new Error('This link already belongs to a different Google account. Use the one you signed in with first.');
    const other = this.personOf(identity);
    if (other && other !== person) throw new Error('That Google account already belongs to someone else here. Use another one.');
    this.save({ links: { ...this.data.links, [person]: identity } });
  }
  addDevice(person) {
    const token = randomBytes(32).toString('base64url');
    const fresh = this.data.devices.filter((d) => d.added > Date.now() - KEEP);
    const theirs = fresh.filter((d) => d.person === person).slice(-19);
    this.save({ devices: [...fresh.filter((d) => d.person !== person), ...theirs, { hash: digest(token), person, added: Date.now() }] });
    return token;
  }
  remove(person) {
    const { [person]: gone, ...links } = this.data.links;
    if (gone || this.data.devices.some((d) => d.person === person)) this.save({ links, devices: this.data.devices.filter((d) => d.person !== person) });
  }
  ownerChanged(token) { this.save({ owner: digest(token), devices: this.data.devices.filter((d) => d.person !== 'owner') }); }

  // ---------- asking Google ----------

  /**
   * @param {(m:object)=>void} show    gets the code to show
   * @param {()=>boolean} wanted       false once the person has gone away
   */
  async signIn(show, wanted) {
    const client = this.data.client;
    if (!client) throw new Error('Google sign-in is not set up.');
    this.recent = this.recent.filter((t) => t > Date.now() - 10 * 60_000);
    if (this.busy >= 6 || this.recent.length >= 40) throw new Error('Too many people are signing in. Try again in a few minutes.');
    this.recent.push(Date.now());
    this.busy++;
    try {
      const ask = (url, form) => post(url, form, this.connect).catch(() => { throw new Error('Skerry could not reach Google. Try again.'); });
      const start = await ask(this.urls.code, { client_id: client.id, scope: 'openid email' });
      if (!start.device_code) {
        throw new Error(start.error === 'invalid_client' || start.error === 'unauthorized_client'
          ? 'Google does not accept the client ID. It must be of the type “TVs and Limited Input devices”.' : `Google refused to start the sign-in (${String(start.error || start.error_code || 'no reason given').slice(0, 60)}). Check the setup in Settings.`);
      }
      show({ t: 'googleCode', code: start.user_code, url: start.verification_url });
      let pause = Math.max(1, Number(start.interval) || 5);
      const end = Date.now() + Math.min(1800, Number(start.expires_in) || 900) * this.second;
      while (Date.now() < end) {
        await new Promise((r) => setTimeout(r, pause * this.second));
        if (!wanted()) return null;
        const answer = await ask(this.urls.token, {
          client_id: client.id, client_secret: client.secret, device_code: start.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }).catch(() => ({ error: 'authorization_pending' }));      // a hiccup in the connection
        if (answer.id_token) return readIdentity(answer.id_token, client.id);
        if (answer.error === 'slow_down') pause += 5;
        else if (answer.error === 'access_denied') throw new Error('The sign-in was cancelled at Google.');
        else if (answer.error === 'expired_token') break;
        else if (answer.error === 'invalid_client') throw new Error('Google does not accept the client secret. Copy it again in Settings.');
        else if (answer.error !== 'authorization_pending') throw new Error('Google refused the sign-in. Try again.');
      }
      throw new Error('The code has expired. Try again.');
    } finally { this.busy--; }
  }
}
