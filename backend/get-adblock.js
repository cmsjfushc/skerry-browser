// Downloads uBlock Origin Lite, Skerry's ad blocker, into backend/bin/adblock.
// Git checks every file against this exact version, so a changed file is never used.
// To update the filter lists, put a newer commit of the repository here.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = 'https://github.com/uBlockOrigin/uBOL-home';
const VERSION = '88bf6d625b67e4a0824b29ab8e22c647c95cd984';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin');
const target = path.join(bin, `adblock-${VERSION.slice(0, 12)}`);
if (!existsSync(target)) {
  mkdirSync(bin, { recursive: true });
  const work = mkdtempSync(path.join(bin, 'download-'));
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 180_000 });
  try {
    git('init', '-q');
    git('config', 'gc.auto', '0');
    git('sparse-checkout', 'set', 'chromium');
    git('fetch', '-q', '--depth', '1', '--filter=blob:none', REPOSITORY, VERSION);
    git('checkout', '-q', VERSION);
    renameSync(path.join(work, 'chromium'), target);
  } finally { rmSync(work, { recursive: true, force: true }); }
}
