// Websites that cannot be opened: a ready-made list of adult sites. It is always on, for
// everybody who uses this engine, in private tabs too. Nothing is logged.
// An optional blocklist.json in the data folder can add sites or allow one:
//   { "sites": ["example.com"], "allowed": ["example.org"] }
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ENDINGS = ['xxx', 'porn', 'sex', 'adult'];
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

export class BlockList {
  constructor(dataDir, ready = readyMade()) {
    this.ready = ready;
    this.sites = [];
    this.allowed = [];
    try {
      const saved = JSON.parse(readFileSync(path.join(dataDir, 'blocklist.json'), 'utf8'));
      for (const key of ['sites', 'allowed']) if (Array.isArray(saved[key])) this[key] = saved[key].filter((s) => typeof s === 'string');
    } catch { /* no changes of your own */ }
  }

  /** Whether a host name, or a site it belongs to, is blocked. The most exact rule wins. */
  has(hostname) {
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
    return SAFE.find(([pattern]) => pattern.test(name))?.[1] || hostname;
  }
}
