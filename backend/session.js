// One person's browser: their tabs, their Chromium, their Onion Mode, their sound.
// Nothing here is shared between people.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Away } from './away.js';
import { Engine } from './engine.js';
import { checkUrl } from './guard.js';
import { Tor } from './tor.js';
import { fetchText } from './vpn.js';

/**
 * @param {object} o
 * @param {string} o.dataDir    this person's own folder
 * @param {number} o.torPort    this person's own Tor port
 * @param {object} o.config
 * @param {object} o.hooks      only used by the automated tests
 * @param {string} o.guard      address of the proxy in guard.js, or empty
 * @param {Function} [o.connect]  how to reach websites, so that suggestions use the VPN too
 * @param {object} [o.vpn]
 * @param {(data:object)=>string} o.newTicket
 * @param {(m:string)=>void} o.log
 */
export function createSession({ dataDir, torPort, config, hooks, guard, connect, vpn, newTicket, log }) {
  mkdirSync(dataDir, { recursive: true });
  let client = null;               // the one connected frontend
  let idleTimer = null;
  let desktopJob = null;
  let resting = null;
  const engines = { regular: null, onion: null };
  const starting = { regular: null };
  let onion = { state: 'off' };
  const away = new Away(dataDir, hooks.awayMinute);
  let awayTimer = null;
  let clearedWhileAway = false;
  const tor = new Tor({ socks: config.torSocks, dataDir, port: torPort, log });

  const send = (message) => { if (client?.readyState === 1) client.send(JSON.stringify(message)); };
  const engineFor = (id) => Object.values(engines).find((e) => e?.tabs.has(id));
  const tabMode = (mode) => (mode === 'private' || mode === 'onion' ? mode : 'regular');

  function setOnion(next) { onion = next; send({ t: 'onion', ...onion }); }

  function connectEngine(engine, name) {
    engine.on('log', log);
    engine.on('tab', (tab) => send({ t: 'tab', tab }));
    engine.on('opened', (tab) => send({ t: 'opened', tab }));
    engine.on('lock', (m) => send({ t: 'lock', ...m }));
    engine.on('closed', ({ id }) => send({ t: 'closed', id }));
    engine.on('download', (file) => send({ t: 'download', file }));
    engine.on('question', (q) => {
      if (client?.readyState === 1) send({ t: 'question', q });
      else engine.answer(q.question, null);
    });
    engine.on('frame', (jpeg, epoch) => {
      if (client?.readyState === 1) client.send(Buffer.concat([Buffer.from([1, epoch & 255]), jpeg]));
    });
    engine.on('audio', (pcm) => {
      // Drop sound rather than let it queue up on a slow connection.
      if (client?.readyState === 1 && client.bufferedAmount < 2_000_000) {
        client.send(Buffer.concat([Buffer.from([2, name === 'onion' ? 1 : 0]), pcm]));
      }
    });
    engine.on('crashed', () => {
      engines[name] = null;
      send({ t: 'reset', mode: name });
      if (name === 'onion') { tor.stop(); setOnion({ state: 'error', message: 'The Onion Mode browser stopped.' }); }
    });
  }

  /** Everyone gets their own invisible screen and sound card, so nothing can cross over. */
  function desktop() {
    desktopJob ??= startDesktop(log).catch((e) => { desktopJob = null; throw e; });
    return desktopJob;
  }
  const engineOptions = async (kind) => {
    const { display, audio, env } = await desktop();
    return { kind, dataDir, display, audio, env, noSandbox: config.noSandbox, extraArgs: config.extraArgs, guard };
  };

  function regularEngine() {
    if (engines.regular) return engines.regular;
    starting.regular ??= (async () => {
      const engine = new Engine(await engineOptions('regular'));
      if (view) Object.assign(engine.view, view);
      connectEngine(engine, 'regular');
      try {
        await engine.start();
        engines.regular = engine;
        return engine;
      } catch (e) {
        await engine.stop();
        log(`Chromium failed to start: ${e.message}`);
        throw new Error(/sandbox/i.test(e.message)
          ? 'Chromium’s sandbox is not available on this host. See “Sandbox” in the README.'
          : 'Chromium could not start. Check the engine server’s log.');
      } finally { starting.regular = null; }
    })();
    return starting.regular;
  }

  // ---------- Onion Mode ----------

  let onionJob = Promise.resolve();
  const queueOnion = (fn) => (onionJob = onionJob.then(fn, fn));

  async function onionOn() {
    if (engines.onion) return;
    let engine;
    try {
      setOnion({ state: 'starting', progress: 0, detail: 'Starting Tor' });
      const socks = await tor.start((progress, detail) => setOnion({ state: 'starting', progress, detail }));
      setOnion({ state: 'verifying' });
      engine = new Engine({ ...await engineOptions('onion'), socks, ...(hooks.torCheckUrl ? { torCheckUrl: hooks.torCheckUrl } : {}) });
      if (view) Object.assign(engine.view, view);
      connectEngine(engine, 'onion');
      await engine.start();            // throws unless the Tor check passes
      engines.onion = engine;
      tor.onExit(() => queueOnion(() => onionOff('Tor stopped, so Onion Mode was closed.')));
      setOnion({ state: 'connected', exitIp: engine.exitIp, since: Date.now() });
    } catch (e) {
      await engine?.stop();
      await tor.stop();
      setOnion({ state: 'error', message: e.message });
    }
  }

  async function onionOff(problem) {
    const engine = engines.onion;
    engines.onion = null;
    await engine?.stop();
    await tor.stop();
    if (engine) send({ t: 'reset', mode: 'onion' });
    setOnion(problem ? { state: 'error', message: problem } : { state: 'off' });
  }

  // ---------- messages from the frontend ----------

  let view = null;
  const num = (v, min, max, fallback = 0) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);
  const BUTTONS = { 0: 'left', 1: 'middle', 2: 'right' };

  const handlers = {
    async open({ id, mode, url }) {
      mode = tabMode(mode);
      if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id)) return;
      const clean = checkUrl(url, mode, config.allowPrivateNetwork);
      if (mode === 'onion' && !engines.onion) throw new Error('Onion Mode is not connected, so nothing was opened.');
      const engine = mode === 'onion' ? engines.onion : await regularEngine();
      await engine.open(id, mode, clean);
      if (shown.id === id) await engine.activate(id, shown.epoch);
    },
    close: ({ id }) => engineFor(id)?.close(id),
    async show({ id, epoch }) {
      shown = { id, epoch: num(epoch, 0, 1e9) };
      const target = engineFor(id);
      for (const e of Object.values(engines)) if (e && e !== target) await e.pausePicture();
      if (target) await target.activate(id, shown.epoch);
    },
    async view(m) {
      view = {
        width: Math.round(num(m.width, 200, 3840, 1280)), height: Math.round(num(m.height, 150, 2160, 720)),
        dpr: num(m.dpr, 1, 2, 1), zoom: num(m.zoom, 0.5, 3, 1),
        quality: ['low', 'medium', 'high'].includes(m.quality) ? m.quality : 'medium',
      };
      for (const e of Object.values(engines)) await e?.setView(view);
    },
    back: ({ id }) => engineFor(id)?.go(id, -1),
    forward: ({ id }) => engineFor(id)?.go(id, 1),
    reload: ({ id }) => engineFor(id)?.input(id, 'Page.reload', {}),
    stop: ({ id }) => engineFor(id)?.input(id, 'Page.stopLoading', {}),
    shown: () => { for (const e of Object.values(engines)) e?.frameShown(); },

    unlock: ({ id }) => engineFor(id)?.unlock(id),

    mouse({ id, kind, x, y, dx, dy, button, buttons, clicks, mods }) {
      const type = { down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved' }[kind];
      const engine = engineFor(id);
      if (!type || !engine) return;
      ({ x, y } = engine.mouseAt(id, num(x, 0, 8000), num(y, 0, 8000), num(dx, -5000, 5000), num(dy, -5000, 5000)));
      engine.input(id, 'Input.dispatchMouseEvent', {
        type, x, y, modifiers: num(mods, 0, 15), buttons: num(buttons, 0, 7),
        button: kind === 'move' ? 'none' : BUTTONS[button] || 'left',
        clickCount: kind === 'move' ? 0 : num(clicks, 1, 3, 1),
      });
      if (kind === 'move') engine.cursorAt(id, x, y).then((c) => c && send({ t: 'cursor', id, cursor: c }));
    },
    wheel({ id, x, y, dx, dy, mods }) {
      const engine = engineFor(id);
      if (!engine) return;
      ({ x, y } = engine.mouseAt(id, num(x, 0, 8000), num(y, 0, 8000), 0, 0));
      engine.input(id, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel', x, y,
        deltaX: num(dx, -5000, 5000), deltaY: num(dy, -5000, 5000), modifiers: num(mods, 0, 15),
      });
    },
    key({ id, down, key, code, vk, mods, repeat }) {
      if (typeof key !== 'string' || key.length > 32) return;
      mods = num(mods, 0, 15);
      const text = key === 'Enter' ? '\r' : [...key].length === 1 && !(mods & 6) ? key : '';
      engineFor(id)?.input(id, 'Input.dispatchKeyEvent', {
        type: !down ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
        key, code: String(code || ''), windowsVirtualKeyCode: num(vk, 0, 255), modifiers: mods, autoRepeat: !!repeat,
        ...(down && text ? { text, unmodifiedText: text } : {}),
      });
    },
    text: ({ id, text }) => { engineFor(id)?.input(id, 'Input.insertText', { text: String(text).slice(0, 1_000_000) }); },

    answer({ question, value }) {
      // File paths may only come from our own upload endpoint. A message can only cancel.
      for (const e of Object.values(engines)) e?.answer(question, e.isFileQuestion(question) ? null : value ?? null);
    },
    async selection({ id, ask }) { send({ t: 'selection', ask, text: await engineFor(id)?.selection(id) || '' }); },
    async inspect({ id, ask, x, y }) { send({ t: 'inspected', ask, info: await engineFor(id)?.inspect(id, num(x, 0, 8000), num(y, 0, 8000)) || null }); },
    async find({ id, text, backwards }) { send({ t: 'found', found: await engineFor(id)?.find(id, String(text).slice(0, 200), !!backwards) || false }); },
    async suggest({ ask, engine, text }) { send({ t: 'suggestions', ask, list: await suggest(engine, String(text).slice(0, 200), connect) }); },

    onion: ({ on: wanted }) => { queueOnion(() => (wanted ? onionOn() : onionOff())); },
    newIdentity: () => { queueOnion(async () => { await onionOff(); await onionOn(); }); },

    autoClear({ minutes }) { away.choose(minutes); watchAway(); },
    here: () => present(),
    async wipe() {
      const engine = engines.regular || new Engine(await engineOptions('regular'));
      engines.regular = null;
      await engine.stop();
      engine.eraseFiles();
      send({ t: 'reset', mode: 'regular' });
      send({ t: 'wiped' });
    },
    ticket({ file }) {
      for (const e of Object.values(engines)) {
        const found = e?.filePath(String(file));
        if (!found) continue;
        send({ t: 'ticket', file, path: `/download/${newTicket({ download: found })}` });
        return;
      }
      throw new Error('That download is no longer on the engine.');
    },
    uploadTicket({ question }) {
      const engine = Object.values(engines).find((e) => e?.questions?.has(question));
      if (engine) send({ t: 'uploadTicket', question, path: `/upload/${newTicket({ upload: engine, question })}` });
    },
  };
  let shown = { id: null, epoch: 0 };

  /** Called when they connect, and by Skerry every few seconds while it is on their screen. */
  function present() {
    clearedWhileAway = false;
    try { away.here(); } catch (e) { log(`Could not save the auto-clear time: ${e.message}`); }
    watchAway();
  }

  /** One at a time, so files are never deleted under a Chromium that is still closing. */
  function queueRest(then) {
    resting = Promise.resolve(resting).catch(() => {}).then(rest).then(then);
    resting.catch((e) => log(`Could not close or clear a browser: ${e.message}`));
    return resting;
  }

  /** Deletes logins, cookies, cache and downloads once this person has been away long enough. */
  function watchAway() {
    clearTimeout(awayTimer);
    const left = away.left();
    if (left === null) return;
    awayTimer = setTimeout(() => {
      if (away.left() !== 0) return;
      if (client) clearInBackground().catch((e) => log(`Could not clear a browser: ${e.message}`)); else queueRest(eraseAway);
    }, left);
    awayTimer.unref();
  }
  /** Skerry is still connected but nobody is looking at it. */
  async function clearInBackground() {
    if (engines.onion) await queueOnion(() => onionOff());
    await handlers.wipe();
    away.cleared();
    clearedWhileAway = true;
    send({ t: 'cleared' });
  }
  function eraseAway() {
    if (away.left() !== 0) return;
    new Engine({ kind: 'regular', dataDir }).eraseFiles();
    away.cleared();
    clearedWhileAway = true;
  }
  watchAway();

  async function rest() {
    const engine = engines.regular || await starting.regular?.catch(() => null);
    engines.regular = null;
    await engine?.stop();
    await queueOnion(() => (engines.onion ? onionOff() : null));
    const job = desktopJob;
    desktopJob = null;
    (await job?.catch(() => null))?.stop();
  }

  return {
    send,
    get running() { return !!desktopJob; },
    get connected() { return !!client; },
    get browsing() { return !!(engines.regular || engines.onion); },
    desktop,

    async attach(ws, extra) {
      clearTimeout(idleTimer);
      if (!client && away.left() === 0) queueRest(eraseAway);
      if (client && client !== ws) client.close(4000, 'Opened somewhere else');
      client = ws;
      await resting;
      if (client !== ws) return;
      const cleared = clearedWhileAway;
      present();
      await desktop();
      if (client !== ws) return;
      const tabs = Object.values(engines).flatMap((e) => (e ? [...e.tabs.values()].map((t) => e.describe(t)) : []));
      const files = Object.values(engines).flatMap((e) => (e ? [...e.files.values()] : []));
      send({ t: 'welcome', tabs, files, onion, vpn: vpn?.describe(), autoClear: away.minutes, cleared, ...extra });
    },

    detach(ws) {
      if (client !== ws) return;
      client = null;
      shown = { id: null, epoch: 0 };
      for (const e of Object.values(engines)) { e?.pausePicture(); e?.cancelQuestions(); }
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => this.rest(), config.idleMinutes * 60_000);
      idleTimer.unref();
    },

    async handle(ws, m) {
      if (ws !== client || !Object.hasOwn(handlers, m.t)) return;
      try { await handlers[m.t](m); } catch (e) { send({ t: 'error', id: m.id, message: e.message }); }
    },

    /** Closes everything to free memory. Cookies stay on disk for next time. */
    rest() { clearTimeout(idleTimer); return queueRest(); },

    async close(code) {
      clearTimeout(awayTimer);
      client?.close(code);
      client = null;
      await this.rest();
      await tor.stop();
    },
  };
}

async function suggest(engine, text, connect) {
  const q = encodeURIComponent(text);
  const url = {
    google: `https://suggestqueries.google.com/complete/search?client=firefox&q=${q}`,
    duckduckgo: `https://duckduckgo.com/ac/?type=list&q=${q}`,
    bing: `https://api.bing.com/osjson.aspx?query=${q}`,
  }[engine];
  if (!url || !text.trim()) return [];
  try {
    const data = JSON.parse(await fetchText(url, connect, 2500));
    return (Array.isArray(data?.[1]) ? data[1] : []).filter((s) => typeof s === 'string').slice(0, 6);
  } catch { return []; }
}

/** Starts the invisible screen and the virtual sound card that Chromium needs. */
async function startDesktop(log) {
  const runtime = mkdtempSync(path.join(os.tmpdir(), 'skerry-'));
  const children = [];

  const screen = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  children.push(screen);
  const display = await new Promise((resolve, reject) => {
    screen.once('error', () => reject(new Error('Xvfb is not installed. See the README.')));
    screen.once('exit', () => reject(new Error('Xvfb could not start.')));
    screen.stdio[3].once('data', (d) => resolve(`:${String(d).trim()}`));
  });

  const address = path.join(runtime, 'pulse.sock');
  const sound = spawn('pulseaudio', [
    '-n', '--daemonize=no', '--exit-idle-time=-1', '--disallow-exit', '--use-pid-file=no',
    `--load=module-native-protocol-unix socket=${address} auth-anonymous=1`,
    '--load=module-null-sink sink_name=skerry_unused',
  ], { stdio: 'ignore' });
  children.push(sound);
  let soundFailed = false;
  sound.once('error', () => { soundFailed = true; });
  sound.once('exit', () => { soundFailed = true; });
  for (let i = 0; i < 50 && !existsSync(address) && !soundFailed; i++) await new Promise((r) => setTimeout(r, 100));
  const audio = existsSync(address) && !soundFailed;
  if (!audio) log('PulseAudio is not available, so there will be no sound.');

  return {
    display, audio,
    env: { XDG_RUNTIME_DIR: runtime, PULSE_SERVER: audio ? `unix:${address}` : '' },
    stop() { children.forEach((c) => c.kill('SIGKILL')); rmSync(runtime, { recursive: true, force: true }); },
  };
}
