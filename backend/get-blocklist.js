// Downloads the list of adult websites used by blocklist.js into backend/bin.
// Its fingerprint is checked first, so a changed file is never used.
// The list is made by github.com/StevenBlack/hosts (MIT). To update it, change both values.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '93493ee0162650a992e8d416ef940d5a3989ab1c';
const EXPECTED = '837229aecef3baa4f3f9ab3e30643bdda31440f887afe12187c4ebc342c60331';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin');
const target = path.join(bin, `adult-${VERSION.slice(0, 12)}.txt`);
if (!existsSync(target)) {
  const r = await fetch(`https://raw.githubusercontent.com/StevenBlack/hosts/${VERSION}/alternates/porn-only/hosts`, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`The block list could not be downloaded (${r.status}).`);
  const data = Buffer.from(await r.arrayBuffer());
  if (createHash('sha256').update(data).digest('hex') !== EXPECTED) throw new Error('The downloaded block list is not the expected file, so it was not used.');
  mkdirSync(bin, { recursive: true });
  writeFileSync(`${target}.new`, data);
  renameSync(`${target}.new`, target);
}
