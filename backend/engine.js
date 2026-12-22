// One Engine = one real Chromium process with its own profile and its own sound output.
// Everyone who uses Skerry has their own, so they never share cookies, cache or audio.

import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { pageScript } from './page-script.js';

const execute = promisify(execFile);
// Never wait forever for a helper program.
const run = (command, args, env) => execute(command, args, { timeout: 4000, killSignal: 'SIGKILL', env: { ...process.env, ...env } });
const newId = () => randomBytes(8).toString('hex');
const QUALITY = { low: 40, medium: 65, local: 80, high: 90 };   // local: medium, viewed on the engine's own computer

/** Finds an installed Chromium or Chrome. */
export function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome',
    '/opt/pw-browsers/chromium',
  ];
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) throw new Error('Chromium was not found. Install it or set CHROMIUM_PATH.');
  return found;
}

/** Where get-adblock.js put the ad blocker, or null when it is not installed. */
export function findAdBlocker() {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin');
  try {
    const name = readdirSync(bin).filter((n) => n.startsWith('adblock-')).find((n) => existsSync(path.join(bin, n, 'manifest.json')));
    return name ? path.join(bin, name) : null;
  } catch { return null; }
}

export class Engine extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.kind         names this Engine's folders and sound output
   * @param {string} o.dataDir
   * @param {string} o.display      X display that Chromium draws on, for example ":99"
   * @param {boolean} o.audio       whether PulseAudio is available
   * @param {object} o.env          where this person's sound server is
   * @param {string} [o.guard]      proxy that blocks private addresses (see guard.js)
   * @param {boolean} o.noSandbox
   * @param {Function} [o.isBlocked] tells whether a host name is on the block list
   * @param {boolean} [o.adBlock]   whether to block ads
   * @param {string[]} [o.extraArgs] extra Chromium flags
   */
  constructor(o) {
    super();
    Object.assign(this, { extraArgs: [] }, o);
    this.profile = path.join(this.dataDir, `${this.kind}-profile`);
    this.downloads = path.join(this.dataDir, `${this.kind}-downloads`);
    this.sink = `skerry_${this.kind}`;
    this.tabs = new Map();
    this.view = { width: 1280, height: 720, dpr: 1, zoom: 1, quality: 'medium' };
    this.activeId = null;
    this.epoch = 0;
    this.creating = Promise.resolve();
    this.ownTargets = new WeakSet();
  }

  // ---------- starting and stopping ----------

  async start() {
    mkdirSync(this.profile, { recursive: true });
    mkdirSync(this.downloads, { recursive: true });
    if (this.audio) await this.createSink();
    this.protectProfile();

    const args = [
      '--no-first-run', '--no-default-browser-check',
      '--window-position=0,0', '--window-size=1920,1080',
      '--deny-permission-prompts',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--disable-features=Translate,MediaRouter,GlobalMediaControls',
      '--password-store=basic',
    ];
    if (this.noSandbox) args.push('--no-sandbox', '--test-type');
    // 3D pages and games are drawn by the processor, so no graphics card is needed. Everything
    // else must not go through that: it makes video about four times less smooth.
    args.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-gpu-compositing');
    if (this.guard) {
      args.push(`--proxy-server=http://${this.guard}`, '--proxy-bypass-list=<-loopback>', '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    }
    args.push(...this.extraArgs);

    this.browser = await puppeteer.launch({
      executablePath: findChromium(),
      headless: false,
      pipe: true,                       // no debugging port for web pages to find
      enableExtensions: true,           // for the ad blocker
      userDataDir: this.profile,
      defaultViewport: null,
      args,
      ignoreDefaultArgs: ['--mute-audio', '--enable-automation'],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...this.env,
        DISPLAY: this.display,
        PULSE_SINK: this.sink,
        LANG: 'en_US.UTF-8',
      },
    });
    this.browser.once('disconnected', () => {
      clearInterval(this.titleTimer);
      if (this.stopping) return;
      this.stopAudio();
      this.emit('crashed');
    });

    this.keeper = (await this.browser.pages())[0]; // keeps Chromium open with zero tabs
    this.root = await this.browser.target().createCDPSession();
    await this.setupDownloads();
    this.ownTargets.add(this.keeper.target());
    this.browser.on('targetcreated', (target) => this.adoptPopup(target));
    await this.setAdBlock(this.adBlock).catch((e) => this.emit('log', `The ad blocker did not start: ${e.message}`));
    // Pages can change their title at any time and Chromium has no dependable event for it.
    this.titleTimer = setInterval(() => {
      for (const tab of this.tabs.values()) if (!tab.loading) this.readTitle(tab);
    }, 1000);

    this.startAudio();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.titleTimer);
    this.stopAudio();
    if (this.browser?.connected) {
      await Promise.race([
        this.browser.close().catch(() => {}),
        new Promise((r) => setTimeout(r, 5000)),
      ]);
      this.browser.process()?.kill('SIGKILL');
    }
    this.tabs.clear();
    if (this.sinkModule) await run('pactl', ['unload-module', this.sinkModule], this.env).catch(() => {});
  }

  /** Turns the ad blocker on or off, in private tabs too. Pages notice when they are next loaded. */
  setAdBlock(on) {
    this.adBlock = on;
    this.adBlockJob = (this.adBlockJob || Promise.resolve()).catch(() => {}).then(async () => {
      if (!this.browser?.connected || !!this.adBlockId === this.adBlock) return;
      if (this.adBlock) {
        const folder = findAdBlocker();
        if (folder) this.adBlockId = (await this.root.send('Extensions.loadUnpacked', { path: folder, enableInIncognito: true })).id;
      } else {
        await this.root.send('Extensions.uninstall', { id: this.adBlockId });
        this.adBlockId = null;
      }
    });
    return this.adBlockJob;
  }

  /**
   * Stops advertisers from using cookies to follow people from one website to another, and
   * keeps no list of visited sites on this computer. Skerry's own history is in the frontend.
   */
  protectProfile() {
    // Chromium marks its profile as in use with the name of the computer. In Docker that name
    // changes with every update, and after a sudden stop the mark stays behind. Chromium would
    // then refuse to start. Only this program uses the profile, so an old mark means nothing.
    for (const mark of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) rmSync(path.join(this.profile, mark), { force: true });
    for (const name of ['History', 'Favicons', 'Top Sites', 'Visited Links', 'Sessions']) {
      for (const end of ['', '-journal']) rmSync(path.join(this.profile, 'Default', name + end), { recursive: true, force: true });
    }
    const file = path.join(this.profile, 'Default', 'Preferences');
    let prefs = {};
    try { prefs = JSON.parse(readFileSync(file, 'utf8')); } catch { /* a new profile */ }
    prefs.history = { ...prefs.history, saving_disabled: true };
    prefs.profile = { ...prefs.profile, cookie_controls_mode: 1, block_third_party_cookies: true };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(prefs));
  }

  /** Deletes cookies, cache, logins and downloads. Only call when stopped. */
  eraseFiles() {
    rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(this.downloads, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---------- tabs ----------

  describe(tab) {
    const { id, mode, url, title, loading, canBack, canForward, security, icon } = tab;
    let blocked = false;
    try { blocked = !!this.isBlocked?.(new URL(url).hostname); } catch { /* no address yet */ }
    return { id, mode, url, title, loading, canBack, canForward, security, icon, blocked };
  }

  changed(tab) {
    if (this.tabs.has(tab.id)) this.emit('tab', this.describe(tab));
  }

  async open(id, mode, url) {
    let tab = this.tabs.get(id);
    if (!tab) {
      const create = this.creating.then(() => this.newPage(mode));
      this.creating = create.catch(() => {});
      tab = await this.attach(await create, id, mode);
    }
    this.navigate(tab, url);
    return tab;
  }

  async newPage(mode) {
    let owner = this.browser;
    if (mode === 'private') {
      this.privateContext ??= await this.browser.createBrowserContext();
      await this.allowDownloads(this.privateContext.id);
      owner = this.privateContext;
    }
    const page = await owner.newPage();
    this.ownTargets.add(page.target());
    return page;
  }

  navigate(tab, url) {
    tab.url = url;
    tab.title = '';
    tab.icon = '';
    tab.loading = true;
    this.changed(tab);
    // Navigation problems are shown by Chromium's own error page.
    tab.cdp.send('Page.navigate', { url }).then((r) => {
      if (r.errorText && r.errorText !== 'net::ERR_ABORTED') { tab.url = url; tab.security = null; this.changed(tab); }
      if (r.isDownload || r.errorText === 'net::ERR_ABORTED') { tab.loading = false; this.changed(tab); }
    }).catch(() => {});
  }

  /** A page opened a new window or tab: turn it into a tab of our own. */
  async adoptPopup(target) {
    if (target.type() !== 'page') return;
    await this.creating;                       // is this one of our own new tabs?
    if (this.ownTargets.has(target)) return;
    this.ownTargets.add(target);
    // Modern links hide which page opened them, so fall back to the tab being viewed.
    const isPrivate = this.privateContext && target.browserContext() === this.privateContext;
    const mode = isPrivate ? 'private' : 'regular';
    const opener = [...this.tabs.values()].find((t) => t.page.target() === target.opener())
      || (this.tabs.get(this.activeId)?.mode === mode ? this.tabs.get(this.activeId) : null);
    try {
      const page = await target.page();
      if (!page || page.isClosed()) return;
      const tab = await this.attach(page, newId(), mode);
      tab.url = page.url();
      this.emit('opened', { ...this.describe(tab), opener: opener?.id || null });
      this.refresh(tab, true);
    } catch { /* it closed again before we could attach */ }
  }

  async attach(page, id, mode) {
    const cdp = await page.createCDPSession();
    const tab = {
      id, mode, page, cdp, url: 'about:blank', title: '', loading: false,
      canBack: false, canForward: false, security: null, icon: '', inflight: 0, held: [],
    };
    this.tabs.set(id, tab);

    await page.exposeFunction('__skerrySelect', (data) => this.ask(tab, 'select', data)).catch(() => {});
    await page.exposeFunction('__skerryLock', (on) => this.setLocked(tab, on === true)).catch(() => {});
    await page.evaluateOnNewDocument(pageScript);
    page.evaluate(pageScript).catch(() => {});

    page.on('framenavigated', (f) => { if (f === page.mainFrame()) this.setLocked(tab, false); });
    page.on('close', () => {
      if (!this.tabs.delete(id)) return;
      if (this.activeId === id) this.activeId = null;
      this.emit('closed', { id, mode });
      this.closePrivateContextIfEmpty();
    });
    page.on('error', () => { tab.loading = false; tab.title = 'Page crashed'; this.changed(tab); });
    page.on('dialog', async (dialog) => {
      if (dialog.type() === 'beforeunload') return dialog.accept().catch(() => {});
      const reply = await this.ask(tab, 'dialog', {
        kind: dialog.type(), message: dialog.message().slice(0, 2000), value: dialog.defaultValue(),
      });
      if (reply?.accept) await dialog.accept(String(reply.text ?? '')).catch(() => {});
      else await dialog.dismiss().catch(() => {});
    });
    page.on('response', (r) => {
      if (!r.request().isNavigationRequest() || r.frame() !== page.mainFrame()) return;
      const d = r.securityDetails();
      tab.security = d
        ? { secure: true, protocol: d.protocol(), issuer: d.issuer(), subject: d.subjectName(), validTo: d.validTo() }
        : { secure: false };
    });

    cdp.on('Page.frameStartedLoading', (e) => {
      if (e.frameId === page.mainFrame()._id) { tab.loading = true; this.changed(tab); }
    });
    cdp.on('Page.frameStoppedLoading', (e) => {
      if (e.frameId === page.mainFrame()._id) { tab.loading = false; this.refresh(tab, true); }
    });
    cdp.on('Page.frameNavigated', (e) => { if (!e.frame.parentId) this.refresh(tab); });
    cdp.on('Page.navigatedWithinDocument', () => this.refresh(tab));
    cdp.on('Page.domContentEventFired', () => this.refresh(tab));
    cdp.on('Page.fileChooserOpened', (e) => this.chooseFiles(tab, e));
    cdp.on('Page.screencastFrame', (f) => this.frame(tab, f));
    await cdp.send('Page.enable');
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
    return tab;
  }

  async readTitle(tab) {
    const h = await tab.cdp.send('Page.getNavigationHistory').catch(() => null);
    const title = h?.entries[h.currentIndex]?.title;
    if (tab.loading || title === undefined || title === tab.title) return;
    tab.title = title;
    this.changed(tab);
  }

  /** Re-reads title, address and history position from Chromium. */
  async refresh(tab, withIcon = false) {
    try {
      const h = await tab.cdp.send('Page.getNavigationHistory');
      const entry = h.entries[h.currentIndex];
      if (entry && !entry.url.startsWith('chrome-error:')) tab.url = entry.url;
      // Entry 0 is the blank page every tab starts on. Never go "back" to it.
      const first = h.entries[0]?.url === 'about:blank' ? 1 : 0;
      tab.canBack = h.currentIndex > first;
      tab.canForward = h.currentIndex < h.entries.length - 1;
      tab.title = entry?.title || '';
      if (/^http:/.test(tab.url)) tab.security = { secure: false };
      this.changed(tab);
      if (withIcon) await this.readIcon(tab);
    } catch { /* the tab closed */ }
  }

  /** Fetches the site icon through the tab's own connection (VPN included). */
  async readIcon(tab) {
    const url = await tab.page.evaluate(() =>
      document.querySelector('link[rel~="icon"]')?.href
      || (location.protocol.startsWith('http') ? `${location.origin}/favicon.ico` : ''));
    if (!/^https?:/.test(url)) return;
    const { resource } = await tab.cdp.send('Network.loadNetworkResource', {
      frameId: tab.page.mainFrame()._id, url, options: { disableCache: false, includeCredentials: false },
    });
    if (!resource.success || !resource.stream) return;
    const chunk = await tab.cdp.send('IO.read', { handle: resource.stream, size: 65536 });
    tab.cdp.send('IO.close', { handle: resource.stream }).catch(() => {});
    if (!chunk.eof && !chunk.data) return;
    const bytes = Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8');
    const type = imageType(bytes);
    if (!type) return;
    tab.icon = `data:${type};base64,${bytes.toString('base64')}`;
    this.changed(tab);
  }

  async close(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.tabs.delete(id);
    if (this.activeId === id) this.activeId = null;
    for (const r of tab.held) r();
    await tab.page.close({ runBeforeUnload: false }).catch(() => {});
    await this.closePrivateContextIfEmpty();
  }

  /** Closing the last private tab destroys every private cookie and file. */
  async closePrivateContextIfEmpty() {
    if (!this.privateContext || [...this.tabs.values()].some((t) => t.mode === 'private')) return;
    const context = this.privateContext;
    this.privateContext = null;
    await context.close().catch(() => {});
  }

  async go(id, delta) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const h = await tab.cdp.send('Page.getNavigationHistory');
    const entry = h.entries[h.currentIndex + delta];
    if (entry && entry.url !== 'about:blank') await tab.cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
  }

  // ---------- picture ----------

  async setView(view) {
    Object.assign(this.view, view);
    if (this.activeId) await this.activate(this.activeId, this.epoch);
  }

  /** Shows one tab on the user's screen. Other tabs keep running and playing sound. */
  /** Shows one tab. Requests take turns, because Chromium allows one picture stream per tab. */
  activate(id, epoch) {
    const previous = this.tabs.get(this.activeId);
    if (previous) { previous.inflight = 0; previous.held = []; }
    this.activeId = id;
    this.epoch = epoch;
    return this.updatePicture();
  }

  updatePicture() {
    const turn = this.pictureTurn = (this.pictureTurn || 0) + 1;
    const before = this.pictureJob || Promise.resolve();
    // A page that hangs must not hold up the other tabs.
    const patience = new Promise((r) => setTimeout(r, 5000).unref());
    this.pictureJob = Promise.race([before.catch(() => {}), patience]).then(() => (turn === this.pictureTurn ? this.startPicture() : null));
    return this.pictureJob;
  }

  async startPicture() {
    const id = this.activeId;
    await this.streaming?.cdp.send('Page.stopScreencast').catch(() => {});
    this.streaming = null;
    const tab = this.tabs.get(id);
    if (!tab || this.activeId !== id) return;
    const { width, height, dpr, zoom, quality } = this.view;
    const scale = dpr * zoom;
    await tab.page.bringToFront();
    await tab.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await tab.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: Math.round(width / zoom), height: Math.round(height / zoom),
      deviceScaleFactor: scale, mobile: false,
    });
    if (this.activeId !== id) return;
    this.streaming = tab;
    await tab.cdp.send('Page.startScreencast', {
      format: 'jpeg', quality: QUALITY[quality] ?? 65,
      maxWidth: Math.round(width * dpr), maxHeight: Math.round(height * dpr), everyNthFrame: 1,
    });
  }

  frame(tab, f) {
    const release = () => tab.cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    if (tab.id !== this.activeId) return release();
    this.emit('frame', Buffer.from(f.data, 'base64'), this.epoch);
    // Allow a few unconfirmed frames, then wait for the viewer. This stops lag building up.
    tab.inflight++;
    if (tab.inflight <= 3) release();
    else tab.held.push(release);
  }

  frameShown() {
    const tab = this.tabs.get(this.activeId);
    if (!tab) return;
    tab.inflight = Math.max(0, tab.inflight - 1);
    tab.held.shift()?.();
  }

  async pausePicture() {
    const tab = this.tabs.get(this.activeId);
    this.activeId = null;
    if (tab) { tab.inflight = 0; tab.held = []; }
    await this.updatePicture();
  }

  // ---------- mouse and keyboard ----------

  input(id, method, params) {
    this.tabs.get(id)?.cdp.send(method, params).catch(() => {});
  }

  setLocked(tab, on) {
    if (!!tab.locked === on) return;
    tab.locked = on;
    this.emit('lock', { id: tab.id, on });
  }

  /** Lets go of the mouse that a page has taken control of. */
  unlock(id) {
    const tab = this.tabs.get(id);
    if (!tab?.locked) return;
    for (const f of tab.page.frames()) f.evaluate(() => { if (document.pointerLockElement) document.exitPointerLock(); }).catch(() => {});
  }

  /** Where the mouse is now. A page that controls the mouse gets movements instead of positions. */
  mouseAt(id, x, y, dx, dy) {
    const tab = this.tabs.get(id);
    if (!tab?.locked) return Object.assign(tab.mouse ??= {}, { x, y });
    tab.mouse ??= { x, y };
    tab.mouse.x += dx;
    tab.mouse.y += dy;
    return tab.mouse;
  }

  async cursorAt(id, x, y) {
    const tab = this.tabs.get(id);
    if (!tab || tab.locked || tab.cursorBusy) return null;
    tab.cursorBusy = true;
    try {
      return await tab.page.evaluate((px, py) => {
        const el = document.elementFromPoint(px, py);
        if (!el) return 'default';
        const c = getComputedStyle(el).cursor;
        if (c !== 'auto') return c.startsWith('url') ? 'default' : c;
        return el.matches('input:not([type=button],[type=submit],[type=checkbox],[type=radio],[type=range]),textarea')
          || el.isContentEditable ? 'text' : 'default';
      }, x, y);
    } catch { return null; } finally { tab.cursorBusy = false; }
  }

  /** What is under the pointer, for the right-click menu. */
  async inspect(id, x, y) {
    return this.tabs.get(id)?.page.evaluate((px, py) => {
      const el = document.elementFromPoint(px, py);
      return {
        link: el?.closest('a[href]')?.href || '',
        image: el instanceof HTMLImageElement ? el.currentSrc || el.src : '',
        text: String(getSelection()).slice(0, 5000),
      };
    }, x, y).catch(() => null);
  }

  /** Selected text in any frame, including inside text boxes. */
  async selection(id) {
    const tab = this.tabs.get(id);
    if (!tab) return '';
    for (const frame of tab.page.frames()) {
      const text = await frame.evaluate(() => {
        const el = document.activeElement;
        if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName) && el.type !== 'password' && el.selectionStart !== null) {
          const part = el.value.slice(el.selectionStart, el.selectionEnd);
          if (part) return part;
        }
        return String(getSelection());
      }).catch(() => '');
      if (text) return text.slice(0, 1_000_000);
    }
    return '';
  }

  async find(id, text, backwards) {
    const tab = this.tabs.get(id);
    if (!tab || !text) return false;
    return tab.page.evaluate((t, b) => window.find(t, false, b, true, false, true), text, backwards).catch(() => false);
  }

  // ---------- questions that only the user can answer ----------

  /** Sends a question to the frontend and waits for the matching answer. */
  ask(tab, type, data) {
    return new Promise((resolve) => {
      const question = newId();
      this.questions ??= new Map();
      this.questions.set(question, { resolve, type });
      if (!this.emit('question', { type, question, tab: tab.id, ...data })) this.answer(question, null);
    });
  }

  answer(question, value) {
    const waiting = this.questions?.get(question);
    this.questions?.delete(question);
    waiting?.resolve(value);
  }

  isFileQuestion(question) { return this.questions?.get(question)?.type === 'files'; }

  /** Cancels everything that is still waiting, so that no page stays frozen. */
  cancelQuestions() {
    for (const q of [...(this.questions?.keys() ?? [])]) this.answer(q, null);
  }

  async chooseFiles(tab, e) {
    const files = await this.ask(tab, 'files', { multiple: e.mode === 'selectMultiple' });
    if (!files?.length) return;
    await tab.cdp.send('DOM.setFileInputFiles', { files, backendNodeId: e.backendNodeId }).catch(() => {});
  }

  // ---------- downloads ----------

  allowDownloads(browserContextId) {
    return this.root.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName', downloadPath: this.downloads, eventsEnabled: true,
      ...(browserContextId ? { browserContextId } : {}),
    });
  }

  async setupDownloads() {
    this.files = new Map();
    this.root.on('Browser.downloadWillBegin', (e) => {
      const file = { id: e.guid, name: path.basename(e.suggestedFilename) || 'download', received: 0, total: 0, state: 'inProgress', mode: this.kind };
      this.files.set(e.guid, file);
      this.emit('download', file);
    });
    this.root.on('Browser.downloadProgress', (e) => {
      const file = this.files.get(e.guid);
      if (!file) return;
      Object.assign(file, { received: e.receivedBytes, total: e.totalBytes, state: e.state });
      this.emit('download', file);
    });
    await this.allowDownloads();
  }

  filePath(guid) {
    const file = this.files?.get(guid);
    return file?.state === 'completed' ? { ...file, path: path.join(this.downloads, guid) } : null;
  }

  // ---------- sound ----------

  async createSink() {
    try {
      const { stdout } = await run('pactl', [
        'load-module', 'module-null-sink', `sink_name=${this.sink}`, 'rate=48000', 'channels=2',
      ], this.env);
      this.sinkModule = stdout.trim();
    } catch (e) {
      this.audio = false;
      this.emit('log', `sound is off: ${e.message}`);
    }
  }

  startAudio() {
    if (!this.audio) return;
    this.recorder = spawn('parec', [
      `--device=${this.sink}.monitor`, '--format=s16le', '--rate=48000', '--channels=2', '--latency-msec=20',
    ], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...this.env } });
    this.recorder.on('error', () => {});
    let rest = Buffer.alloc(0);
    this.recorder.stdout.on('data', (chunk) => {
      const all = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = all.length - (all.length % 4);          // whole stereo samples only
      rest = all.subarray(whole);
      const pcm = all.subarray(0, whole);
      if (pcm.length && pcm.some((b) => b !== 0)) this.emit('audio', pcm); // skip silence
    });
  }

  stopAudio() {
    this.recorder?.kill('SIGKILL');
    this.recorder = null;
  }
}

function imageType(b) {
  if (b.length < 8) return '';
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.readUInt32LE(0) === 0x00010000) return 'image/x-icon';
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)?<svg/i.test(b.toString('utf8', 0, 1000))) return 'image/svg+xml';
  return '';
}
