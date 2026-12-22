// Downloads wireproxy, the program behind Skerry's VPN, into backend/bin.
// Its fingerprint is checked first, so a changed file is never used.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = 'v1.1.3';
const FILES = {
  x64: ['amd64', 'e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c'],
  arm64: ['arm64', '370e00bd2167960d1ecd1c3c1439715bbaa94a0a110a2040468670c9af6021b6'],
};
const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin');
if (!existsSync(path.join(bin, 'wireproxy'))) {
  const [name, expected] = FILES[process.arch] || [];
  if (!name || process.platform !== 'linux') throw new Error('The VPN is only available on Linux (x64 or arm64).');
  const r = await fetch(`https://github.com/windtf/wireproxy/releases/download/${VERSION}/wireproxy_linux_${name}.tar.gz`, { signal: AbortSignal.timeout(90_000) });
  if (!r.ok) throw new Error(`The VPN program could not be downloaded (${r.status}).`);
  const data = Buffer.from(await r.arrayBuffer());
  if (createHash('sha256').update(data).digest('hex') !== expected) throw new Error('The downloaded VPN program is not the expected file, so it was not used.');
  mkdirSync(bin, { recursive: true });
  const archive = path.join(bin, 'wireproxy.tar.gz');
  writeFileSync(archive, data);
  execFileSync('tar', ['xzf', archive, '-C', bin, 'wireproxy']);
  rmSync(archive);
}
