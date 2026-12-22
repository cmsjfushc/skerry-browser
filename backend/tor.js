// Runs (or connects to) a Tor SOCKS proxy.
//
// This file only reports what Tor itself says. Whether traffic REALLY leaves through
// Tor is checked separately in engine.js, by loading check.torproject.org inside the
// Onion Mode browser. Onion Mode is never shown as connected until that check passes.

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export class Tor {
  /**
   * @param {object} o
   * @param {string} [o.socks]   host:port of a Tor proxy you already run. Empty = start our own.
   * @param {string} o.dataDir   where our own Tor keeps its state
   * @param {number} [o.port]    SOCKS port for our own Tor
   * @param {(line:string)=>void} [o.log]
   */
  constructor({ socks, dataDir, port = 9052, log = () => {} }) {
    this.external = socks || '';
    this.dataDir = path.join(dataDir, 'tor');
    this.port = port;
    this.log = log;
    this.child = null;
  }

  get address() {
    return this.external || `127.0.0.1:${this.port}`;
  }

  /** Resolves with the SOCKS address once Tor says it is ready. Rejects otherwise. */
  async start(onProgress, timeoutMs = 120_000) {
    if (this.external) {
      onProgress(50, 'Contacting your Tor proxy');
      await canConnect(this.external);
      return this.address;
    }
    if (this.child) return this.address;

    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    onProgress(0, 'Starting Tor');
    const child = spawn('tor', [
      '--SocksPort', `127.0.0.1:${this.port}`,
      '--DataDirectory', this.dataDir,
      '--ClientOnly', '1',
      '--SafeLogging', '1',
      '--Log', 'notice stdout',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Tor did not finish connecting in time. This host may block Tor.')),
          timeoutMs,
        );
        let buffer = '';
        let lastProblem = '';
        const read = (chunk) => {
          buffer += chunk;
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            if (/\[(warn|err)\]/.test(line)) {
              lastProblem = line.replace(/^.*\[(warn|err)\]\s*/, '');
              this.log(`tor: ${lastProblem}`);
            }
            const m = line.match(/Bootstrapped (\d+)%[^:]*:\s*(.*)$/);
            if (!m) continue;
            onProgress(Number(m[1]), m[2]);
            if (m[1] === '100') { clearTimeout(timer); resolve(); }
          }
        };
        child.stdout.on('data', read);
        child.stderr.on('data', read);
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(new Error(e.code === 'ENOENT' ? 'Tor is not installed on the engine server.' : e.message));
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          if (this.child === child) this.child = null;
          reject(new Error(`Tor stopped (exit code ${code}). ${lastProblem}`.trim()));
        });
      });
    } catch (e) {
      await this.stop();
      throw e;
    }
    return this.address;
  }

  /** Calls back if the Tor process we started dies unexpectedly. */
  onExit(fn) {
    const child = this.child;
    child?.once('exit', () => { if (!child.stoppedByUs) fn(); });
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.pid === undefined) return;
    child.stoppedByUs = true;
    await new Promise((resolve) => {
      const force = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.once('exit', () => { clearTimeout(force); resolve(); });
      child.kill('SIGTERM');
    });
  }
}

function canConnect(address) {
  const [host, port] = splitAddress(address);
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port, timeout: 5000 });
    s.once('connect', () => { s.destroy(); resolve(); });
    s.once('timeout', () => { s.destroy(); reject(new Error(`No answer from the Tor proxy at ${address}.`)); });
    s.once('error', () => reject(new Error(`Cannot reach the Tor proxy at ${address}.`)));
  });
}

function splitAddress(address) {
  const i = address.lastIndexOf(':');
  return [address.slice(0, i), Number(address.slice(i + 1))];
}
