// Websites that cannot be opened: a ready-made list of adult sites, plus the owner's own.
// It counts for everybody who uses this engine, in private tabs too. Nothing is logged.
import { EventEmitter } from 'node:events';
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ENDINGS = ['xxx', 'porn', 'sex', 'adult'];
const MAX_OWN = 1000;
// Each search engine runs its own server that always filters. Connecting to it instead, under
// the same name, is the method they describe themselves for schools and families.
const SAFE = [
  [/^(www\.)?google\.([a-z]{2,3}|com?\.[a-z]{2})$/, 'forcesafesearch.google.com'],
  [/^(www\.|edgeservices\.)?bing\.com$/, 'strict.bing.com'],
  [/^(www\.|start\.)?duckduckgo\.com$/, 'safe.duckduckgo.com'],
];

/** Reads the downloaded list. Each line looks like "0.0.0.0 example.com". */
function readyMade() {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin');
  try {
    const name = readdirSync(bin).filter((n) => /^adult-\w+\.txt$/.test(n)).sort().pop();
    return new Set([...readFileSync(path.join(bin, name), 'utf8').matchAll(/^0\.0\.0\.0 (?:www\.)?(\S+)/gm)].map((m) => m[1]));
  } catch { return new Set(); }
}

/** Turns "https://www.Example.com/page" into "example.com". */
function siteOf(text) {
  try {
    const typed = String(text).trim();
    const { hostname } = new URL(/^https?:\/\//i.test(typed) ? typed : `http://${typed}`);
    const host = hostname.replace(/\.$/, '').replace(/^www\./, '');
    if (/^[\w-]+(\.[\w-]+)+$/.test(host)) return host;
  } catch { /* not an address */ }
  throw new Error('That does not look like a website. Type it like example.com.');
}

export class BlockList extends EventEmitter {
  constructor(dataDir, ready = readyMade()) {
    super();
    this.file = path.join(dataDir, 'blocklist.json');
    this.ready = ready;
    this.on_ = true;
    this.safeSearch = true;
    this.sites = [];
    this.allowed = [];
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      this.on_ = saved.on !== false;
      this.safeSearch = saved.safeSearch !== false;
      for (const key of ['sites', 'allowed']) if (Array.isArray(saved[key])) this[key] = saved[key].filter((s) => typeof s === 'string');
    } catch { /* nothing saved yet */ }
  }

  /** Whether a host name, or a site it belongs to, is blocked. The most exact rule wins. */
  has(hostname) {
    if (!this.on_) return false;
    let name = hostname.toLowerCase().replace(/\.$/, '');
    for (;;) {
      if (this.allowed.includes(name)) return false;
      if (this.sites.includes(name) || this.ready.has(name) || ENDINGS.includes(name)) return true;
      const dot = name.indexOf('.');
      if (dot < 0) return false;
      name = name.slice(dot + 1);
    }
  }

  /** The server to connect to for a host name: the filtering one for search engines. */
  route(hostname) {
    const name = hostname.toLowerCase().replace(/\.$/, '');
    return (this.safeSearch && SAFE.find(([pattern]) => pattern.test(name))?.[1]) || hostname;
  }

  describe() { return { t: 'blocklist', on: this.on_, safeSearch: this.safeSearch, sites: this.sites, allowed: this.allowed, ready: this.ready.size }; }

  /** Only the owner gets here. */
  change({ on, safeSearch, block, allow, remove }) {
    if (typeof safeSearch === 'boolean') this.safeSearch = safeSearch;
    if (typeof on === 'boolean') this.on_ = on;
    const site = block ?? allow ?? remove;
    if (site !== undefined) {
      const name = siteOf(site);
      this.sites = this.sites.filter((s) => s !== name);
      this.allowed = this.allowed.filter((s) => s !== name);
      if (this.sites.length + this.allowed.length >= MAX_OWN) throw new Error('Your own list is full. Remove a site first.');
      if (block !== undefined) this.sites.push(name);
      if (allow !== undefined) this.allowed.push(name);
    }
    writeFileSync(`${this.file}.new`, JSON.stringify({ on: this.on_, safeSearch: this.safeSearch, sites: this.sites, allowed: this.allowed }), { mode: 0o600 });
    renameSync(`${this.file}.new`, this.file);
    this.emit('change');
    return this.describe();
  }
}
