// Keeps browsing away from the engine's own computer and private network.
//
// Typed addresses are checked by checkUrl. That alone is not enough, because a page can
// link or redirect anywhere and a domain name can point at a private address. So regular
// Chromium goes through the small proxy below, which looks up every name itself and only
// connects to public addresses. It listens on this computer only and logs nothing.
// It also refuses the websites in blocklist.js, and forces SafeSearch.
// When the VPN (vpn.js) is switched on, every connection goes through it or fails.

import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4], ['168.63.129.16', 32],
]) blocked.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(address, bits, 'ipv6');

export function isPrivateAddress(ip) {
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return isPrivateAddress(mapped[1]);
  if (/^::ffff:/i.test(ip)) return true;
  const family = net.isIP(ip);
  return !family || blocked.check(ip, `ipv${family}`);
}

function isPrivateHost(host) {
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return true;
  const ip = host.replace(/^\[|\]$/g, '');
  return net.isIP(ip) > 0 && isPrivateAddress(ip);
}

/** Only ordinary web addresses may be opened. Returns the clean URL or throws. */
export function checkUrl(input, allowPrivate = false) {
  let url;
  try { url = new URL(input); } catch { throw new Error('That address is not valid.'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https addresses can be opened.');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.endsWith('.onion')) throw new Error('Skerry does not open .onion addresses.');
  if (!allowPrivate && isPrivateHost(host)) throw new Error('Addresses inside the engine’s own network are blocked.');
  return url.href;
}

const REMEMBER = 60_000;           // how long a looked-up name is kept, in ms
const HEAD_START = 300;            // how long one address may take before the next is tried as well

/** Middle value of the latest measurements, in ms. No names or addresses are kept with them. */
function meter() {
  const times = [];
  return {
    add(ms) { times.push(ms); if (times.length > 50) times.shift(); },
    get value() { return times.length ? Math.round([...times].sort((a, b) => a - b)[times.length >> 1]) : null; },
  };
}

// Used only when this computer's own name lookup gives no answer, which happens in Docker.
// Cloudflare's family service: it does not return adult or harmful sites. A clear "no such
// site" from the normal lookup is respected and never asked again here.
const backup = new dns.Resolver({ timeout: 2000, tries: 2 });
backup.setServers(['1.1.1.3', '1.0.0.3']);
const backupLookup = async (name) => (await backup.resolve4(name)).map((address) => ({ address }));
const PATIENCE = 2000;             // how long the normal lookup may take before the backup is asked, in ms

/** Looks up names and connects to public addresses only. */
export function publicNetwork({ lookup = dns.lookup, second = backupLookup, dial = (address, port) => net.connect({ host: address, port }), isPrivate = isPrivateAddress } = {}) {
  const names = new Map();          // name -> { until, found }
  const speed = { lookup: meter(), connect: meter() };

  let silentUntil = 0;              // the normal lookup did not answer, so skip it for a while
  const missing = (e) => ['ENOTFOUND', 'ENODATA'].includes(e?.code);
  async function resolveName(name) {
    if (Date.now() > silentUntil) {
      let timer;
      const silent = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('no answer'), { code: 'EAI_AGAIN' })), PATIENCE); });
      const normal = lookup(name, { all: true, family: 4 }).catch((e) => { if (missing(e)) return lookup(name, { all: true, family: 6 }); throw e; });
      try { return await Promise.race([normal, silent]); } catch (e) { if (missing(e)) throw e; } finally { clearTimeout(timer); }
    }
    const list = await second(name);
    silentUntil = Date.now() + REMEMBER;
    return list;
  }

  // A page can open a hundred connections to a few names. Each is looked up once, also when
  // they all ask at the same moment. IPv4 comes first: asking for both kinds at once is slow
  // or fails on many home routers and in Docker, which often has no IPv6 at all.
  function find(name) {
    const known = names.get(name);
    if (known && known.until > Date.now()) return known.found;
    const began = performance.now();
    const found = resolveName(name)
      .then((list) => { speed.lookup.add(performance.now() - began); return list; });
    if (names.size > 2000) names.clear();
    names.set(name, { until: Date.now() + REMEMBER, found });
    found.catch(() => names.delete(name));
    return found;
  }

  async function publicAddresses(host) {
    const name = host.replace(/^\[|\]$/g, '').toLowerCase();
    const found = net.isIP(name) ? [{ address: name }] : await find(name);
    const good = found.filter((a) => !isPrivate(a.address));
    if (!good.length) throw new Error('private');
    return good.slice(0, 4).map((a) => a.address);
  }

  /** Connects to the exact address that was checked, so a second lookup cannot change it. The
   * next address gets its chance when one fails or is slow; the first to answer wins. */
  async function connect(host, port) {
    const waiting = await publicAddresses(host);
    const began = performance.now();
    return new Promise((resolve, reject) => {
      const trying = new Set();
      let timer, done = false;
      const next = () => {
        clearTimeout(timer);
        const address = waiting.shift();
        if (!address) return;
        const socket = dial(address, port);
        trying.add(socket);
        const limit = setTimeout(() => socket.destroy(new Error('timeout')), 10_000);
        socket.once('connect', () => {
          clearTimeout(limit);
          if (done) return socket.destroy();
          done = true;
          clearTimeout(timer);
          trying.delete(socket);
          for (const other of trying) other.destroy();
          socket.setNoDelay(true);
          speed.connect.add(performance.now() - began);
          resolve(socket);
        });
        socket.on('error', (e) => {
          clearTimeout(limit);
          trying.delete(socket);
          if (done) return;
          if (waiting.length) next(); else if (!trying.size) { done = true; reject(e); }
        });
        socket.once('close', () => clearTimeout(limit));
        if (waiting.length) timer = setTimeout(next, HEAD_START);
      };
      next();
    });
  }
  return { connect, measured: (ms) => speed.connect.add(ms), speed: () => ({ lookup: speed.lookup.value, connect: speed.connect.value }) };
}

export async function startGuard(vpn = null, blockList = null) {
  const open = new Set();
  const network = publicNetwork();
  let tested = { until: 0, result: null };
  const connect = async (name, port) => {
    if (blockList?.has(name)) throw new Error('blocked');
    const host = blockList?.route(name) ?? name;
    if (!vpn?.enabled) return network.connect(host, port);
    if (isPrivateHost(host.toLowerCase().replace(/\.$/, ''))) throw new Error('private');
    const began = performance.now();
    const socket = await vpn.connect(host, port);
    network.measured(performance.now() - began);
    return socket;
  };
  const drop = () => { for (const s of open) s.destroy(); };
  vpn?.on('switch', drop);
  /** Refuses a connection that was started just before the VPN was switched. */
  const connectNow = async (host, port) => {
    const before = vpn?.enabled;
    const socket = await connect(host, port);
    if (vpn?.enabled !== before) { socket.destroy(); throw new Error('switched'); }
    return socket;
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url);
      if (url.protocol !== 'http:') throw new Error('protocol');
      const socket = await connectNow(url.hostname, Number(url.port) || 80);
      open.add(socket);
      socket.once('close', () => open.delete(socket));
      const headers = { ...req.headers, connection: 'close' };
      delete headers['proxy-connection'];
      const upstream = http.request({ createConnection: () => socket, method: req.method, path: url.pathname + url.search, headers }, (r) => {
        res.writeHead(r.statusCode, r.statusMessage, r.rawHeaders);
        r.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch (e) {
      if (!res.headersSent) res.writeHead(e.message === 'blocked' ? 403 : 502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(e.message === 'blocked' ? 'This website is on the block list.' : vpn?.enabled && vpn.status.state !== 'on' ? 'The VPN is not connected, so Skerry blocked this page to keep your address hidden.' : 'Skerry could not reach this address, or it is inside the engine’s own network.');
    }
  });
  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy());
    open.add(client);
    client.once('close', () => open.delete(client));
    try {
      const { hostname, port } = new URL(`http://${req.url}`);
      const upstream = await connectNow(hostname, Number(port) || (/:80$/.test(req.url) ? 80 : 443));
      open.add(upstream);
      upstream.once('close', () => { open.delete(upstream); client.destroy(); });
      upstream.on('error', () => client.destroy());
      client.once('close', () => upstream.destroy());
      if (client.destroyed) return upstream.destroy();
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    } catch { client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); }
  });
  server.on('clientError', (e, socket) => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    address: `127.0.0.1:${server.address().port}`,
    connect: connectNow,
    /** What keeps websites from opening: '', 'vpn', 'names' or 'connect'. Tried at most twice a minute. */
    async problem() {
      if (vpn?.enabled && vpn.status.state !== 'on') return 'vpn';
      if (tested.until < Date.now()) {
        tested = { until: Date.now() + 30_000, result: connectNow('example.com', 443).then((s) => { s.destroy(); return ''; },
          (e) => (/^(EAI_|ENOTFOUND|ENODATA|ESERVFAIL|ETIMEOUT|EREFUSED|ECONNREFUSED)/.test(e?.code) && e.syscall !== 'connect' ? 'names' : 'connect')) };
      }
      return tested.result;
    },
    speed: () => ({ ...network.speed(), ...(vpn?.enabled ? { lookup: null, vpn: true } : {}) }),   // the VPN looks names up itself
    stop() { server.close(); server.closeAllConnections(); for (const s of open) s.destroy(); },
  };
}
